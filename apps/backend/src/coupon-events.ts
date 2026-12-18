// Coupon Events: the Record Date snapshot and Entitlements (spec §5.9 steps 1 to 5 and 8, ADR-0010, ADR-0018).
//
// - A BI Operator takes the snapshot of one coupon date of an active fixed coupon Series once its Checkpoint is final: the
//   last Besu block before 00:00:00 WIB on the day after the Record Date (its Record Date offset in business days before
//   the coupon, on the Business Calendar). Ownership comes from a replay projection of canonical Noto history on BI's
//   notary node, reconciled with the hook mirror first (record-snapshot.ts). A failed reconciliation is kept as a
//   SNAPSHOT_FAILED Coupon Event and finalizes nothing; a Checkpoint not yet final or a mirror still catching up is refused.
// - The Entitlements (entitlements.ts) and their EntitlementBatch commitment await a BI Approver (PENDING_APPROVAL).
// - Approval registers the Coupon Event in the Series' Fixed Coupon Module from `bi.policy.admin` (the module recomputes
//   the commitment), moves the Record Date freeze window to the next coupon where the Product has one, and sends each
//   bank an entitlement.notification with only its own Entitlements, the Checkpoint and the commitment (APPROVED).
//
// Funding, Payment Authorizations and Coupon Payments are coupon-payments.ts (#100); a correction batch (batch version 2
// on) is not built.
import { randomBytes } from 'node:crypto';
import { hexlify, id as keccakText } from 'ethers';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import { couponDates } from './bdt.ts';
import type { BesuAdapter } from './besu.ts';
import type { Envelope } from './business-message.ts';
import { addBusinessDays, versionInEffect } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { entitlementBatchCommitment } from './commitments.ts';
import { biOrganizationId } from './config.ts';
import { dfabiSigningIdentities } from './deployments.ts';
import { couponPaymentStatuses } from './coupon-payments.ts';
import { couponEntitlements } from './entitlements.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import { checkpointInstant, recordSnapshot, SnapshotRefusal } from './record-snapshot.ts';

export const couponEventStatuses = ['SNAPSHOT_FAILED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'] as const;
type CouponEventStatus = (typeof couponEventStatuses)[number];

interface CouponEventRow {
  id: string;
  event_id: string;
  instance_id: string;
  series_code: string;
  coupon_date: string;
  record_date: string;
  calendar_version: number;
  status: CouponEventStatus;
  checkpoint: { blockNumber: number; blockHash: string; timestamp: number } | null;
  holdings: { organizationId: string; owner: string; unlocked: string; locked: string }[] | null;
  terms_reference: string | null;
  batch_version: number;
  salt: string | null;
  commitment: string | null;
  total: string | null;
  failure: { code: string; message: string; detail: Record<string, unknown> } | null;
  maker_id: string | null;
  checker_id: string | null;
  registration: { transactionHash: string; blockNumber: number } | null;
  payment_status: string | null;
  payment_failure: string | null;
  funding: { conversionReference: string; salt: string; rtgsConfirmation: object | null; mint: object | null } | null;
  payment_authorization: { transactionHash: string; blockNumber: number; commitment: string } | null;
  created_at: Date;
  decided_at: Date | null;
  entitlements: { entitlementId: string; organizationId: string; beneficiary: string; nominal: string; amount: string; status: string; failure: string | null; payment: object | null }[];
}

const columns = `e.*, e.coupon_date::text AS coupon_date, e.record_date::text AS record_date, e.total::text AS total,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('entitlementId', n.entitlement_id, 'organizationId', n.organization_id, 'beneficiary', n.beneficiary,
                                                'nominal', n.nominal::text, 'amount', n.amount::text, 'status', n.status, 'failure', n.failure, 'payment', n.payment)
                             ORDER BY n.entitlement_id)
              FROM entitlement n WHERE n.coupon_event_id = e.id), '[]') AS entitlements
  FROM coupon_event e`;

/** The Coupon Event id on the Fixed Coupon Module: one per coupon date of an Asset Instance. */
const eventIdOf = (instanceId: string, couponDate: string) => keccakText(`${instanceId}/coupon/${couponDate}`);
/** One Entitlement per beneficiary Organization per Coupon Event. */
const entitlementIdOf = (eventId: string, organizationId: string) => keccakText(`${eventId}/${organizationId}`);
export const byId = (a: { entitlementId: string }, b: { entitlementId: string }) => (BigInt(a.entitlementId) < BigInt(b.entitlementId) ? -1 : 1);

const toCouponEvent = (r: CouponEventRow) => ({
  id: r.id,
  eventId: r.event_id,
  instanceId: r.instance_id,
  seriesCode: r.series_code,
  couponDate: r.coupon_date,
  recordDate: r.record_date,
  calendarVersion: r.calendar_version,
  status: r.status,
  checkpoint: r.checkpoint,
  holdings: r.holdings,
  termsReference: r.terms_reference,
  batchVersion: r.batch_version,
  commitment: r.commitment,
  total: r.total,
  failure: r.failure,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  registration: r.registration,
  paymentStatus: r.payment_status,
  paymentFailure: r.payment_failure,
  // The funding salt stays in BI's database.
  funding: r.funding && { conversionReference: r.funding.conversionReference, rtgsConfirmation: r.funding.rtgsConfirmation, mint: r.funding.mint },
  authorization: r.payment_authorization,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  entitlements: r.entitlements,
});

const hash32 = { type: ['string', 'null'], pattern: '^0x[0-9a-fA-F]{64}$' } as const;
const raw = (description: string) => ({ type: 'string', pattern: '^[0-9]+$', description }) as const;
const couponEventSchema = {
  type: 'object',
  required: ['id', 'eventId', 'instanceId', 'seriesCode', 'couponDate', 'recordDate', 'calendarVersion', 'status', 'checkpoint', 'entitlements', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    eventId: { type: 'string', description: 'The Coupon Event id on the Fixed Coupon Module, bytes32' },
    instanceId: { type: 'string', description: "The Series' Asset Instance id" },
    seriesCode: { type: 'string' },
    couponDate: { type: 'string', format: 'date' },
    recordDate: { type: 'string', format: 'date' },
    calendarVersion: { type: 'integer' },
    status: { type: 'string', enum: couponEventStatuses },
    checkpoint: {
      type: ['object', 'null'],
      description: 'The Checkpoint: the last final Besu block before 00:00:00 WIB on the day after the Record Date',
      properties: { blockNumber: { type: 'integer' }, blockHash: { type: 'string' }, timestamp: { type: 'integer', description: 'Besu seconds' } },
    },
    holdings: {
      type: ['array', 'null'],
      description: 'BI: each holder at the Checkpoint, raw units; unsold custodian inventory left out',
      items: { type: 'object', properties: { organizationId: { type: 'string' }, owner: { type: 'string' }, unlocked: raw('Unlocked DFABI'), locked: raw('DFABI locked for an unsettled DvP') } },
    },
    termsReference: { ...hash32, description: 'keccak256 of the Terms Manifest CID in force' },
    batchVersion: { type: 'integer' },
    commitment: { ...hash32, description: 'The EntitlementBatch commitment' },
    total: { type: ['string', 'null'], description: 'RD, raw units: the sum of the rounded Entitlements' },
    failure: { type: ['object', 'null'], additionalProperties: true, description: 'Why the snapshot failed; no Entitlement was finalized' },
    makerId: { type: ['string', 'null'] },
    checkerId: { type: ['string', 'null'] },
    registration: { type: ['object', 'null'], additionalProperties: true, description: 'The registration in the Fixed Coupon Module' },
    paymentStatus: { type: ['string', 'null'], enum: [...couponPaymentStatuses, null], description: 'BI: funding, authorization and payment of an APPROVED Coupon Event; CLOSED once every Entitlement is paid' },
    paymentFailure: { type: ['string', 'null'], description: 'BI: what the funding or closing waits on' },
    funding: {
      type: ['object', 'null'],
      description: "BI: the funding Conversion Reference, Mock RTGS's confirmation of the Government account's debit and the mint to the Treasury Wallet",
      properties: { conversionReference: { type: 'string' }, rtgsConfirmation: { type: ['object', 'null'], additionalProperties: true }, mint: { type: ['object', 'null'], additionalProperties: true } },
    },
    authorization: { type: ['object', 'null'], additionalProperties: true, description: 'BI: the Payment Authorizations in the RD hook and the commitment it holds' },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
    entitlements: {
      type: 'array',
      description: "BI: every Entitlement of the Coupon Event; a bank: only its own",
      items: {
        type: 'object',
        properties: {
          entitlementId: { type: 'string' },
          organizationId: { type: 'string' },
          beneficiary: { type: 'string', description: 'The RD Settlement Wallet address' },
          nominal: raw('DFABI at the Checkpoint'),
          amount: raw('RD, whole rupiah'),
          status: { type: 'string', enum: ['CALCULATED', 'APPROVED', 'AUTHORIZED', 'PAYMENT_PENDING', 'PAID', 'DISPUTED', 'PAYMENT_BLOCKED', 'RETRY_PENDING'] },
          failure: { type: ['string', 'null'] },
          payment: { type: ['object', 'null'], additionalProperties: true, description: 'The COUPON transfer in a confirmed block' },
        },
      },
    },
  },
} as const;

const scheduleSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['assetInstanceId', 'seriesCode', 'couponDate', 'recordDate', 'checkpointAt', 'couponEvent'],
    properties: {
      assetInstanceId: { type: 'string', format: 'uuid' },
      seriesCode: { type: 'string' },
      couponDate: { type: 'string', format: 'date' },
      recordDate: { type: ['string', 'null'], format: 'date', description: 'Null without a Business Calendar version in effect' },
      checkpointAt: { type: ['string', 'null'], format: 'date-time', description: '00:00:00 WIB on the day after the Record Date' },
      couponEvent: { type: ['object', 'null'], properties: { id: { type: 'string' }, status: { type: 'string' } }, description: 'The live or latest Coupon Event' },
    },
  },
} as const;

interface CouponSeriesRow {
  id: string;
  instance_id: string;
  series_code: string;
  status: string;
  noto_address: string;
  hook_address: string;
  group_address: string;
  group_id: string;
  terms_manifest_cid: string;
  terms: { issueDate: string; maturityDate: string; couponRate?: string; firstCouponDate?: string };
  configuration: ProductConfiguration;
}

/** BI's active fixed coupon Series, or one of them, with what a Coupon Event needs. */
const couponSeries = (pool: pg.Pool, id?: string) =>
  pool
    .query<CouponSeriesRow>(
      `SELECT a.id, a.instance_id, a.series_code, a.status, a.noto_address, a.hook_address, a.group_address, a.terms_manifest_cid,
              g.verification->>'groupId' AS group_id, st.terms, p.configuration
         FROM asset_instance a
         JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
         JOIN series_terms st ON st.series_id = a.series_id AND st.version = a.terms_version
         JOIN series s ON s.id = a.series_id JOIN product p ON p.id = s.product_id
        WHERE a.status = 'ACTIVE' AND st.terms ? 'firstCouponDate' AND ($1::uuid IS NULL OR a.id = $1)
        ORDER BY a.series_code`,
      [id ?? null],
    )
    .then((r) => r.rows);

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const readers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'] as const;

export interface CouponEventOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  besu?: BesuAdapter;
  peers?: PeerDirectory;
  chainId: number;
  /** BI's Custodian Wallet Signing Identity: its holding at the Checkpoint is unsold inventory. */
  custodian?: string;
  /** The Checkpoint instant of a Record Date (AppOptions.recordDateCheckpoint). */
  checkpointOf?: (recordDate: string) => number;
}

/** Coupon Events on both stacks: BI takes, approves and notifies them; a bank reads the ones it was notified of. */
export async function couponEventRoutes(app: FastifyInstance, { pool, paladin, besu, peers, chainId, custodian, checkpointOf = checkpointInstant }: CouponEventOptions) {
  const find = async (id: string) => {
    const { rows } = await pool.query<CouponEventRow>(`SELECT ${columns} WHERE e.id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'not-found', 'No such Coupon Event');
    return rows[0];
  };

  app.get(
    '/v1/coupon-events',
    { config: { access: readers }, schema: { summary: 'Coupon Events, newest first; a bank sees only its own Entitlements', response: { 200: { type: 'array', items: couponEventSchema }, ...errors } } },
    // ponytail: unpaged; a Series has a coupon every six months.
    async () => (await pool.query<CouponEventRow>(`SELECT ${columns} ORDER BY e.created_at DESC, e.id`)).rows.map(toCouponEvent),
  );

  app.get(
    '/v1/coupon-events/schedule',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'] },
      schema: { summary: "Every coupon date of BI's active fixed coupon Series, with its Record Date, Checkpoint and Coupon Event", response: { 200: scheduleSchema, ...errors } },
    },
    async () => {
      const [series, calendars, events] = await Promise.all([
        couponSeries(pool),
        heldVersions(pool),
        pool.query<{ id: string; event_id: string; status: string }>('SELECT id, event_id, status FROM coupon_event ORDER BY created_at').then((r) => r.rows),
      ]);
      return series.flatMap((s) =>
        couponDates(s.terms.firstCouponDate!, s.terms.maturityDate).map((couponDate) => {
          const calendar = versionInEffect(calendars, couponDate);
          const recordDate = calendar ? addBusinessDays(calendar, couponDate, -s.configuration.recordDateOffsetBusinessDays) : null;
          const eventId = eventIdOf(s.instance_id, couponDate);
          const mine = events.filter((e) => e.event_id === eventId);
          const event = mine.find((e) => e.status === 'PENDING_APPROVAL' || e.status === 'APPROVED') ?? mine.at(-1);
          return {
            assetInstanceId: s.id,
            seriesCode: s.series_code,
            couponDate,
            recordDate,
            checkpointAt: recordDate ? new Date(checkpointInstant(recordDate) * 1000).toISOString() : null,
            couponEvent: event ? { id: event.id, status: event.status } : null,
          };
        }),
      );
    },
  );

  app.post<{ Body: { assetInstanceId: string; couponDate: string } }>(
    '/v1/coupon-events',
    {
      config: { access: ['bi.operator'] },
      schema: {
        summary: 'Take the Record Date snapshot of a coupon and calculate its Entitlements (BI Operator), once the Checkpoint is final',
        body: {
          type: 'object',
          required: ['assetInstanceId', 'couponDate'],
          additionalProperties: false,
          properties: { assetInstanceId: { type: 'string', format: 'uuid' }, couponDate: { type: 'string', format: 'date' } },
        },
        response: { 201: couponEventSchema, ...errors, 422: problemResponse, 502: problemResponse },
      },
    },
    async (request, reply) => {
      const { assetInstanceId, couponDate } = request.body;
      const action = 'take-record-date-snapshot';
      const target = `asset-instance ${assetInstanceId}`;
      if (!paladin || !besu || !custodian) throw new Problem(502, 'ledger-unconfigured', 'This Organization has no Paladin or Besu node configured');
      const [s] = await couponSeries(pool, assetInstanceId);
      if (!s) return refuse(pool, request, action, target, new Problem(409, 'no-coupon-series', 'Not an active fixed coupon Series'));
      if (!couponDates(s.terms.firstCouponDate!, s.terms.maturityDate).includes(couponDate)) {
        return refuse(pool, request, action, target, new Problem(422, 'not-a-coupon-date', 'Not a coupon date of the Series'));
      }
      const calendar = versionInEffect(await heldVersions(pool), couponDate);
      if (!calendar) return refuse(pool, request, action, target, new Problem(409, 'no-calendar', 'No Business Calendar version is in effect on the coupon date'));
      const recordDate = addBusinessDays(calendar, couponDate, -s.configuration.recordDateOffsetBusinessDays);
      const eventId = eventIdOf(s.instance_id, couponDate);
      const live = await pool.query("SELECT 1 FROM coupon_event WHERE event_id = $1 AND status IN ('PENDING_APPROVAL', 'APPROVED')", [eventId]);
      if (live.rowCount) return refuse(pool, request, action, target, new Problem(409, 'coupon-event-exists', 'The coupon already has a Coupon Event awaiting approval or approved'));

      // Every Wallet that may hold the Series: each bank's DFABI Holding Wallet, and BI's Custodian Wallet, which earns nothing.
      const banks = (peers?.organizationIds() ?? []).filter((o) => o !== biOrganizationId);
      const holders = new Map<string, string | null>();
      const beneficiaries = new Map<string, string>();
      try {
        holders.set((await paladin.resolveSigningIdentity(custodian)).toLowerCase(), null);
        for (const bank of banks) {
          holders.set((await paladin.resolveSigningIdentity(`${bank}.dfabi.holding@${bank}`)).toLowerCase(), bank);
          beneficiaries.set(bank, (await paladin.resolveSigningIdentity(`${bank}.rd.settlement@${bank}`)).toLowerCase());
        }
      } catch {
        throw new Problem(502, 'wallet-unresolved', "A bank's Wallet could not be resolved through its node; try again");
      }
      const base = [eventId, s.instance_id, s.series_code, couponDate, recordDate, calendar.version, request.user!.id];
      let snapshot;
      try {
        snapshot = await recordSnapshot(
          { paladin, besu },
          { noto: s.noto_address, group: { id: s.group_id, address: s.group_address }, hook: s.hook_address, instant: checkpointOf(recordDate), holders },
        );
      } catch (err) {
        if (!(err instanceof SnapshotRefusal)) throw err;
        if (err.code === 'checkpoint-not-reached' || err.code === 'mirror-lagging') {
          return refuse(pool, request, action, target, new Problem(409, err.code, err.message, 'Try again later; nothing was recorded'));
        }
        // Reconciliation failed: kept, so the failure is visible, and nothing is finalized (T18-A).
        await pool.query(
          `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, maker_id, status, failure)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'SNAPSHOT_FAILED', $8)`,
          [...base, { code: err.code, message: err.message, detail: err.detail }],
        );
        return refuse(pool, request, action, target, new Problem(409, err.code, err.message, 'The Record Date snapshot failed reconciliation; no Entitlement was finalized'));
      }

      const { entitlements, total } = couponEntitlements(
        { issueDate: s.terms.issueDate, firstCouponDate: s.terms.firstCouponDate!, maturityDate: s.terms.maturityDate, couponRate: s.terms.couponRate! },
        couponDate,
        snapshot.holdings.map((h) => ({ organizationId: h.organizationId, nominal: String(BigInt(h.unlocked) + BigInt(h.locked)) })),
      );
      if (!entitlements.length) return refuse(pool, request, action, target, new Problem(409, 'nothing-entitled', 'No bank held the Series at the Checkpoint'));
      const list = entitlements
        .map((e) => ({ ...e, entitlementId: entitlementIdOf(eventId, e.organizationId), beneficiary: beneficiaries.get(e.organizationId)! }))
        .sort(byId);
      const salt = hexlify(randomBytes(32));
      const commitment = entitlementBatchCommitment(chainId, { eventId, salt, entitlements: list.map(({ entitlementId, beneficiary, amount }) => ({ entitlementId, beneficiary, amount })) });

      const db = await pool.connect();
      let id: string;
      try {
        await db.query('BEGIN');
        const { rows } = await db
          .query<{ id: string }>(
            `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, maker_id, status, checkpoint, holdings,
                                       terms_reference, salt, commitment, total)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING_APPROVAL', $8, $9, $10, $11, $12, $13) RETURNING id`,
            [...base, snapshot.checkpoint, JSON.stringify(snapshot.holdings), keccakText(s.terms_manifest_cid), salt, commitment, total],
          )
          .catch(async (err: { code?: string }) => {
            if (err.code !== '23505') throw err;
            throw new Problem(409, 'coupon-event-exists', 'The coupon already has a Coupon Event awaiting approval or approved');
          });
        id = rows[0]!.id;
        for (const e of list) {
          await db.query(
            `INSERT INTO entitlement (coupon_event_id, entitlement_id, organization_id, beneficiary, nominal, amount, status) VALUES ($1, $2, $3, $4, $5, $6, 'CALCULATED')`,
            [id, e.entitlementId, e.organizationId, e.beneficiary, e.nominal, e.amount],
          );
        }
        await audit(db, request, action, 'allowed', `coupon-event ${id}`);
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        if (err instanceof Problem) return refuse(pool, request, action, target, err);
        throw err;
      } finally {
        db.release();
      }
      return reply.code(201).send(toCouponEvent(await find(id)));
    },
  );

  const decide = async (request: FastifyRequest<{ Params: { id: string } }>, decision: 'approve' | 'reject') => {
    const action = `${decision}-coupon-event`;
    const event = await find(request.params.id);
    const target = `coupon-event ${event.id}`;
    if (event.maker_id === request.user!.id) await refuse(pool, request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
    if (event.status !== 'PENDING_APPROVAL') await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Coupon Event is not PENDING_APPROVAL'));
    let registration: object | null = null;
    if (decision === 'approve') {
      if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const [s] = (await couponSeries(pool)).filter((c) => c.instance_id === event.instance_id);
      if (!s) await refuse(pool, request, action, target, new Problem(409, 'no-coupon-series', 'The Series is no longer active'));
      const group = { id: s!.group_id, address: s!.group_address };
      try {
        // The keys make a repeated approval the same transactions; the module refuses a second batch version 1.
        const receipt = await paladin.sendToHook(`coupon-event/${event.id}/register`, group, s!.hook_address, dfabiSigningIdentities.policyAdmin, 'registerCouponEvent', [
          {
            eventId: event.event_id,
            checkpoint: event.checkpoint!.blockNumber,
            termsReference: event.terms_reference,
            batchVersion: event.batch_version,
            commitment: event.commitment,
            salt: event.salt,
          },
          [...event.entitlements].sort(byId).map((e) => ({ entitlementId: e.entitlementId, beneficiary: e.beneficiary, amount: e.amount })),
        ]);
        registration = { transactionId: receipt.transactionId, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
      } catch {
        throw new Problem(502, 'coupon-event-not-registered', "The Series' Fixed Coupon Module did not register the Coupon Event; nothing changed");
      }
      // The Record Date freeze window moves on only once the coupon is paid in full (coupon-payments.ts, spec §2.6).
    }
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const { rowCount } = await db.query(
        `UPDATE coupon_event SET status = $2, checker_id = $3, registration = $4, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL'`,
        [event.id, decision === 'approve' ? 'APPROVED' : 'REJECTED', request.user!.id, registration],
      );
      if (!rowCount) throw new Problem(409, 'wrong-status', 'The Coupon Event is no longer PENDING_APPROVAL');
      if (decision === 'approve') {
        await db.query(`UPDATE entitlement SET status = 'APPROVED' WHERE coupon_event_id = $1`, [event.id]);
        // Each bank learns only its own Entitlements (spec §5.9 step 8), with what it needs to check them later.
        for (const bank of [...new Set(event.entitlements.map((e) => e.organizationId))]) {
          await enqueueMessage(db, {
            messageType: 'entitlement.notification',
            recipientOrganizationId: bank,
            correlationId: event.event_id,
            schemaVersion: 1,
            payload: {
              eventId: event.event_id,
              instanceId: event.instance_id,
              seriesCode: event.series_code,
              couponDate: event.coupon_date,
              recordDate: event.record_date,
              calendarVersion: event.calendar_version,
              checkpoint: event.checkpoint!,
              termsReference: event.terms_reference!,
              batchVersion: event.batch_version,
              commitment: event.commitment!,
              entitlements: event.entitlements
                .filter((e) => e.organizationId === bank)
                .map(({ entitlementId, beneficiary, nominal, amount }) => ({ entitlementId, beneficiary, nominal, amount })),
            },
          });
        }
      }
      await audit(db, request, action, 'allowed', target);
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
    return toCouponEvent(await find(event.id));
  };

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/coupon-events/:id/${decision}`,
      {
        config: { access: ['bi.approver'] },
        schema: {
          summary:
            decision === 'approve'
              ? "Approve a Coupon Event's Entitlements (BI Approver, never its maker): bi.policy.admin registers it in the Series' Fixed Coupon Module and each bank is told its own"
              : "Reject a Coupon Event's Entitlements (BI Approver, never its maker)",
          params: idParams,
          response: { 200: couponEventSchema, ...errors, 502: problemResponse },
        },
      },
      (request) => decide(request, decision),
    );
  }
}

/**
 * entitlement.notification on a bank: the Coupon Event and this bank's own Entitlements, recorded once as BI signed them.
 * An Entitlement whose Business Calendar version the bank cannot match is recorded DISPUTED: it stays an obligation.
 */
export async function receiveEntitlementNotification(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (e.senderOrganizationId !== biOrganizationId || m.organizationId === biOrganizationId) {
    console.error(JSON.stringify({ alert: 'entitlement-notification-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const n = e.payload as {
    eventId: string;
    instanceId: string;
    seriesCode: string;
    couponDate: string;
    recordDate: string;
    calendarVersion: number;
    checkpoint: object;
    termsReference: string;
    batchVersion: number;
    commitment: string;
    entitlements: { entitlementId: string; beneficiary: string; nominal: string; amount: string }[];
  };
  const calendar = await checkCalendarVersion(m, { calendarVersion: n.calendarVersion, businessDate: n.recordDate });
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, checkpoint, terms_reference,
                               batch_version, commitment, total, message_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'APPROVED', $7, $8, $9, $10, $11, $12)
     ON CONFLICT (event_id) WHERE status IN ('PENDING_APPROVAL', 'APPROVED') DO NOTHING RETURNING id`,
    [
      n.eventId,
      n.instanceId.toLowerCase(),
      n.seriesCode,
      n.couponDate,
      n.recordDate,
      n.calendarVersion,
      n.checkpoint,
      n.termsReference,
      n.batchVersion,
      n.commitment,
      String(n.entitlements.reduce((sum, x) => sum + BigInt(x.amount), 0n)),
      e.messageId,
    ],
  );
  if (!rows[0]) return;
  for (const x of n.entitlements) {
    await db.query(
      `INSERT INTO entitlement (coupon_event_id, entitlement_id, organization_id, beneficiary, nominal, amount, status, failure) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        rows[0].id,
        x.entitlementId,
        m.organizationId,
        x.beneficiary.toLowerCase(),
        x.nominal,
        x.amount,
        calendar === 'valid' ? 'APPROVED' : 'DISPUTED',
        calendar === 'valid' ? null : `The Coupon Event names Business Calendar version ${n.calendarVersion}, not the one in effect on ${n.recordDate}`,
      ],
    );
  }
}
