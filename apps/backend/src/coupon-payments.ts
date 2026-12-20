// Coupon funding and Coupon Payments on BI (spec §5.9 steps 6, 7 and 9, §4.3, ADR-0010, FR-10), as a Recovery Engine
// handler: an automated scheduled payment of the Entitlements of an APPROVED Coupon Event (coupon-events.ts). It runs
// FUNDING_PENDING → FUNDED → MINT_PENDING → AUTHORIZATION_PENDING → SCHEDULED → PAYING → CLOSED, one recorded step at a
// time, so a restart resumes it. No bank approves or verifies anything; each is told its calculation and its payment:
//
// - Funding, once per Coupon Event: Mock RTGS debits the simulated Government account and credits BI's RD technical account
//   under one funding Conversion Reference; `bi.rd.conversion.registrar` registers it in the RD hook bound to the event,
//   and `bi.rd.minter` mints exactly the approved total to the Treasury Wallet, where the hook reserves it for the event.
// - Authorization: `bi.coupon.servicer`, the Signing Identity limited to coupon servicing, registers the Payment
//   Authorizations from approved terms; the hook refuses a list that does not produce the EntitlementBatch commitment registered in the
//   Series' Fixed Coupon Module, and BI reads back what the hook holds before paying anything.
// - Schedule: payments start on the payment date, WIB: the coupon date, or the next business day on the BI calendar.
//   Before it, or while the event's funding is not available, nothing is paid.
// - Payment, per Entitlement: a COUPON transfer Treasury Wallet → the bank's RD Settlement Wallet that consumes its
//   single-use authorization in the same transition (AUTHORIZED → PAYMENT_PENDING → PAID). Once final, BI records it in
//   the Fixed Coupon Module and tells the bank. A freeze or lost eligibility holds it (PAYMENT_BLOCKED) while the others
//   are paid; a reverted transfer waits for a BI Operator's retry (RETRY_PENDING), under a new Settlement Attempt and
//   from the same reserve, never a new mint. None of them removes the obligation.
// - The Coupon Event closes only when every Entitlement is PAID. The Record Date freeze window does not wait for it: it
//   ends on the payment date (spec §2.6), and BI's scheduler then moves it on to the next coupon (coupon-events.ts).
//
// ponytail: no escalation past a deadline and no compensation of a funding whose mint cannot land (void-before-compensate,
// as RD Issuance); add them with the Recovery console (#106).
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { auditSystem } from './audit.ts';
import type { Envelope } from './business-message.ts';
import { addBusinessDays, isBusinessDay, versionInEffect, wibDate } from './business-calendar.ts';
import { heldVersions } from './calendar.ts';
import { conversionReferenceCommitment, couponPaymentKey } from './commitments.ts';
import { biOrganizationId } from './config.ts';
import { withConversionLock } from './conversion-record.ts';
import { confirmationBytes32 } from './conversions.ts';
import { transaction } from './db.ts';
import { dfabiSigningIdentities, rdInstance, rdSigningIdentities } from './instances.ts';
import { notoTransfersListener } from './ledger-events.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import { reserveMint } from './mint-room.ts';
import { book } from './giro.ts';
import { MockRtgsRefusal, type Confirmation, type MockRtgsAdapter } from './mock-rtgs.ts';
import type { HookGroup, PaladinAdapter } from './paladin.ts';
import { Problem } from './problem.ts';
import { couponPaymentRefusal, currentRdPolicy } from './rd-policy.ts';
import type { RecoveryEngine } from './recovery.ts';

export const couponPaymentStatuses = ['FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'AUTHORIZATION_PENDING', 'SCHEDULED', 'PAYING', 'CLOSED'] as const;
type PaymentStatus = (typeof couponPaymentStatuses)[number];
const fundingOperation = 'rd.coupon-funding';
const paymentOperation = 'rd.coupon-payment';
/** Mock RTGS's simulated Government account: the SBN issuer pays its coupons from it. */
export const governmentAccount = 'government.rkun';
const treasury = 'bi.rd.treasury';
const ids = rdSigningIdentities;

interface Funding {
  conversionReference: string;
  salt: string;
  commitment: string;
  rtgsConfirmation: Confirmation | null;
  mint: { transactionHash: string; blockNumber: number } | null;
}

interface EventRow {
  id: string;
  event_id: string;
  instance_id: string;
  coupon_date: string;
  total: string;
  salt: string;
  commitment: string;
  payment_status: PaymentStatus | null;
  funding: Funding | null;
  /** The authorizeCouponPayments transaction and the commitment the RD hook was read back to hold. */
  payment_authorization: { transactionHash: string; blockNumber: number; commitment: string } | null;
  released_at: Date | null;
}

interface EntitlementRow {
  entitlement_id: string;
  organization_id: string;
  beneficiary: string;
  amount: string;
  status: string;
  failure: string | null;
  payment: { transactionHash: string; blockNumber: number; notified: boolean } | null;
}

/** The Series' Pente group and DFABI hook, whatever its lifecycle status: a final coupon is paid at Maturity. */
const seriesOf = async (pool: pg.Pool, instanceId: string) =>
  (
    await pool.query<{ group_id: string; group_address: string; hook_address: string }>(
      `SELECT g.verification->>'groupId' AS group_id, a.group_address, a.hook_address
         FROM asset_instance a JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
        WHERE a.instance_id = $1`,
      [instanceId],
    )
  ).rows[0]!;

export interface CouponPaymentOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  paladin?: PaladinAdapter;
  mockRtgs?: MockRtgsAdapter;
  chainId: number;
  /** The conversion settlement time limit: the funding attempt's escalation limit. */
  timeLimitMs: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

export function couponPayments({ pool, engine, paladin, mockRtgs, chainId, timeLimitMs, now = () => new Date(), log }: CouponPaymentOptions) {
  const fundingSpec = (e: EventRow) => ({
    operationType: fundingOperation,
    businessReference: e.funding!.conversionReference,
    parties: [biOrganizationId],
    signingIdentities: [ids.conversionRegistrar, ids.minter, ids.couponServicer],
    deadline: new Date(now().getTime() + timeLimitMs),
  });
  const paymentSpec = (n: EntitlementRow) => ({
    operationType: paymentOperation,
    businessReference: n.entitlement_id,
    parties: [biOrganizationId, n.organization_id],
    signingIdentities: [treasury, dfabiSigningIdentities.couponServicer],
    deadline: new Date(now().getTime() + timeLimitMs),
  });

  const setEvent = (db: pg.Pool | pg.PoolClient, e: EventRow, set: Partial<Pick<EventRow, 'payment_status' | 'funding'>> & { payment_authorization?: object }) => {
    const columns = Object.keys(set);
    return db.query(`UPDATE coupon_event SET payment_failure = NULL${columns.map((c, i) => `, ${c} = $${i + 2}`).join('')} WHERE id = $1`, [e.id, ...Object.values(set)]);
  };
  const waitEvent = async (e: EventRow, why: string) => {
    await pool.query('UPDATE coupon_event SET payment_failure = $2 WHERE id = $1', [e.id, why.slice(0, 500)]);
    return false;
  };
  const setEntitlement = (db: pg.Pool | pg.PoolClient, e: EventRow, n: EntitlementRow, status: string, failure: string | null, payment: object | null = null) =>
    db.query('UPDATE entitlement SET status = $3, failure = $4, payment = coalesce($5, payment) WHERE coupon_event_id = $1 AND entitlement_id = $2', [
      e.id,
      n.entitlement_id,
      status,
      failure?.slice(0, 500) ?? null,
      payment,
    ]);
  /** A Noto transaction is final once its Transfer event is in a confirmed block this node indexed. */
  const finalBlock = async (noto: string, transactionHash: string) =>
    (await pool.query<{ block_number: string }>('SELECT block_number FROM ledger_event WHERE listener = $1 AND transaction_hash = $2', [notoTransfersListener(noto), transactionHash])).rows[0]
      ?.block_number;

  /** The coupon's payment date: the coupon date, or the next business day on the BI calendar version in effect on it. */
  const paymentDate = async (couponDate: string) => {
    const calendar = versionInEffect(await heldVersions(pool), couponDate);
    if (!calendar) throw new Error(`no Business Calendar version is in effect on ${couponDate}`);
    return isBusinessDay(calendar, couponDate) ? couponDate : addBusinessDays(calendar, couponDate, 1);
  };

  /** One funding, authorization or scheduling step of the Coupon Event; returns false when it must wait. */
  async function fund(e: EventRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    if (!e.payment_status) {
      const conversionReference = `CR-${randomUUID()}`;
      const salt = `0x${randomBytes(32).toString('hex')}`;
      const commitment = conversionReferenceCommitment(chainId, { reference: conversionReference, conversionType: 'COUPON_FUNDING', wallet: treasury, amount: e.total, salt });
      const rd = await rdInstance(pool);
      if (!rd) throw new Error('RD has no active Asset Instance');
      // Nothing is debited while the RD hook would refuse the mint: asked again every poll.
      const refusal = await reserveMint(pool, paladin, rd, { organizationId: biOrganizationId, wallet: treasury, amount: e.total, perIssuance: true }, (db) =>
        setEvent(db, e, { payment_status: 'FUNDING_PENDING', funding: { conversionReference, salt, commitment, rtgsConfirmation: null, mint: null } }),
      );
      return refusal ? waitEvent(e, `not funded yet: ${refusal}`) : true;
    }
    if (e.payment_status === 'SCHEDULED') {
      if (wibDate(now()) < (await paymentDate(e.coupon_date))) return false;
      await setEvent(pool, e, { payment_status: 'PAYING' });
      await auditSystem(pool, 'start-coupon-payments', 'allowed', `coupon-event ${e.id}`);
      return true;
    }
    const f = e.funding!;
    let attempt = await engine.open(fundingSpec(e));
    const target = `coupon-event ${e.id}`;
    if (attempt.status === 'FAILED') {
      // A refused or reverted step holds the whole Coupon Event until a maker-checker override releases it; then a new
      // Settlement Attempt under the same funding Conversion Reference, never a second funding or mint.
      if (!e.released_at) return false;
      attempt = await engine.next(fundingSpec(e));
      await pool.query('UPDATE coupon_event SET released_at = NULL WHERE id = $1', [e.id]);
    }

    if (e.payment_status === 'FUNDING_PENDING') {
      let confirmation;
      try {
        confirmation = await book(pool, mockRtgs, { reference: f.conversionReference, type: 'debit', account: governmentAccount, amount: e.total });
      } catch (err) {
        if (err instanceof MockRtgsRefusal) {
          // Funding not available holds the whole Coupon Event until the manual payment override (spec §5.9): never retried by itself.
          await engine.mark(attempt, 'FAILED');
          await auditSystem(pool, 'fund-coupon-event', 'refused', target);
          return waitEvent(e, `Mock RTGS refused the Government account's debit: ${err.problemType}`);
        }
        throw err;
      }
      await setEvent(pool, e, { payment_status: 'FUNDED', funding: { ...f, rtgsConfirmation: confirmation } });
      await auditSystem(pool, 'fund-coupon-event', 'allowed', target);
      return true;
    }

    const rd = await rdInstance(pool);
    if (!rd) throw new Error('RD has no active Asset Instance');

    if (e.payment_status === 'FUNDED') {
      const wallet = await paladin.resolveSigningIdentity(treasury);
      const registered = await engine.submit(attempt, 'register', (key) =>
        paladin.sendToHook(key, rd.group, rd.hook, ids.conversionRegistrar, 'registerCouponFundingReference', [
          f.commitment,
          e.event_id,
          wallet,
          e.total,
          confirmationBytes32(f.rtgsConfirmation!.confirmationId),
        ]),
      );
      if (registered.status === 'pending') return waitEvent(e, `the funding reference's registration is not confirmed: ${registered.reason ?? 'submitted'}`);
      if (registered.status === 'failed') {
        await engine.mark(attempt, 'FAILED');
        await auditSystem(pool, 'register-coupon-funding', 'refused', target);
        return waitEvent(e, `the RD hook refused the funding reference: ${registered.failure}`);
      }
      await setEvent(pool, e, { payment_status: 'MINT_PENDING' });
      return true;
    }

    if (e.payment_status === 'MINT_PENDING') {
      const mint = await engine.submit(attempt, 'mint', (key) => paladin.mintNoto(key, rd.noto, ids.minter, treasury, e.total, f.commitment), { newOperation: true });
      if (mint.status === 'pending') return waitEvent(e, `the funding mint is not confirmed: ${mint.reason ?? 'submitted'}`);
      if (mint.status === 'failed') {
        await engine.mark(attempt, 'FAILED');
        await auditSystem(pool, 'mint-coupon-funding', 'refused', target);
        return waitEvent(e, `the funding mint reverted: ${mint.failure}`);
      }
      const block = await finalBlock(rd.noto, mint.receipt.transactionHash);
      if (!block) return waitEvent(e, 'the funding mint is not yet in a confirmed block');
      await setEvent(pool, e, { payment_status: 'AUTHORIZATION_PENDING', funding: { ...f, mint: { transactionHash: mint.receipt.transactionHash, blockNumber: Number(block) } } });
      return true;
    }

    // AUTHORIZATION_PENDING
    const entitlements = (await pool.query<EntitlementRow>('SELECT * FROM entitlement WHERE coupon_event_id = $1', [e.id])).rows
      .map((n) => ({ entitlementId: n.entitlement_id, beneficiary: n.beneficiary, amount: String(n.amount) }))
      .sort((a, b) => (BigInt(a.entitlementId) < BigInt(b.entitlementId) ? -1 : 1));
    // Registered once: after a read-back that disagreed, the override only reads the RD hook back again.
    let receipt = e.payment_authorization;
    if (!receipt) {
      const authorized = await engine.submit(attempt, 'authorize', (key) =>
        paladin.sendToHook(key, rd.group, rd.hook, ids.couponServicer, 'authorizeCouponPayments', [e.event_id, e.salt, e.commitment, entitlements]),
      );
      if (authorized.status === 'pending') return waitEvent(e, `the Payment Authorizations are not confirmed: ${authorized.reason ?? 'submitted'}`);
      if (authorized.status === 'failed') {
        // A commitment or total mismatch: the whole Coupon Event is held, nothing is authorized or paid.
        await engine.mark(attempt, 'FAILED');
        await auditSystem(pool, 'authorize-coupon-payments', 'refused', target);
        return waitEvent(e, `the RD hook refused the Payment Authorizations: ${authorized.failure}`);
      }
      receipt = { transactionHash: authorized.receipt.transactionHash, blockNumber: authorized.receipt.blockNumber, commitment: e.commitment };
    }
    // AC-10.4: what the RD group holds must be the commitment registered in the Series' group; the groups cannot read each other.
    const held = await paladin.couponFunding(rd.group, rd.hook, e.event_id);
    const { transactionHash, blockNumber } = receipt;
    if (held.commitment.toLowerCase() !== e.commitment.toLowerCase() || held.amount !== e.total) {
      // Held like any anomaly: the attempt fails, so only a coupon-event.retry override reads the hook back again.
      log.error({ alert: 'coupon-authorization-mismatch', couponEventId: e.id }, 'The RD hook holds another commitment or total than the Coupon Event');
      await transaction(pool, async (db) => {
        await db.query('UPDATE coupon_event SET payment_authorization = $2 WHERE id = $1', [e.id, { transactionHash, blockNumber, commitment: held.commitment }]);
        await engine.mark(attempt, 'FAILED', null, db);
        await auditSystem(db, 'authorize-coupon-payments', 'refused', target);
      });
      return waitEvent(e, 'The RD hook holds another commitment or total than the Coupon Event; nothing is paid');
    }
    await transaction(pool, async (db) => {
      await setEvent(db, e, { payment_status: 'SCHEDULED', payment_authorization: { transactionHash, blockNumber, commitment: held.commitment } });
      await db.query(`UPDATE entitlement SET status = 'AUTHORIZED' WHERE coupon_event_id = $1 AND status = 'APPROVED'`, [e.id]);
      await engine.mark(attempt, 'SETTLED', { commitment: held.commitment, funded: held.amount }, db);
      await auditSystem(db, 'authorize-coupon-payments', 'allowed', target);
    });
    return true;
  }

  /** Moves one Entitlement as far as it goes now. */
  async function pay(e: EventRow, n: EntitlementRow, paladin: PaladinAdapter) {
    if (n.status === 'AUTHORIZED' || n.status === 'PAYMENT_BLOCKED') {
      const blocked = couponPaymentRefusal(await currentRdPolicy(pool), { organizationId: n.organization_id, wallet: `${n.organization_id}.rd.settlement` }, String(n.amount));
      if (blocked) {
        if (blocked !== n.failure || n.status !== 'PAYMENT_BLOCKED') await setEntitlement(pool, e, n, 'PAYMENT_BLOCKED', blocked);
        return;
      }
      // After a reverted transfer, released by an override: a new Settlement Attempt under the same authorization.
      if ((await engine.open(paymentSpec(n))).status === 'FAILED') await engine.next(paymentSpec(n));
      await setEntitlement(pool, e, n, 'PAYMENT_PENDING', null);
      n = { ...n, status: 'PAYMENT_PENDING' };
    }
    if (n.status !== 'PAYMENT_PENDING') return; // PAID and RETRY_PENDING wait here

    const rd = await rdInstance(pool);
    if (!rd) throw new Error('RD has no active Asset Instance');
    const attempt = await engine.open(paymentSpec(n));
    const to = `${n.organization_id}.rd.settlement@${n.organization_id}`;
    const sent = await engine.submit(attempt, 'transfer', (key) => paladin.transferNoto(key, rd.noto, treasury, to, String(n.amount), couponPaymentKey(n.entitlement_id, e.salt)), {
      newOperation: true,
    });
    if (sent.status === 'pending') return setEntitlement(pool, e, n, 'PAYMENT_PENDING', `The COUPON transfer is not confirmed: ${sent.reason ?? 'submitted'}`);
    if (sent.status === 'failed') {
      // The transfer reverted, and with it the authorization's consumption (T19-A): the obligation and its reserve stay.
      await transaction(pool, async (db) => {
        await engine.mark(attempt, 'FAILED', null, db);
        await setEntitlement(db, e, n, 'RETRY_PENDING', `The COUPON transfer reverted: ${sent.failure}`);
        await auditSystem(db, 'pay-entitlement', 'refused', `entitlement ${n.entitlement_id}`);
      });
      return;
    }
    const block = await finalBlock(rd.noto, sent.receipt.transactionHash);
    if (!block) return;
    const payment = { transactionHash: sent.receipt.transactionHash, blockNumber: Number(block) };
    // The Fixed Coupon Module records it on BI's word (spec §5.9); the Series' group cannot see the RD transfer.
    const s = await seriesOf(pool, e.instance_id);
    const recorded = await engine.submit(attempt, 'record', (key) =>
      paladin.sendToHook(key, { id: s.group_id, address: s.group_address } satisfies HookGroup, s.hook_address, dfabiSigningIdentities.couponServicer, 'recordEntitlementPayment', [
        e.event_id,
        n.entitlement_id,
      ]),
    );
    if (recorded.status !== 'success') {
      return setEntitlement(pool, e, n, 'PAYMENT_PENDING', `Paid on the ledger; the Fixed Coupon Module has not recorded it: ${recorded.status === 'failed' ? recorded.failure : 'submitted'}`);
    }
    await transaction(pool, async (db) => {
      await setEntitlement(db, e, n, 'PAID', null, { ...payment, notified: false });
      await engine.mark(attempt, 'SETTLED', payment, db);
      await auditSystem(db, 'pay-entitlement', 'allowed', `entitlement ${n.entitlement_id}`);
    });
  }

  /** Final, then reconciled, then told: the bank's payment confirmation waits for a clean reconciliation run past its block. */
  async function confirm(e: EventRow, n: EntitlementRow) {
    if (n.status !== 'PAID' || !n.payment || n.payment.notified) return;
    const { rowCount } = await pool.query('SELECT 1 FROM reconciliation_run WHERE checkpoint_block >= $1 AND failure IS NULL AND t = s + i_p + r_p LIMIT 1', [n.payment.blockNumber]);
    if (!rowCount) return;
    const { transactionHash, blockNumber } = n.payment;
    await transaction(pool, async (db) => {
      await setEntitlement(db, e, n, 'PAID', null, { ...n.payment, notified: true });
      await enqueueMessage(db, {
        messageType: 'entitlement.payment',
        recipientOrganizationId: n.organization_id,
        correlationId: n.entitlement_id,
        schemaVersion: 1,
        payload: { eventId: e.event_id, entitlementId: n.entitlement_id, amount: String(n.amount), transactionHash, blockNumber },
      });
    });
  }

  /** Every Entitlement PAID: the Coupon Event closes. */
  async function close(e: EventRow) {
    await setEvent(pool, e, { payment_status: 'CLOSED' });
    await auditSystem(pool, 'close-coupon-event', 'allowed', `coupon-event ${e.id}`);
  }

  async function run(id: string, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    await withConversionLock(pool, `coupon-event/${id}`, async () => {
      for (;;) {
        const e = (await pool.query<EventRow>('SELECT *, coupon_date::text AS coupon_date, total::text AS total FROM coupon_event WHERE id = $1', [id])).rows[0]!;
        try {
          if (e.payment_status !== 'PAYING') {
            if (!(await fund(e, paladin, mockRtgs))) return;
            continue;
          }
          const entitlements = (await pool.query<EntitlementRow>('SELECT *, amount::text AS amount FROM entitlement WHERE coupon_event_id = $1 ORDER BY entitlement_id', [id])).rows;
          for (const n of entitlements) await pay(e, n, paladin);
          for (const n of entitlements) await confirm(e, n);
          const { rows } = await pool.query<{ open: number }>(
            `SELECT count(*)::int AS open FROM entitlement WHERE coupon_event_id = $1 AND (status <> 'PAID' OR NOT (payment->>'notified')::boolean)`,
            [id],
          );
          if (rows[0]!.open === 0) await close(e);
          return;
        } catch (err) {
          await waitEvent(e, `${e.payment_status ?? 'APPROVED'}: ${err instanceof Error ? err.message : String(err)}`);
          log.warn({ errorCategory: 'coupon-payment-step-failed', couponEventId: id }, 'A Coupon Event funding or payment step failed; it is retried');
          return;
        }
      }
    });
  }

  return {
    start() {
      engine.register({
        operationType: paymentOperation,
        async run() {
          if (!paladin || !mockRtgs) return;
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM coupon_event WHERE status = 'REGISTERED' AND payment_status IS DISTINCT FROM 'CLOSED' ORDER BY created_at`,
          );
          for (const { id } of rows) await run(id, paladin, mockRtgs);
        },
      });
    },
  };
}

/**
 * What of Coupon Event `e` waits for a `coupon-event.retry` override, as SQL columns: a failed snapshot no later one
 * replaced, a funding Settlement Attempt that failed (a refused or reverted step, or a read-back that disagreed), and
 * reverted Coupon Payments. Each is held until an override releases it; a blocked beneficiary is not.
 */
const holds = `
  e.status = 'SNAPSHOT_FAILED' AND e.released_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM coupon_event l WHERE l.event_id = e.event_id AND l.status <> 'SNAPSHOT_FAILED') AS snapshot,
  e.payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'AUTHORIZATION_PENDING') AND e.released_at IS NULL
    AND coalesce((SELECT a.status = 'FAILED' FROM settlement_attempt a WHERE a.operation_type = '${fundingOperation}' AND a.business_reference = e.funding->>'conversionReference'
                   ORDER BY a.attempt_number DESC LIMIT 1), false) AS funding,
  EXISTS (SELECT 1 FROM entitlement n WHERE n.coupon_event_id = e.id AND n.status = 'RETRY_PENDING') AS payments`;
/** SQL: whether Coupon Event `e` holds anything a `coupon-event.retry` override releases. */
export const heldColumn = `(SELECT h.snapshot OR h.funding OR h.payments FROM (SELECT ${holds}) h) AS held`;

/**
 * The `coupon-event.retry` override (spec §5.9, control by exception): a BI Operator makes it and a BI Approver checks it
 * (operations.ts). Approved, it releases the Coupon Event's holds: a failed snapshot is retaken, a refused funding step and
 * each reverted Coupon Payment get a new Settlement Attempt from the same funding and authorization. Never a new mint,
 * never a second payment: the RD hook consumes each authorization once. Refused when nothing is held.
 */
export async function couponEventRetry(db: pg.Pool | pg.PoolClient, couponEventId: string, release: boolean) {
  const e = (await db.query<{ snapshot: boolean; funding: boolean; payments: boolean }>(`SELECT ${holds} FROM coupon_event e WHERE e.id = $1`, [couponEventId])).rows[0];
  if (!e) throw new Problem(404, 'not-found', 'No such Coupon Event');
  if (!e.snapshot && !e.funding && !e.payments) throw new Problem(409, 'nothing-to-retry', 'Nothing of this Coupon Event is held');
  if (!release) return;
  if (e.snapshot || e.funding) await db.query('UPDATE coupon_event SET released_at = now(), payment_failure = NULL WHERE id = $1', [couponEventId]);
  await db.query(`UPDATE entitlement SET status = 'AUTHORIZED', failure = NULL WHERE coupon_event_id = $1 AND status = 'RETRY_PENDING'`, [couponEventId]);
}

/** entitlement.payment on a bank: BI's word, with the ledger evidence, that this bank's Entitlement is paid. */
export async function receiveEntitlementPayment(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (e.senderOrganizationId !== biOrganizationId || m.organizationId === biOrganizationId) {
    console.error(JSON.stringify({ alert: 'entitlement-payment-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const p = e.payload as { eventId: string; entitlementId: string; amount: string; transactionHash: string; blockNumber: number };
  await db.query(
    `UPDATE entitlement n SET status = 'PAID', failure = NULL, payment = $5
       FROM coupon_event c
      WHERE n.coupon_event_id = c.id AND c.event_id = $1 AND n.entitlement_id = $2 AND n.amount = $3 AND n.organization_id = $4`,
    [p.eventId, p.entitlementId, p.amount, m.organizationId, { transactionHash: p.transactionHash, blockNumber: p.blockNumber }],
  );
}
