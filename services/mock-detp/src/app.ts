import { randomUUID, timingSafeEqual } from 'node:crypto';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { conventionProblem, priceFromYield, settlementAmount, type Convention } from '@rd-v2/convention';

export interface AppOptions {
  pool: pg.Pool;
  /** Bearer token BI's backend sends; nobody else holds it (spec §3.5: banks reach Mock D-ETP only through BI). */
  apiToken: string;
  logLevel: string;
  /** The clock that decides the bid window; the system clock when absent. */
  now?: () => Date;
}

class Problem extends Error {
  readonly status: number;
  readonly slug: string;
  readonly title: string;

  constructor(status: number, slug: string, title: string) {
    super(title);
    this.status = status;
    this.slug = slug;
    this.title = title;
  }
}

const problem = { content: { 'application/problem+json': { schema: { $ref: 'Problem#' } } } } as const;
const problems = { 400: problem, 401: problem, 403: problem, 404: problem, 409: problem, 422: problem } as const;

type Method = 'MULTIPLE_PRICE' | 'UNIFORM_PRICE';
type Quote = 'PRICE' | 'YIELD';

const rupiah = { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Nominal in rupiah' } as const;
/** A price or yield in percent, up to four decimals. */
const percent = { type: 'string', pattern: '^[0-9]{1,4}(\\.[0-9]{1,4})?$' } as const;
const uuid = { type: 'string', format: 'uuid' } as const;
const idParams = { type: 'object', required: ['id'], properties: { id: uuid } } as const;
const actorBody = { type: 'object', required: ['actor'], additionalProperties: false, properties: { actor: { ...uuid, description: 'The BI User acting' } } } as const;

/** Ten-thousandths of a percent back to a percent string. */
const formatScaled = (units: bigint) => `${units / 10_000n}.${(units % 10_000n).toString().padStart(4, '0')}`;

/** A percent as an integer of ten-thousandths, compared and multiplied exactly. */
const scaled = (value: string) => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(4, '0'));
};

interface AuctionRow {
  id: string;
  series_code: string;
  tranche_reference: string;
  settlement_date: string;
  target_nominal: string;
  supply_cap: string;
  denomination: string;
  window_start: Date;
  window_end: Date;
  method: Method;
  quote: Quote;
  convention: Convention;
  participants: string[];
  created_by: string;
  created_at: Date;
  awards_status: 'PROPOSED' | 'APPROVED' | null;
  awards_maker: string | null;
  awards_checker: string | null;
}
const auctionColumns = '*, settlement_date::text AS settlement_date';
const date = { type: 'string', format: 'date' } as const;
const conventionSchema = {
  type: 'object',
  required: ['type', 'issueDate', 'maturityDate'],
  additionalProperties: false,
  description: "The Series' approved calculation convention (Terms Manifest), against which prices, yields and settlement amounts are checked",
  properties: {
    type: { type: 'string', enum: ['true-discount-act-360', 'fixed-coupon-act-act-icma'] },
    issueDate: date,
    maturityDate: date,
    couponRate: { type: 'string', pattern: '^[0-9]{1,3}(\\.[0-9]{1,6})?$', description: 'Fixed coupon only: annual rate in percent' },
    firstCouponDate: { ...date, description: 'Fixed coupon only' },
  },
} as const;

const auctionSchema = {
  type: 'object',
  required: [
    'id', 'seriesCode', 'trancheReference', 'settlementDate', 'targetNominal', 'supplyCap', 'denomination', 'windowStart', 'windowEnd',
    'method', 'quote', 'convention', 'participants', 'status', 'createdBy', 'createdAt',
  ],
  properties: {
    id: uuid,
    seriesCode: { type: 'string' },
    trancheReference: { type: 'string' },
    settlementDate: { ...date, description: 'The settlement date of its Awards, distinct from the bid window' },
    targetNominal: { type: 'string' },
    supplyCap: { type: 'string', description: "The Tranche's approved cap, in rupiah" },
    denomination: { type: 'string' },
    windowStart: { type: 'string', format: 'date-time' },
    windowEnd: { type: 'string', format: 'date-time' },
    method: { type: 'string', enum: ['MULTIPLE_PRICE', 'UNIFORM_PRICE'] },
    quote: { type: 'string', enum: ['PRICE', 'YIELD'], description: 'Whether bids name a price or a yield' },
    convention: conventionSchema,
    participants: { type: 'array', items: { type: 'string' } },
    status: { type: 'string', enum: ['SCHEDULED', 'OPEN', 'CLOSED', 'AWARDS_PROPOSED', 'AWARDED'] },
    createdBy: uuid,
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

interface BidRow {
  id: string;
  auction_id: string;
  bidder: string;
  bid_reference: string;
  nominal: string;
  price: string | null;
  yield: string | null;
  received_at: Date;
  seq: string;
}

const bidSchema = {
  type: 'object',
  required: ['id', 'auctionId', 'bidder', 'bidReference', 'nominal', 'price', 'yield', 'receivedAt'],
  properties: {
    id: uuid,
    auctionId: uuid,
    bidder: { type: 'string', description: 'The bidding Organization' },
    bidReference: { type: 'string' },
    nominal: { type: 'string' },
    price: { type: ['string', 'null'] },
    yield: { type: ['string', 'null'] },
    receivedAt: { type: 'string', format: 'date-time' },
    rank: { type: ['integer', 'null'], description: "1 is the best bid; null in a bidder's own view" },
  },
} as const;

interface AwardRow {
  reference: string;
  bid_id: string;
  bidder: string;
  series_code: string;
  tranche_reference: string;
  nominal: string;
  price: string;
  yield: string | null;
  settlement_amount: string;
  settlement_date: string;
}

const awardsSchema = {
  type: 'object',
  required: ['status', 'makerId', 'checkerId', 'awards'],
  properties: {
    status: { type: ['string', 'null'], enum: ['PROPOSED', 'APPROVED', null] },
    makerId: { type: ['string', 'null'] },
    checkerId: { type: ['string', 'null'] },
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
          nominal: { type: 'string', description: 'Awarded Nominal, rupiah' },
          price: { type: 'string', description: 'Percent of face' },
          yield: { type: ['string', 'null'] },
          settlementAmount: {
            type: 'string',
            description: 'RD to pay, raw ledger units (scale 4), whole sen: Nominal × price / 100, plus accrued interest for a fixed coupon Series',
          },
          settlementDate: { type: 'string', format: 'date' },
        },
      },
    },
  },
} as const;

interface AwardInput {
  bidId: string;
  nominal: string;
  price: string;
  yield?: string;
}

/** Mock D-ETP: the simple auction workflow (spec §5.5, ADR-0018), its own service with its own database and API contract (§3.5). */
export async function buildApp({ pool, apiToken, logLevel, now = () => new Date() }: AppOptions) {
  const app = Fastify({
    logger: {
      level: logLevel,
      // Allow-list only (spec §7.7), as in the backend: never the raw URL, headers, body or error message.
      serializers: {
        req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions.url ?? 'unmatched' }),
        err: (err: FastifyError) => ({ type: err.code ?? err.name, message: '[redacted]', stack: '[redacted]' }),
      },
    },
    genReqId: () => randomUUID(),
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.addSchema({
    $id: 'Problem',
    type: 'object',
    required: ['type', 'title', 'status'],
    properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' } },
  });
  await app.register(swagger, {
    openapi: { openapi: '3.1.0', info: { title: 'Mock D-ETP', version: '1' } },
    refResolver: { buildLocalReference: (json, _baseUri, _fragment, i) => (json.$id as string) || `def-${i}` },
  });

  app.setErrorHandler((err: FastifyError | Problem, request, reply) => {
    const body =
      err instanceof Problem
        ? { type: `urn:rd-v2:problem:${err.slug}`, title: err.title, status: err.status }
        : err.validation
          ? { type: 'urn:rd-v2:problem:invalid-request', title: 'Invalid request', status: 400, detail: err.message }
          : { type: 'about:blank', title: 'Internal Server Error', status: 500 };
    if (body.status === 500) request.log.error({ errorCategory: (err as FastifyError).code ?? err.name }, 'request failed');
    reply.code(body.status).type('application/problem+json').send(body);
  });

  const expected = Buffer.from(`Bearer ${apiToken}`);
  app.addHook('onRequest', async (request) => {
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Problem(401, 'unauthenticated', 'API token required');
  });

  const statusOf = (a: AuctionRow) => {
    const at = now();
    if (a.awards_status === 'APPROVED') return 'AWARDED';
    if (a.awards_status === 'PROPOSED') return 'AWARDS_PROPOSED';
    return at < a.window_start ? 'SCHEDULED' : at < a.window_end ? 'OPEN' : 'CLOSED';
  };
  const toAuction = (a: AuctionRow) => ({
    id: a.id,
    seriesCode: a.series_code,
    trancheReference: a.tranche_reference,
    settlementDate: a.settlement_date,
    targetNominal: a.target_nominal,
    supplyCap: a.supply_cap,
    denomination: a.denomination,
    windowStart: a.window_start.toISOString(),
    windowEnd: a.window_end.toISOString(),
    method: a.method,
    quote: a.quote,
    convention: a.convention,
    participants: a.participants,
    status: statusOf(a),
    createdBy: a.created_by,
    createdAt: a.created_at.toISOString(),
  });
  const toBid = (b: BidRow, rank: number | null = null) => ({
    id: b.id,
    auctionId: b.auction_id,
    bidder: b.bidder,
    bidReference: b.bid_reference,
    nominal: b.nominal,
    price: b.price,
    yield: b.yield,
    receivedAt: b.received_at.toISOString(),
    rank,
  });

  const findAuction = async (db: pg.Pool | pg.PoolClient, id: string, lock = false) => {
    const { rows } = await db.query<AuctionRow>(`SELECT ${auctionColumns} FROM auction WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (!rows[0]) throw new Problem(404, 'auction-not-found', 'Auction not found');
    return rows[0];
  };

  const awardsOf = async (db: pg.Pool | pg.PoolClient, auctionId: string) => {
    const a = await findAuction(db, auctionId);
    const { rows } = await db.query<AwardRow>(
      `SELECT w.reference, w.bid_id, b.bidder, a.series_code, a.tranche_reference, w.nominal, w.price, w.yield, w.settlement_amount, a.settlement_date::text AS settlement_date
         FROM award w JOIN bid b ON b.id = w.bid_id JOIN auction a ON a.id = w.auction_id
        WHERE w.auction_id = $1 ORDER BY w.reference`,
      [auctionId],
    );
    return {
      status: a.awards_status,
      makerId: a.awards_maker,
      checkerId: a.awards_checker,
      awards: rows.map((w) => ({
        awardReference: w.reference,
        bidId: w.bid_id,
        bidder: w.bidder,
        seriesCode: w.series_code,
        trancheReference: w.tranche_reference,
        nominal: w.nominal,
        price: w.price,
        yield: w.yield,
        settlementAmount: w.settlement_amount,
        settlementDate: w.settlement_date,
      })),
    };
  };

  /** The supply cap is the Tranche's: Awards approved in its other Auctions count against it. */
  const checkSupplyCap = async (db: pg.PoolClient, a: AuctionRow, total: bigint) => {
    const { rows } = await db.query<{ awarded: string }>(
      `SELECT coalesce(sum(w.nominal), 0)::text AS awarded FROM award w JOIN auction x ON x.id = w.auction_id
        WHERE x.tranche_reference = $1 AND x.id <> $2 AND x.awards_status = 'APPROVED'`,
      [a.tranche_reference, a.id],
    );
    if (BigInt(rows[0]!.awarded) + total > BigInt(a.supply_cap)) {
      throw new Problem(422, 'award-above-supply-cap', 'The Awards exceed the supply cap of the Tranche');
    }
  };

  /** Runs `work` in one transaction; the Auction row it locks serializes every Award change of that Auction and its Tranche. */
  const inTransaction = async <T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };
  // ponytail: Auctions of one Tranche are serialized by one advisory lock per Tranche, so two approvals cannot both pass the cap.
  const lockTranche = (db: pg.PoolClient, trancheReference: string) => db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`detp-tranche:${trancheReference}`]);

  app.get('/v1/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  app.post<{
    Body: {
      seriesCode: string;
      trancheReference: string;
      settlementDate: string;
      targetNominal: string;
      supplyCap: string;
      denomination: string;
      windowStart: string;
      windowEnd: string;
      method: Method;
      quote: Quote;
      convention: Convention;
      participants: string[];
      actor: string;
    };
  }>(
    '/v1/auctions',
    {
      schema: {
        summary: 'Create an Auction for a Series and Tranche with its settlement date, bid window, pricing method, convention and eligible banks',
        body: {
          type: 'object',
          required: [
            'seriesCode', 'trancheReference', 'settlementDate', 'targetNominal', 'supplyCap', 'denomination', 'windowStart', 'windowEnd',
            'method', 'quote', 'convention', 'participants', 'actor',
          ],
          additionalProperties: false,
          properties: {
            seriesCode: { type: 'string', minLength: 1, maxLength: 64 },
            trancheReference: { type: 'string', minLength: 1, maxLength: 128 },
            settlementDate: date,
            targetNominal: rupiah,
            supplyCap: rupiah,
            denomination: rupiah,
            windowStart: { type: 'string', format: 'date-time' },
            windowEnd: { type: 'string', format: 'date-time' },
            method: { type: 'string', enum: ['MULTIPLE_PRICE', 'UNIFORM_PRICE'] },
            quote: { type: 'string', enum: ['PRICE', 'YIELD'] },
            convention: conventionSchema,
            participants: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true, items: { type: 'string', pattern: '^[a-z]{1,32}$' } },
            actor: uuid,
          },
        },
        response: { 201: auctionSchema, ...problems },
      },
    },
    async (request, reply) => {
      const b = request.body;
      if (!(new Date(b.windowEnd) > new Date(b.windowStart)) || !(new Date(b.windowEnd) > now())) {
        throw new Problem(422, 'invalid-bid-window', 'The bid window must end after it starts, and in the future');
      }
      if (BigInt(b.targetNominal) % BigInt(b.denomination) !== 0n) {
        throw new Problem(422, 'not-denomination-multiple', 'The target Nominal must be a multiple of the Denomination');
      }
      const invalid = conventionProblem(b.convention);
      if (invalid) throw new Problem(422, 'invalid-convention', invalid);
      // The WIB date the bid window ends on: Awards settle on it at the earliest.
      const windowEndDate = new Date(Date.parse(b.windowEnd) + 7 * 3_600_000).toISOString().slice(0, 10);
      if (b.settlementDate < windowEndDate || b.settlementDate < b.convention.issueDate || b.settlementDate >= b.convention.maturityDate) {
        throw new Problem(422, 'invalid-settlement-date', 'The settlement date falls on or after the end of the bid window, from the Issue Date and before Maturity');
      }
      const { rows } = await pool.query<AuctionRow>(
        `INSERT INTO auction (series_code, tranche_reference, settlement_date, target_nominal, supply_cap, denomination, window_start, window_end, method, quote, convention, participants, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${auctionColumns}`,
        [b.seriesCode, b.trancheReference, b.settlementDate, b.targetNominal, b.supplyCap, b.denomination, b.windowStart, b.windowEnd, b.method, b.quote, b.convention, b.participants, b.actor],
      );
      return reply.code(201).send(toAuction(rows[0]!));
    },
  );

  app.get(
    '/v1/auctions',
    { schema: { summary: 'Every Auction, newest first', response: { 200: { type: 'array', items: auctionSchema }, 401: problem } } },
    // ponytail: unpaged; a sandbox holds a handful of Auctions.
    async () => (await pool.query<AuctionRow>(`SELECT ${auctionColumns} FROM auction ORDER BY created_at DESC, id`)).rows.map(toAuction),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/auctions/:id',
    { schema: { summary: 'One Auction', params: idParams, response: { 200: auctionSchema, ...problems } } },
    async (request) => toAuction(await findAuction(pool, request.params.id)),
  );

  app.post<{ Params: { id: string }; Body: { bidder: string; bidReference: string; nominal: string; price?: string; yield?: string } }>(
    '/v1/auctions/:id/bids',
    {
      schema: {
        summary: "Record a bank's competitive bid: inside the window, from an eligible bank, a Denomination multiple",
        description:
          'The bidder is the Organization BI authenticated, never a field the bank chose. The same bidder and bidReference ' +
          'again has one effect and answers the original bid; with other content it is refused.',
        params: idParams,
        body: {
          type: 'object',
          required: ['bidder', 'bidReference', 'nominal'],
          additionalProperties: false,
          properties: {
            bidder: { type: 'string', pattern: '^[a-z]{1,32}$' },
            bidReference: { type: 'string', minLength: 1, maxLength: 100 },
            nominal: rupiah,
            price: percent,
            yield: percent,
          },
        },
        response: { 200: bidSchema, 201: bidSchema, ...problems },
      },
    },
    async (request, reply) => {
      const { bidder, bidReference, nominal, price = null, yield: yld = null } = request.body;
      const repeat = async () => {
        const { rows } = await pool.query<BidRow>('SELECT * FROM bid WHERE bidder = $1 AND bid_reference = $2', [bidder, bidReference]);
        const known = rows[0];
        if (!known) return null;
        if (known.auction_id !== request.params.id || known.nominal !== nominal || known.price !== price || known.yield !== yld) {
          throw new Problem(409, 'reference-reused', 'This bid reference is already used for another bid');
        }
        return reply.code(200).send(toBid(known));
      };
      const known = await repeat();
      if (known) return known;

      const a = await findAuction(pool, request.params.id);
      const at = now();
      if (at < a.window_start || at >= a.window_end) throw new Problem(409, 'outside-bid-window', 'Bids are taken only inside the bid window');
      if (!a.participants.includes(bidder)) throw new Problem(403, 'not-eligible', 'The bank is not an eligible participant of this Auction');
      if (BigInt(nominal) % BigInt(a.denomination) !== 0n) {
        throw new Problem(422, 'not-denomination-multiple', 'The bid Nominal must be a multiple of the Denomination');
      }
      const rate = a.quote === 'PRICE' ? price : yld;
      if (rate === null || (a.quote === 'PRICE' ? yld : price) !== null) {
        throw new Problem(422, 'wrong-quote', `Bids in this Auction name a ${a.quote === 'PRICE' ? 'price' : 'yield'} only`);
      }
      if (scaled(rate) === 0n) throw new Problem(422, 'invalid-rate', 'A price or yield must be above zero');
      // A yield bid is checked at the price its yield gives under the convention, as its Award would be.
      const priced = price ?? formatScaled(priceFromYield(a.convention, a.settlement_date, yld!));
      if (settlementAmount(a.convention, a.settlement_date, nominal, priced) === null) {
        throw new Problem(422, 'settlement-not-whole-sen', 'The settlement amount must be whole sen');
      }
      const { rows } = await pool.query<BidRow>(
        `INSERT INTO bid (auction_id, bidder, bid_reference, nominal, price, yield, received_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (bidder, bid_reference) DO NOTHING RETURNING *`,
        [a.id, bidder, bidReference, nominal, price, yld, at],
      );
      // No row: the same bid arrived concurrently and was stored first.
      return rows[0] ? reply.code(201).send(toBid(rows[0])) : repeat();
    },
  );

  app.get<{ Params: { id: string }; Querystring: { bidder?: string } }>(
    '/v1/auctions/:id/bids',
    {
      schema: {
        summary: "The Auction's bids ranked best first (price highest, yield lowest), or only one bidder's own, unranked",
        params: idParams,
        querystring: { type: 'object', additionalProperties: false, properties: { bidder: { type: 'string', pattern: '^[a-z]{1,32}$' } } },
        response: { 200: { type: 'array', items: bidSchema }, ...problems },
      },
    },
    async (request) => {
      const a = await findAuction(pool, request.params.id);
      const rows = ranking(a.quote, (await pool.query<BidRow>('SELECT * FROM bid WHERE auction_id = $1', [a.id])).rows);
      const { bidder } = request.query;
      // A bidder never learns its rank: that would tell it how many better bids others made.
      return bidder ? rows.filter((b) => b.bidder === bidder).map((b) => toBid(b)) : rows.map((b, i) => toBid(b, i + 1));
    },
  );

  app.put<{ Params: { id: string }; Body: { actor: string; awards: AwardInput[] } }>(
    '/v1/auctions/:id/awards',
    {
      schema: {
        summary: 'Propose the Awards of a closed Auction (BI Operator), replacing an earlier proposal; never once approved',
        params: idParams,
        body: {
          type: 'object',
          required: ['actor', 'awards'],
          additionalProperties: false,
          properties: {
            actor: uuid,
            awards: {
              type: 'array',
              maxItems: 1000,
              items: {
                type: 'object',
                required: ['bidId', 'nominal', 'price'],
                additionalProperties: false,
                properties: { bidId: uuid, nominal: rupiah, price: percent, yield: percent },
              },
            },
          },
        },
        response: { 200: awardsSchema, ...problems },
      },
    },
    async (request) => {
      const { actor, awards } = request.body;
      await inTransaction(async (db) => {
        const a = await findAuction(db, request.params.id, true);
        if (a.awards_status === 'APPROVED') throw new Problem(409, 'awards-approved', 'An approved Award cannot be edited');
        if (now() < a.window_end) throw new Problem(409, 'auction-not-closed', 'Awards are set once the bid window has ended');
        const bids = new Map((await db.query<BidRow>('SELECT * FROM bid WHERE auction_id = $1', [a.id])).rows.map((b) => [b.id, b]));
        const awarded: { award: AwardInput; bid: BidRow }[] = [];
        for (const award of awards) {
          const bid = bids.get(award.bidId);
          if (!bid) throw new Problem(422, 'bid-not-found', 'An Award names a bid that is not one of this Auction');
          if (awarded.some((w) => w.bid.id === bid.id)) throw new Problem(422, 'duplicate-award', 'A bid takes at most one Award');
          if (BigInt(award.nominal) % BigInt(a.denomination) !== 0n) {
            throw new Problem(422, 'not-denomination-multiple', 'An Award Nominal must be a multiple of the Denomination');
          }
          if (BigInt(award.nominal) > BigInt(bid.nominal)) throw new Problem(422, 'award-above-bid', 'An Award never exceeds its bid');
          if ((a.quote === 'YIELD') !== (award.yield !== undefined)) {
            throw new Problem(422, 'wrong-quote', a.quote === 'YIELD' ? 'An Award of a yield Auction names its yield' : 'An Award of a price Auction names no yield');
          }
          if (scaled(award.price) === 0n) throw new Problem(422, 'invalid-rate', 'A price must be above zero');
          if (award.yield !== undefined && priceFromYield(a.convention, a.settlement_date, award.yield) !== scaled(award.price)) {
            throw new Problem(422, 'price-not-convention', "The Award price does not follow from its yield under the Series' calculation convention");
          }
          awarded.push({ award, bid });
        }
        if (!inRankOrder(a.quote, [...bids.values()], awarded)) {
          throw new Problem(422, 'award-out-of-rank', 'The Awards must take the ranked bids in order: no better bid passed over, only the last Award partial');
        }
        const total = awarded.reduce((sum, w) => sum + BigInt(w.award.nominal), 0n);
        if (total > BigInt(a.target_nominal)) throw new Problem(422, 'award-above-target', 'The Awards exceed the Auction target');
        await lockTranche(db, a.tranche_reference);
        await checkSupplyCap(db, a, total);
        if (!followsMethod(a, awarded)) throw new Problem(422, 'price-not-method', `The Award prices do not follow ${a.method}`);

        await db.query('DELETE FROM award WHERE auction_id = $1', [a.id]);
        for (const { award } of awarded) {
          const amount = settlementAmount(a.convention, a.settlement_date, award.nominal, award.price);
          if (amount === null) throw new Problem(422, 'settlement-not-whole-sen', 'The settlement amount must be whole sen');
          await db.query(
            'INSERT INTO award (reference, auction_id, bid_id, nominal, price, yield, settlement_amount) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [`AW-${randomUUID()}`, a.id, award.bidId, award.nominal, award.price, award.yield ?? null, amount.toString()],
          );
        }
        await db.query(`UPDATE auction SET awards_status = 'PROPOSED', awards_maker = $2, awards_checker = NULL WHERE id = $1`, [a.id, actor]);
      });
      return awardsOf(pool, request.params.id);
    },
  );

  app.post<{ Params: { id: string }; Body: { actor: string } }>(
    '/v1/auctions/:id/awards/approve',
    {
      schema: {
        summary: 'Approve the proposed Awards (BI Approver, never their maker); approved, they become settlement instructions and never change',
        description: 'The same approver approving again answers the approved Awards (idempotent by Award reference and operation).',
        params: idParams,
        body: actorBody,
        response: { 200: awardsSchema, ...problems },
      },
    },
    async (request) => {
      const { actor } = request.body;
      await inTransaction(async (db) => {
        const a = await findAuction(db, request.params.id, true);
        if (a.awards_status === 'APPROVED') {
          if (a.awards_checker === actor) return;
          throw new Problem(409, 'awards-approved', 'The Awards are already approved');
        }
        if (a.awards_status !== 'PROPOSED') throw new Problem(409, 'no-awards-proposed', 'No Awards are proposed');
        if (a.awards_maker === actor) throw new Problem(403, 'own-awards', 'Nobody approves their own Awards');
        const { rows } = await db.query<{ total: string }>('SELECT coalesce(sum(nominal), 0)::text AS total FROM award WHERE auction_id = $1', [a.id]);
        await lockTranche(db, a.tranche_reference);
        await checkSupplyCap(db, a, BigInt(rows[0]!.total));
        await db.query(`UPDATE auction SET awards_status = 'APPROVED', awards_checker = $2 WHERE id = $1`, [a.id, actor]);
      });
      return awardsOf(pool, request.params.id);
    },
  );

  app.post<{ Params: { id: string }; Body: { actor: string } }>(
    '/v1/auctions/:id/awards/reject',
    {
      schema: {
        summary: 'Reject the proposed Awards (BI Approver, never their maker): the Auction is CLOSED again for a new proposal',
        params: idParams,
        body: actorBody,
        response: { 200: awardsSchema, ...problems },
      },
    },
    async (request) => {
      const { actor } = request.body;
      await inTransaction(async (db) => {
        const a = await findAuction(db, request.params.id, true);
        if (a.awards_status === 'APPROVED') throw new Problem(409, 'awards-approved', 'Approved Awards cannot be rejected');
        if (a.awards_status !== 'PROPOSED') throw new Problem(409, 'no-awards-proposed', 'No Awards are proposed');
        if (a.awards_maker === actor) throw new Problem(403, 'own-awards', 'Nobody rejects their own Awards');
        await db.query('DELETE FROM award WHERE auction_id = $1', [a.id]);
        await db.query('UPDATE auction SET awards_status = NULL, awards_maker = NULL WHERE id = $1', [a.id]);
      });
      return awardsOf(pool, request.params.id);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/auctions/:id/awards',
    { schema: { summary: "The Auction's Awards and their approval", params: idParams, response: { 200: awardsSchema, ...problems } } },
    async (request) => awardsOf(pool, request.params.id),
  );

  return app;
}

/**
 * The bids best first (ADR-0023): in a price Auction the highest price, in a yield Auction the lowest yield; then the
 * earlier receipt.
 */
function ranking(quote: Quote, bids: BidRow[]) {
  const rate = (b: BidRow) => scaled((quote === 'PRICE' ? b.price : b.yield)!);
  return [...bids].sort((x, y) => {
    const [rx, ry] = [rate(x), rate(y)];
    if (rx !== ry) return (quote === 'PRICE' ? ry > rx : rx > ry) ? 1 : -1;
    return x.received_at.getTime() - y.received_at.getTime() || Number(BigInt(x.seq) - BigInt(y.seq));
  });
}

/** Whether the awarded bids are a prefix of the ranking, every one filled in full but the last (ADR-0023). */
function inRankOrder(quote: Quote, bids: BidRow[], awarded: { award: AwardInput; bid: BidRow }[]) {
  const byBid = new Map(awarded.map((w) => [w.bid.id, w.award]));
  const prefix = ranking(quote, bids).slice(0, awarded.length);
  return prefix.every((b, i) => {
    const award = byBid.get(b.id);
    return award !== undefined && (i === prefix.length - 1 || BigInt(award.nominal) === BigInt(b.nominal));
  });
}

/**
 * Whether the Award prices follow the pricing method. MULTIPLE_PRICE: each winner at its own bid (its price, or its yield in a
 * yield Auction). UNIFORM_PRICE: every winner at the stop-out, the worst accepted bid (lowest price, highest yield), and in a
 * yield Auction at one price too.
 */
function followsMethod(a: Pick<AuctionRow, 'method' | 'quote'>, awarded: { award: AwardInput; bid: BidRow }[]) {
  const byPrice = a.quote === 'PRICE';
  const awardRate = (w: AwardInput) => scaled(byPrice ? w.price : w.yield!);
  const bidRate = (b: BidRow) => scaled((byPrice ? b.price : b.yield)!);
  if (a.method === 'MULTIPLE_PRICE') return awarded.every(({ award, bid }) => awardRate(award) === bidRate(bid));
  if (!awarded.length) return true;
  const rates = awarded.map(({ bid }) => bidRate(bid));
  const stopOut = rates.reduce((worst, r) => (byPrice ? (r < worst ? r : worst) : r > worst ? r : worst));
  const price = scaled(awarded[0]!.award.price);
  return awarded.every(({ award }) => awardRate(award) === stopOut && scaled(award.price) === price);
}
