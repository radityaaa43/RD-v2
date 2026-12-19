// Coupon Events: the Record Date snapshot and Entitlements (spec §5.9 steps 1 to 5 and 8, ADR-0010, ADR-0018).
//
// Approve once, execute automatically, control by exception: the terms were approved at issuance, so no human step runs a
// coupon. Every automatic step is in the audit trail as the system's.
//
// - BI's scheduler takes the snapshot of each coupon date of an active fixed coupon Series once its Checkpoint is final:
//   the last Besu block before 00:00:00 WIB on the day after the Record Date (its Record Date offset in business days
//   before the coupon, on the Business Calendar). Ownership comes from a replay projection of canonical Noto history on
//   BI's notary node, reconciled with the hook mirror first (record-snapshot.ts). A failed reconciliation is held as a
//   SNAPSHOT_FAILED Coupon Event that finalizes nothing, retaken only after a maker-checker override; a Checkpoint not yet
//   final, a mirror still catching up or a reconciliation run that is not clean (spec §9.5) is tried again on the next run.
// - The Entitlements (entitlements.ts) and their EntitlementBatch commitment (CALCULATED) are registered in the Series'
//   Fixed Coupon Module from `bi.coupon.servicer` (the module recomputes the commitment), and each bank is sent an
//   entitlement.notification with only its own Entitlement and how it was calculated (REGISTERED). A coupon no bank is
//   entitled to closes at once with nothing to pay (CALCULATED, CLOSED).
// - The Record Date freeze window in AssetRegistry moves on to the next coupon once this one's window ends (spec §2.6).
//
// Funding, Payment Authorizations and Coupon Payments are coupon-payments.ts (#100); a correction batch (batch version 2
// on) is not built.
import { randomBytes } from 'node:crypto';
import { hexlify, id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { auditSystem } from './audit.ts';
import { couponDates } from './bdt.ts';
import type { BesuAdapter } from './besu.ts';
import type { Envelope } from './business-message.ts';
import { addBusinessDays, versionInEffect, type CalendarVersion } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { entitlementBatchCommitment } from './commitments.ts';
import { biOrganizationId } from './config.ts';
import { transaction } from './db.ts';
import { couponFreezeWindow, dfabiSigningIdentities } from './deployments.ts';
import { couponPaymentStatuses, heldColumn } from './coupon-payments.ts';
import { couponEntitlements } from './entitlements.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import { checkpointInstant, recordSnapshot, SnapshotRefusal } from './record-snapshot.ts';

export const couponEventStatuses = ['SNAPSHOT_FAILED', 'CALCULATED', 'REGISTERED'] as const;
type CouponEventStatus = (typeof couponEventStatuses)[number];

/** What a bank is told of how its Entitlement was calculated, beside its eligible Nominal, amount and Checkpoint. */
interface Calculation {
  couponRate: string;
  periodStart: string;
  periodEnd: string;
}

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
  failure: { code: string; message: string; detail?: Record<string, unknown> } | null;
  released_at: Date | null;
  maker_id: string | null;
  checker_id: string | null;
  registration: { transactionHash: string; blockNumber: number } | null;
  calculation: Calculation | null;
  payment_status: string | null;
  payment_failure: string | null;
  funding: { conversionReference: string; salt: string; rtgsConfirmation: object | null; mint: object | null } | null;
  payment_authorization: { transactionHash: string; blockNumber: number; commitment: string } | null;
  held: boolean;
  created_at: Date;
  decided_at: Date | null;
  entitlements: { entitlementId: string; organizationId: string; beneficiary: string; nominal: string; amount: string; status: string; failure: string | null; payment: object | null }[];
}

const columns = `e.*, e.coupon_date::text AS coupon_date, e.record_date::text AS record_date, e.total::text AS total, ${heldColumn},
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
  calculation: r.calculation,
  paymentStatus: r.payment_status,
  paymentFailure: r.payment_failure,
  // The funding salt stays in BI's database.
  funding: r.funding && { conversionReference: r.funding.conversionReference, rtgsConfirmation: r.funding.rtgsConfirmation, mint: r.funding.mint },
  authorization: r.payment_authorization,
  held: r.held,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  entitlements: r.entitlements,
});

const hash32 = { type: ['string', 'null'], pattern: '^0x[0-9a-fA-F]{64}$' } as const;
const raw = (description: string) => ({ type: 'string', pattern: '^[0-9]+$', description }) as const;
const couponEventSchema = {
  type: 'object',
  required: ['id', 'eventId', 'instanceId', 'seriesCode', 'couponDate', 'recordDate', 'calendarVersion', 'status', 'checkpoint', 'held', 'entitlements', 'createdAt'],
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
    calculation: {
      type: ['object', 'null'],
      description: 'How the Entitlements were calculated: the annual rate in percent and the coupon period',
      properties: { couponRate: { type: 'string' }, periodStart: { type: 'string', format: 'date' }, periodEnd: { type: 'string', format: 'date' } },
    },
    paymentStatus: { type: ['string', 'null'], enum: [...couponPaymentStatuses, null], description: 'BI: funding, authorization and payment of an APPROVED Coupon Event; CLOSED once every Entitlement is paid' },
    paymentFailure: { type: ['string', 'null'], description: 'BI: what the funding or closing waits on' },
    funding: {
      type: ['object', 'null'],
      description: "BI: the funding Conversion Reference, Mock RTGS's confirmation of the Government account's debit and the mint to the Treasury Wallet",
      properties: { conversionReference: { type: 'string' }, rtgsConfirmation: { type: ['object', 'null'], additionalProperties: true }, mint: { type: ['object', 'null'], additionalProperties: true } },
    },
    authorization: { type: ['object', 'null'], additionalProperties: true, description: 'BI: the Payment Authorizations in the RD hook and the commitment it holds' },
    held: { type: 'boolean', description: 'Whether something of the Coupon Event is held until a coupon-event.retry override releases it' },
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
          status: { type: 'string', enum: ['CALCULATED', 'APPROVED', 'AUTHORIZED', 'PAYMENT_PENDING', 'PAID', 'PAYMENT_BLOCKED', 'RETRY_PENDING'] },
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

const readers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'] as const;

export interface CouponEventOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  besu?: BesuAdapter;
  peers?: PeerDirectory;
  chainId: number;
  /** The AssetRegistry that holds each Series' Record Date freeze window. */
  registry?: string;
  /** BI's Custodian Wallet Signing Identity: its holding at the Checkpoint is unsold inventory. */
  custodian?: string;
  /** The Checkpoint instant of a Record Date (AppOptions.recordDateCheckpoint). */
  checkpointOf?: (recordDate: string) => number;
}

/** Coupon Events on both stacks: BI's scheduler takes and registers them; a bank reads the ones it was notified of. */
export async function couponEventRoutes(app: FastifyInstance, { pool, checkpointOf = checkpointInstant }: Pick<CouponEventOptions, 'pool' | 'checkpointOf'>) {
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
          const event = mine.find((e) => e.status !== 'SNAPSHOT_FAILED') ?? mine.at(-1);
          return {
            assetInstanceId: s.id,
            seriesCode: s.series_code,
            couponDate,
            recordDate,
            checkpointAt: recordDate ? new Date(checkpointOf(recordDate) * 1000).toISOString() : null,
            couponEvent: event ? { id: event.id, status: event.status } : null,
          };
        }),
      );
    },
  );
}

/**
 * BI's Coupon Event scheduler (spec §5.9 steps 1 to 5): for each coupon of an active fixed coupon Series whose Record Date
 * Checkpoint has passed, it takes the snapshot, calculates the Entitlements and registers them in the Series' Fixed Coupon
 * Module from `bi.coupon.servicer`, with no human step: the terms were approved once, at issuance. A failed snapshot is held,
 * and is retaken only once a `coupon-event.retry` override is approved.
 */
export function couponEventScheduler({
  pool,
  paladin,
  besu,
  peers,
  chainId,
  registry,
  custodian,
  checkpointOf = checkpointInstant,
  reconcile,
  now = () => new Date(),
  log,
}: CouponEventOptions & {
  /** A reconciliation run now: one runs before every Checkpoint is read (spec §9.5). */
  reconcile: () => Promise<{ clean: boolean; runId: string | null }>;
  now?: () => Date;
  log: FastifyBaseLogger;
}) {
  const action = 'take-record-date-snapshot';

  async function snapshot(s: CouponSeriesRow, couponDate: string, recordDate: string, calendarVersion: number, paladin: PaladinAdapter, besu: BesuAdapter, custodian: string) {
    const eventId = eventIdOf(s.instance_id, couponDate);
    // Every Wallet that may hold the Series: each bank's DFABI Holding Wallet, and BI's Custodian Wallet, which earns nothing.
    const banks = (peers?.organizationIds() ?? []).filter((o) => o !== biOrganizationId);
    const holders = new Map<string, string | null>([[(await paladin.resolveSigningIdentity(custodian)).toLowerCase(), null]]);
    const beneficiaries = new Map<string, string>();
    for (const bank of banks) {
      holders.set((await paladin.resolveSigningIdentity(`${bank}.dfabi.holding@${bank}`)).toLowerCase(), bank);
      beneficiaries.set(bank, (await paladin.resolveSigningIdentity(`${bank}.rd.settlement@${bank}`)).toLowerCase());
    }
    const base = [eventId, s.instance_id, s.series_code, couponDate, recordDate, calendarVersion];
    const held = async (failure: { code: string; message: string; detail?: object }) => {
      // Kept, so the failure is visible; nothing is finalized and nothing is paid until an override releases it.
      await transaction(pool, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, failure)
           VALUES ($1, $2, $3, $4, $5, $6, 'SNAPSHOT_FAILED', $7) RETURNING id`,
          [...base, failure],
        );
        await auditSystem(db, action, 'refused', `coupon-event ${rows[0]!.id}`);
      });
      log.error({ alert: 'coupon-snapshot-held', seriesCode: s.series_code, couponDate, code: failure.code }, 'A Record Date snapshot failed; the coupon is held');
    };
    let snapshot;
    try {
      snapshot = await recordSnapshot(
        { paladin, besu },
        { noto: s.noto_address, group: { id: s.group_id, address: s.group_address }, hook: s.hook_address, instant: checkpointOf(recordDate), holders },
      );
    } catch (err) {
      if (!(err instanceof SnapshotRefusal)) throw err;
      if (err.code === 'checkpoint-not-reached' || err.code === 'mirror-lagging') return; // tried again on the next run
      return held({ code: err.code, message: err.message, detail: err.detail }); // T18-A
    }

    const { entitlements, total } = couponEntitlements(
      {
        issueDate: s.terms.issueDate,
        firstCouponDate: s.terms.firstCouponDate!,
        maturityDate: s.terms.maturityDate,
        couponRate: s.terms.couponRate!,
        couponFrequency: s.configuration.couponFrequency!,
        couponRounding: s.configuration.couponRounding!,
      },
      couponDate,
      snapshot.holdings.map((h) => ({ organizationId: h.organizationId, nominal: String(BigInt(h.unlocked) + BigInt(h.locked)) })),
    );
    if (!entitlements.length) {
      // No obligation: the Coupon Event closes with nothing to register, fund or pay (spec §5.11: Retirement waits on it).
      await transaction(pool, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, checkpoint, holdings, terms_reference, total, payment_status)
           VALUES ($1, $2, $3, $4, $5, $6, 'CALCULATED', $7, $8, $9, 0, 'CLOSED') RETURNING id`,
          [...base, snapshot.checkpoint, JSON.stringify(snapshot.holdings), keccakText(s.terms_manifest_cid)],
        );
        await auditSystem(db, action, 'allowed', `coupon-event ${rows[0]!.id}`);
        await auditSystem(db, 'close-coupon-event', 'allowed', `coupon-event ${rows[0]!.id}`);
      });
      return;
    }
    const list = entitlements
      .map((e) => ({ ...e, entitlementId: entitlementIdOf(eventId, e.organizationId), beneficiary: beneficiaries.get(e.organizationId)! }))
      .sort(byId);
    const dates = couponDates(s.terms.firstCouponDate!, s.terms.maturityDate);
    const calculation: Calculation = { couponRate: s.terms.couponRate!, periodStart: dates[dates.indexOf(couponDate) - 1] ?? s.terms.issueDate, periodEnd: couponDate };
    const salt = hexlify(randomBytes(32));
    const commitment = entitlementBatchCommitment(chainId, { eventId, salt, entitlements: list.map(({ entitlementId, beneficiary, amount }) => ({ entitlementId, beneficiary, amount })) });
    await transaction(pool, async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, checkpoint, holdings,
                                   terms_reference, salt, commitment, total, calculation)
         VALUES ($1, $2, $3, $4, $5, $6, 'CALCULATED', $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [...base, snapshot.checkpoint, JSON.stringify(snapshot.holdings), keccakText(s.terms_manifest_cid), salt, commitment, total, calculation],
      );
      for (const e of list) {
        await db.query(
          `INSERT INTO entitlement (coupon_event_id, entitlement_id, organization_id, beneficiary, nominal, amount, status) VALUES ($1, $2, $3, $4, $5, $6, 'CALCULATED')`,
          [rows[0]!.id, e.entitlementId, e.organizationId, e.beneficiary, e.nominal, e.amount],
        );
      }
      await auditSystem(db, action, 'allowed', `coupon-event ${rows[0]!.id}`);
    });
  }

  /** Registers a CALCULATED Coupon Event in the Series' Fixed Coupon Module and tells each bank its own calculation. */
  async function register(event: CouponEventRow, s: CouponSeriesRow, paladin: PaladinAdapter) {
    const target = `coupon-event ${event.id}`;
    let registration;
    try {
      // The key makes a repeated registration the same transaction; the module refuses a second batch version 1.
      const receipt = await paladin.sendToHook(`coupon-event/${event.id}/register`, { id: s.group_id, address: s.group_address }, s.hook_address, dfabiSigningIdentities.couponServicer, 'registerCouponEvent', [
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
    } catch (err) {
      // Held: nothing is funded or paid while the module has not registered it. Retried with the same key.
      const message = err instanceof Error ? err.message : String(err);
      if (event.failure?.message !== message) {
        await pool.query('UPDATE coupon_event SET failure = $2 WHERE id = $1', [event.id, { code: 'not-registered', message: message.slice(0, 500) }]);
        await auditSystem(pool, 'register-coupon-event', 'refused', target);
      }
      return;
    }
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`UPDATE coupon_event SET status = 'REGISTERED', registration = $2, failure = NULL WHERE id = $1 AND status = 'CALCULATED'`, [
        event.id,
        registration,
      ]);
      if (!rowCount) return;
      await db.query(`UPDATE entitlement SET status = 'APPROVED' WHERE coupon_event_id = $1`, [event.id]);
      // Each bank learns only its own Entitlement and how it was calculated (spec §5.9 step 8); nothing waits on it.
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
            calculation: event.calculation!,
            entitlements: event.entitlements
              .filter((e) => e.organizationId === bank)
              .map(({ entitlementId, beneficiary, nominal, amount }) => ({ entitlementId, beneficiary, nominal, amount })),
          },
        });
      }
      await auditSystem(db, 'register-coupon-event', 'allowed', target);
    });
  }

  /** Whether a reconciliation run now is clean: no MISMATCH, and no UNKNOWN, which holds risky actions until verified (spec §9.5). */
  async function reconciled() {
    const { clean, runId } = await reconcile();
    if (!clean || !runId) return false;
    const { rowCount } = await pool.query(`SELECT 1 FROM reconciliation_finding WHERE run_id = $1 AND class = 'UNKNOWN' LIMIT 1`, [runId]);
    return !rowCount;
  }

  /**
   * The Record Date freeze window ends on the payment date (spec §2.6): from then on the AssetRegistry holds the next
   * coupon's, whatever this coupon's payments still wait on, and none after the last coupon.
   */
  const windowSeen = new Map<string, string>();
  async function moveFreezeWindow(s: CouponSeriesRow, calendars: readonly CalendarVersion[], paladin: PaladinAdapter) {
    if (!registry || !s.configuration.recordDateFreezeWindow) return;
    const next = couponDates(s.terms.firstCouponDate!, s.terms.maturityDate).find((d) => Date.parse(`${d}T00:00:00+07:00`) > now().getTime());
    const window = next ? couponFreezeWindow(s.configuration, next, calendars) : { freezeWindowStart: 0, freezeWindowEnd: 0 };
    const key = `${window.freezeWindowStart}/${window.freezeWindowEnd}`;
    if (windowSeen.get(s.instance_id) === key) return;
    const { metadata } = await paladin.registryEntry(registry, s.instance_id);
    if (metadata.freezeWindowStart !== window.freezeWindowStart || metadata.freezeWindowEnd !== window.freezeWindowEnd) {
      await paladin.updateRegistryMetadata(`freeze-window/${s.instance_id}/${key}`, registry, dfabiSigningIdentities.registrar, s.instance_id, { ...metadata, ...window });
      await auditSystem(pool, 'move-freeze-window', 'allowed', `asset-instance ${s.id}`);
    }
    windowSeen.set(s.instance_id, key);
  }

  return {
    async run() {
      if (!paladin || !besu || !custodian) return;
      const [series, calendars, events] = await Promise.all([
        couponSeries(pool),
        heldVersions(pool),
        pool.query<CouponEventRow>(`SELECT ${columns} ORDER BY e.created_at`).then((r) => r.rows),
      ]);
      for (const s of series) {
        for (const couponDate of couponDates(s.terms.firstCouponDate!, s.terms.maturityDate)) {
          const calendar = versionInEffect(calendars, couponDate);
          if (!calendar) continue;
          const recordDate = addBusinessDays(calendar, couponDate, -s.configuration.recordDateOffsetBusinessDays);
          if (now().getTime() < checkpointOf(recordDate) * 1000) continue;
          const mine = events.filter((e) => e.event_id === eventIdOf(s.instance_id, couponDate));
          // Taken once; a failed snapshot is retaken only once an override released it.
          if (mine.some((e) => e.status !== 'SNAPSHOT_FAILED' || !e.released_at)) continue;
          try {
            // Reconciled before the Checkpoint is read (spec §9.5); the snapshot checks the mirror at the Checkpoint itself (T18-A).
            if (!(await reconciled())) {
              log.warn({ alert: 'coupon-snapshot-waits-for-reconciliation', seriesCode: s.series_code, couponDate }, 'The latest reconciliation run is not clean; the Record Date snapshot waits');
              continue;
            }
            await snapshot(s, couponDate, recordDate, calendar.version, paladin, besu, custodian);
          } catch (err) {
            log.warn({ errorCategory: 'coupon-snapshot-failed', seriesCode: s.series_code, couponDate, err }, 'A Record Date snapshot could not be taken; it is tried again');
          }
        }
      }
      for (const s of series) {
        try {
          await moveFreezeWindow(s, calendars, paladin);
        } catch (err) {
          log.warn({ errorCategory: 'freeze-window-not-moved', seriesCode: s.series_code, err }, 'The Record Date freeze window could not be moved; it is tried again');
        }
      }
      for (const e of events.filter((e) => e.status === 'CALCULATED' && e.payment_status !== 'CLOSED')) {
        const s = series.find((c) => c.instance_id === e.instance_id);
        if (s) await register(e, s, paladin);
      }
    },
  };
}

/**
 * entitlement.notification on a bank: the Coupon Event and this bank's own Entitlements, recorded once as BI signed them.
 * Nothing waits on a bank (spec §5.9): a Business Calendar version it cannot match raises a bank-side alert only.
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
    calculation: Calculation;
    entitlements: { entitlementId: string; beneficiary: string; nominal: string; amount: string }[];
  };
  if ((await checkCalendarVersion(m, { calendarVersion: n.calendarVersion, businessDate: n.recordDate })) !== 'valid') {
    console.error(JSON.stringify({ alert: 'entitlement-calendar-mismatch', eventId: n.eventId, calendarVersion: n.calendarVersion, recordDate: n.recordDate }));
  }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, checkpoint, terms_reference,
                               batch_version, commitment, total, message_id, calculation)
     VALUES ($1, $2, $3, $4, $5, $6, 'REGISTERED', $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (event_id) WHERE status IN ('CALCULATED', 'REGISTERED') DO NOTHING RETURNING id`,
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
      n.calculation,
    ],
  );
  if (!rows[0]) return;
  for (const x of n.entitlements) {
    await db.query(
      `INSERT INTO entitlement (coupon_event_id, entitlement_id, organization_id, beneficiary, nominal, amount, status) VALUES ($1, $2, $3, $4, $5, $6, 'APPROVED')`,
      [rows[0].id, x.entitlementId, m.organizationId, x.beneficiary.toLowerCase(), x.nominal, x.amount],
    );
  }
}
