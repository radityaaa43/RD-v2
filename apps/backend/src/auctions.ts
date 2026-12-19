// Auction (spec §3.5, §5.5, ADR-0018): a plain workflow in Mock D-ETP, the source of truth for Auctions, bids and Awards.
// A BI Operator creates an Auction through BI's backend, which tells each eligible bank (auction.announcement). A bank bids
// after its own maker-checker with a signed auction.bid; BI's backend hands the bid to Mock D-ETP under the Organization that
// signed it, and answers the bidder alone (auction.bid.result). Once the window ends a BI Operator sets the Awards from the
// ranked bids and a BI Approver approves them; Mock D-ETP enforces every rule. Banks never reach Mock D-ETP themselves.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import type { Envelope } from './business-message.ts';
import { versionInEffect } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { biOrganizationId, type OrganizationConfig } from './config.ts';
import { assertMayDecide } from './decisions.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import { MockDetpRefusal, type AwardInput, type Convention, type MockDetpAdapter } from './mock-detp.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import { transaction } from './db.ts';

const module = 'mock-detp';
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { type: 'object', required: ['id'], properties: { id: uuid } } as const;
const rupiah = { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Nominal in rupiah' } as const;
const percent = { type: 'string', pattern: '^[0-9]{1,4}(\\.[0-9]{1,5})?$' } as const;
const nullable = { type: ['string', 'null'] } as const;

const auctionFields = {
  id: uuid,
  seriesCode: { type: 'string' },
  trancheReference: { type: 'string' },
  settlementDate: { type: 'string', format: 'date', description: 'The settlement date of its Awards, distinct from the bid window' },
  targetNominal: { type: 'string' },
  denomination: { type: 'string' },
  windowStart: { type: 'string', format: 'date-time' },
  windowEnd: { type: 'string', format: 'date-time' },
  method: { type: 'string', enum: ['MULTIPLE_PRICE', 'UNIFORM_PRICE'] },
  quote: { type: 'string', enum: ['PRICE', 'YIELD'], description: 'Whether bids name a price or a yield, in percent' },
} as const;
const announced = Object.keys(auctionFields);

const auctionSchema = {
  type: 'object',
  required: [...announced, 'supplyCap', 'convention', 'participants', 'status', 'createdBy', 'createdAt'],
  properties: {
    ...auctionFields,
    supplyCap: { type: 'string', description: "The Tranche's approved cap, in rupiah" },
    convention: {
      type: 'object',
      additionalProperties: true,
      description: "The Series' calculation convention, against which Mock D-ETP checks every price, yield and settlement amount",
    },
    participants: { type: 'array', items: { type: 'string' } },
    status: { type: 'string', enum: ['SCHEDULED', 'OPEN', 'CLOSED', 'AWARDS_PROPOSED', 'AWARDED'] },
    createdBy: uuid,
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

const rankedBidSchema = {
  type: 'object',
  required: ['id', 'bidder', 'nominal', 'price', 'yield', 'receivedAt', 'rank'],
  properties: { id: uuid, bidder: { type: 'string' }, nominal: { type: 'string' }, price: nullable, yield: nullable, receivedAt: { type: 'string' }, rank: { type: 'integer' } },
} as const;

const awardsSchema = {
  type: 'object',
  required: ['status', 'makerId', 'checkerId', 'awards'],
  properties: {
    status: { type: ['string', 'null'], enum: ['PROPOSED', 'APPROVED', null] },
    makerId: nullable,
    checkerId: nullable,
    awards: {
      type: 'array',
      items: {
        type: 'object',
        required: ['awardReference', 'bidId', 'bidder', 'seriesCode', 'trancheReference', 'nominal', 'price', 'yield', 'settlementAmount', 'settlementDate'],
        properties: {
          awardReference: { type: 'string' },
          bidId: uuid,
          bidder: { type: 'string' },
          seriesCode: { type: 'string' },
          trancheReference: { type: 'string' },
          nominal: { type: 'string', description: 'Rupiah' },
          price: { type: 'string', description: 'Percent of face' },
          yield: nullable,
          settlementAmount: { type: 'string', description: 'RD, raw ledger units (scale 4), whole sen' },
          settlementDate: { type: 'string', format: 'date' },
        },
      },
    },
  },
} as const;

const ownBidSchema = {
  type: 'object',
  required: ['id', 'auctionId', 'nominal', 'price', 'yield', 'status', 'reason', 'createdAt'],
  properties: {
    id: uuid,
    auctionId: uuid,
    nominal: { type: 'string' },
    price: nullable,
    yield: nullable,
    status: { type: 'string', enum: ['SUBMITTED', 'ACCEPTED', 'REFUSED'] },
    reason: nullable,
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

/** The `auction.bid` Instruction payload (spec §5.5 step 2): Nominal, and a price or a yield. */
export const bidPayload = {
  type: 'object',
  required: ['auctionId', 'nominal'],
  additionalProperties: false,
  // The two required fields and exactly one of price and yield.
  minProperties: 3,
  maxProperties: 3,
  properties: { auctionId: uuid, nominal: rupiah, price: { ...percent, description: 'Percent of face' }, yield: { ...percent, description: 'Percent per year' } },
} as const;

type BidPayload = { auctionId: string; nominal: string; price?: string; yield?: string };

/** A refusal Mock D-ETP may give a User: its rule, as a Problem. Anything else is Mock D-ETP not answering properly. */
const asProblem = (err: unknown) =>
  err instanceof MockDetpRefusal && err.status < 500 && err.status !== 401 && err.problemType.startsWith('urn:rd-v2:problem:')
    ? new Problem(err.status, err.problemType.replace(/^urn:rd-v2:problem:/, ''), err.title)
    : new Problem(502, 'mock-detp-unavailable', 'Mock D-ETP did not answer');

/** Auction routes: BI's reach Mock D-ETP through its adapter; a bank's read what BI told it and its own bids. */
export async function auctionRoutes(
  app: FastifyInstance,
  { pool, organization, mockDetp, peers }: { pool: pg.Pool; organization: OrganizationConfig; mockDetp?: MockDetpAdapter; peers?: PeerDirectory },
) {
  if (organization.role === 'bank') return bankRoutes(app, pool);
  const readers = ['bi.operator', 'bi.approver', 'bi.supervisor'] as const;
  const detp = () => {
    if (!mockDetp) throw new Problem(503, 'mock-detp-not-configured', 'Mock D-ETP is not configured');
    return mockDetp;
  };
  /** Calls Mock D-ETP for a User; a refusal is audited and answered as Problem Details. */
  const relay = async <T>(request: FastifyRequest, action: string | null, target: string, work: (d: MockDetpAdapter) => Promise<T>) => {
    let result: T;
    try {
      result = await work(detp());
    } catch (err) {
      if (err instanceof Problem) throw err;
      const problem = asProblem(err);
      if (action) await audit(pool, request, action, 'refused', target);
      throw problem;
    }
    if (action) await audit(pool, request, action, 'allowed', target);
    return result;
  };

  app.post<{
    Body: { trancheId: string; settlementDate: string; targetNominal: string; windowStart: string; windowEnd: string; method: 'MULTIPLE_PRICE' | 'UNIFORM_PRICE'; quote: 'PRICE' | 'YIELD'; participants: string[] };
  }>(
    '/v1/auctions',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: 'Create an Auction in Mock D-ETP for an approved Tranche (BI Operator); each eligible bank is told of it',
        body: {
          type: 'object',
          required: ['trancheId', 'settlementDate', 'targetNominal', 'windowStart', 'windowEnd', 'method', 'quote', 'participants'],
          additionalProperties: false,
          properties: {
            trancheId: uuid,
            settlementDate: auctionFields.settlementDate,
            targetNominal: rupiah,
            windowStart: auctionFields.windowStart,
            windowEnd: auctionFields.windowEnd,
            method: auctionFields.method,
            quote: auctionFields.quote,
            participants: {
              type: 'array',
              minItems: 1,
              uniqueItems: true,
              items: { type: 'string', pattern: '^[a-z]{1,32}$' },
              description: 'The eligible banks, from the approved Organization configuration (peer directory)',
            },
          },
        },
        response: { 201: auctionSchema, ...errors, 422: problemResponse, 502: problemResponse },
      },
    },
    async (request, reply) => {
      const { trancheId, participants, ...terms } = request.body;
      const refuse = async (problem: Problem): Promise<never> => {
        await audit(pool, request, 'create-auction', 'refused', `tranche ${trancheId}`);
        throw problem;
      };
      const banks = (peers?.organizationIds() ?? []).filter((id) => id !== biOrganizationId);
      if (!participants.every((p) => banks.includes(p))) {
        await refuse(new Problem(422, 'unknown-participant', 'A participant is not a bank of the approved Organization configuration'));
      }
      const { rows } = await pool.query<{
        series_code: string;
        tranche_reference: string;
        cap: string;
        denomination: string;
        status: string;
        mint_authorized: boolean;
        terms: { issueDate: string; maturityDate: string; couponRate?: string; firstCouponDate?: string };
        configuration: ProductConfiguration;
      }>(
        `SELECT a.series_code, t.tranche_reference, t.cap::text AS cap, a.terms->>'denomination' AS denomination, t.status,
                EXISTS (SELECT 1 FROM mint_authorization m WHERE m.tranche_id = t.id AND m.status <> 'REJECTED') AS mint_authorized,
                st.terms, p.configuration
           FROM tranche t JOIN asset_instance a ON a.id = t.asset_instance_id
           JOIN series_terms st ON st.series_id = a.series_id AND st.version = a.terms_version
           JOIN series s ON s.id = a.series_id JOIN product p ON p.id = s.product_id
          WHERE t.id = $1`,
        [trancheId],
      );
      const tranche = rows[0];
      if (tranche?.status !== 'APPROVED') await refuse(new Problem(409, 'tranche-not-approved', 'An Auction needs an approved Tranche'));
      // The mint authorization fixes the Tranche's awarded total: no Auction is added after it.
      if (tranche!.mint_authorized) await refuse(new Problem(409, 'mint-authorized', "The Tranche's mint is authorized: it takes no further Auction"));
      // §7.6: the announcement carries the Business Calendar version in effect on the settlement date.
      const calendarVersion = versionInEffect(await heldVersions(pool), terms.settlementDate)?.version;
      if (!calendarVersion) await refuse(new Problem(409, 'no-calendar-version', `No Business Calendar version is in effect on ${terms.settlementDate}`));
      const auction = await relay(request, null, `tranche ${trancheId}`, (d) =>
        d.createAuction({
          ...terms,
          seriesCode: tranche!.series_code,
          trancheReference: tranche!.tranche_reference,
          supplyCap: tranche!.cap,
          denomination: tranche!.denomination,
          convention: conventionOf(tranche!.configuration, tranche!.terms),
          participants,
          actor: request.user!.id,
        }),
      ).catch(async (problem: Problem) => {
        await audit(pool, request, 'create-auction', 'refused', `tranche ${trancheId}`);
        throw problem;
      });
      // The convention too: each bank checks its Award's price and settlement amount against it (spec §5.6).
      const announcement = { ...Object.fromEntries(announced.map((k) => [k === 'id' ? 'auctionId' : k, auction[k as keyof typeof auction]])), convention: auction.convention, calendarVersion };
      // ponytail: created in Mock D-ETP before this commits; a crash in between leaves an Auction no bank was told of.
      await transaction(pool, async (client) => {
        for (const bank of participants) {
          await enqueueMessage(client, { messageType: 'auction.announcement', recipientOrganizationId: bank, correlationId: auction.id, schemaVersion: 1, payload: announcement });
        }
        await audit(client, request, 'create-auction', 'allowed', `auction ${auction.id}`);
      });
      return reply.code(201).send(auction);
    },
  );

  app.get(
    '/v1/auctions',
    { config: { access: readers, module }, schema: { summary: 'Every Auction in Mock D-ETP, newest first', response: { 200: { type: 'array', items: auctionSchema }, ...errors } } },
    async (request) => relay(request, null, 'auctions', (d) => d.auctions()),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/auctions/:id',
    { config: { access: readers, module }, schema: { summary: 'One Auction', params: idParams, response: { 200: auctionSchema, ...errors } } },
    async (request) => relay(request, null, `auction ${request.params.id}`, (d) => d.auction(request.params.id)),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/auctions/:id/bids',
    {
      config: { access: readers, module },
      schema: { summary: "The Auction's bids, ranked best first (BI only)", params: idParams, response: { 200: { type: 'array', items: rankedBidSchema }, ...errors } },
    },
    async (request) => relay(request, null, `auction ${request.params.id}`, (d) => d.bids(request.params.id)),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/auctions/:id/awards',
    {
      config: { access: readers, module },
      schema: {
        summary: "The Auction's Awards from Mock D-ETP; approved, each is the instruction of its Primary Award settlement",
        params: idParams,
        response: { 200: awardsSchema, ...errors },
      },
    },
    async (request) => relay(request, null, `auction ${request.params.id}`, (d) => d.awards(request.params.id)),
  );

  app.put<{ Params: { id: string }; Body: { awards: AwardInput[] } }>(
    '/v1/auctions/:id/awards',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: 'Set the Awards of a closed Auction from its ranked bids, following its pricing method (BI Operator); never once approved',
        params: idParams,
        body: {
          type: 'object',
          required: ['awards'],
          additionalProperties: false,
          properties: {
            awards: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['bidId', 'nominal', 'price'],
                additionalProperties: false,
                properties: { bidId: uuid, nominal: rupiah, price: { ...percent, description: 'Percent of face' }, yield: { ...percent, description: 'Only in a yield Auction' } },
              },
            },
          },
        },
        response: { 200: awardsSchema, ...errors, 422: problemResponse, 502: problemResponse },
      },
    },
    async (request) => relay(request, 'propose-awards', `auction ${request.params.id}`, (d) => d.proposeAwards(request.params.id, request.user!.id, request.body.awards)),
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/auctions/:id/awards/${decision}`,
      {
        config: { access: ['bi.approver'], module },
        schema: {
          summary: `${decision === 'approve' ? 'Approve' : 'Reject'} the proposed Awards (BI Approver, never their maker)`,
          params: idParams,
          response: { 200: awardsSchema, ...errors, 422: problemResponse, 502: problemResponse },
        },
      },
      async (request) => {
        const [action, target] = [`${decision}-awards`, `auction ${request.params.id}`];
        return relay(request, action, target, async (d) => {
          // Mock D-ETP keeps the Awards and their maker, but does not know who has been revoked here.
          const { makerId } = await d.awards(request.params.id);
          await assertMayDecide(pool, request, action, target, { maker: makerId, approves: decision === 'approve' });
          return decision === 'approve' ? d.approveAwards(request.params.id, request.user!.id) : d.rejectAwards(request.params.id, request.user!.id);
        });
      },
    );
  }
}

/** The calculation convention of a Series (spec §2.5): its Product's, with the dates and coupon of its approved terms. */
function conventionOf(c: ProductConfiguration, t: { issueDate: string; maturityDate: string; couponRate?: string; firstCouponDate?: string }): Convention {
  const dates = { issueDate: t.issueDate, maturityDate: t.maturityDate };
  return c.interestType === 'ZERO_COUPON'
    ? { type: 'true-discount-act-360', ...dates }
    : { type: 'fixed-coupon-act-act-icma', ...dates, couponRate: t.couponRate!, firstCouponDate: t.firstCouponDate! };
}

async function bankRoutes(app: FastifyInstance, pool: pg.Pool) {
  const access = ['bank.operator', 'bank.approver', 'bank.viewer'] as const;

  app.get(
    '/v1/auctions',
    {
      config: { access },
      schema: {
        summary: 'The Auctions BI told this bank of, newest first',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              required: announced,
              properties: { ...auctionFields, calendarVersion: { type: ['integer', 'null'], description: 'The Business Calendar version in effect on the settlement date' } },
            },
          },
          ...errors,
        },
      },
    },
    // ponytail: unpaged; a sandbox holds a handful of Auctions.
    async () =>
      (await pool.query<{ id: string; announcement: Record<string, unknown> }>('SELECT id, announcement FROM auction ORDER BY received_at DESC, id')).rows.map(
        ({ id, announcement }) => ({ ...Object.fromEntries(announced.map((k) => [k, k === 'id' ? id : announcement[k]])), calendarVersion: announcement.calendarVersion ?? null }),
      ),
  );

  app.get(
    '/v1/bids',
    { config: { access }, schema: { summary: "This bank's own bids, newest first", response: { 200: { type: 'array', items: ownBidSchema }, ...errors } } },
    async () =>
      (
        await pool.query<{ id: string; auction_id: string; nominal: string; price: string | null; yield: string | null; status: string; reason: string | null; created_at: Date }>(
          'SELECT * FROM bid ORDER BY created_at DESC, id',
        )
      ).rows.map((b) => ({
        id: b.id,
        auctionId: b.auction_id,
        nominal: b.nominal,
        price: b.price,
        yield: b.yield,
        status: b.status,
        reason: b.reason,
        createdAt: b.created_at.toISOString(),
      })),
  );
}

/** On a bank, on submission of an `auction.bid` Instruction: only an Auction BI told this bank of takes a bid. */
export async function checkBid(db: pg.Pool, payload: object) {
  const { rowCount } = await db.query('SELECT 1 FROM auction WHERE id = $1', [(payload as BidPayload).auctionId]);
  if (rowCount !== 1) throw new Problem(409, 'auction-unknown', 'BI has not told this bank of that Auction');
}

/** On a bank, when a Bank Approver approves an `auction.bid` Instruction: records the bid and sends it to BI, signed. */
export async function submitBid(db: pg.PoolClient, instruction: { id: string; payload: object }) {
  const { auctionId, nominal, price, yield: yld } = instruction.payload as BidPayload;
  await db.query('INSERT INTO bid (id, auction_id, nominal, price, yield) VALUES ($1, $2, $3, $4, $5)', [instruction.id, auctionId, nominal, price ?? null, yld ?? null]);
  await enqueueMessage(db, {
    messageType: 'auction.bid',
    recipientOrganizationId: 'bi',
    correlationId: instruction.id,
    schemaVersion: 1,
    payload: { bidId: instruction.id, ...(instruction.payload as BidPayload) },
  });
}

/**
 * auction.announcement on a bank: the Auction is recorded once, as BI signed it, when it names the Business Calendar
 * version this bank finds in effect on its settlement date (spec §7.6, §7.9); otherwise the bank alerts and cannot bid.
 */
export async function receiveAuctionAnnouncement(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'auction-announcement-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const { calendarVersion, settlementDate } = e.payload as { calendarVersion: number; settlementDate: string };
  if ((await checkCalendarVersion(m, { calendarVersion, businessDate: settlementDate })) !== 'valid') {
    console.error(JSON.stringify({ alert: 'auction-announcement-calendar-mismatch', correlationId: e.correlationId }));
    return;
  }
  await db.query('INSERT INTO auction (id, announcement) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [e.payload.auctionId, e.payload]);
}

/**
 * auction.bid on BI: hands the bid to Mock D-ETP under the Organization that signed it, never one the payload names, and
 * answers that bidder alone. Mock D-ETP not answering throws, so the inbox tries again; its bid reference makes that safe.
 */
export async function receiveAuctionBid(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (m.organizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'auction-bid-misrouted', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  if (!m.mockDetp) throw new Error('Mock D-ETP is not configured');
  const { bidId, auctionId, nominal, price, yield: yld } = e.payload as BidPayload & { bidId: string };
  let outcome: { status: 'ACCEPTED' } | { status: 'REFUSED'; reason: string };
  try {
    await m.mockDetp.bid(auctionId, { bidder: e.senderOrganizationId, bidReference: bidId, nominal, ...(price ? { price } : { yield: yld }) });
    outcome = { status: 'ACCEPTED' };
  } catch (err) {
    const problem = asProblem(err);
    if (problem.status === 502) throw err;
    outcome = { status: 'REFUSED', reason: problem.title };
  }
  await enqueueMessage(db, {
    messageType: 'auction.bid.result',
    recipientOrganizationId: e.senderOrganizationId,
    correlationId: e.correlationId,
    schemaVersion: 1,
    payload: { bidId, auctionId, ...outcome },
  });
}

/** auction.bid.result on a bank: Mock D-ETP's answer to its own bid, which it changes once. */
export async function receiveBidResult(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'auction-bid-result-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const r = e.payload as { bidId: string; auctionId: string; status: 'ACCEPTED' | 'REFUSED'; reason?: string };
  await db.query(`UPDATE bid SET status = $3, reason = $4 WHERE id = $1 AND auction_id = $2 AND status = 'SUBMITTED'`, [r.bidId, r.auctionId, r.status, r.reason ?? null]);
}
