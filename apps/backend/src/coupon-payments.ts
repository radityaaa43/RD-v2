// Coupon funding and Coupon Payments on BI (spec §5.9 steps 6, 7 and 9, §4.3, ADR-0010, FR-10), as a Recovery Engine
// handler. An APPROVED Coupon Event (coupon-events.ts) runs FUNDING_PENDING → FUNDED → MINT_PENDING →
// AUTHORIZATION_PENDING → PAYING → CLOSED, one recorded step at a time, so a restart resumes it:
//
// - Funding, once per Coupon Event: Mock RTGS debits the simulated Government account and credits BI's RD technical account
//   under one funding Conversion Reference; `bi.rd.conversion.registrar` registers it in the RD hook bound to the event,
//   and `bi.rd.minter` mints exactly the approved total to the Treasury Wallet, where the hook reserves it for the event.
// - Authorization: `bi.policy.admin`, behind the BI Approver's approval of the Entitlements, registers the Payment
//   Authorizations; the hook refuses a list that does not produce the EntitlementBatch commitment registered in the
//   Series' Fixed Coupon Module, and BI reads back what the hook holds before paying anything.
// - Payment, per Entitlement: a COUPON transfer Treasury Wallet → the bank's RD Settlement Wallet that consumes its
//   single-use authorization in the same transition (AUTHORIZED → PAYMENT_PENDING → PAID). Once final, BI records it in
//   the Fixed Coupon Module and tells the bank. A freeze or lost eligibility holds it (PAYMENT_BLOCKED) while the others
//   are paid; a reverted transfer waits for a BI Operator's retry (RETRY_PENDING), under a new Settlement Attempt and
//   from the same reserve, never a new mint. DISPUTED is held too. None of them removes the obligation.
// - The Coupon Event closes only when every Entitlement is PAID; only then does the Record Date freeze window move on to
//   the next coupon (spec §2.6: it ends on the payment date).
//
// ponytail: no escalation past a deadline and no compensation of a funding whose mint cannot land (void-before-compensate,
// as RD Issuance); add them with the Recovery console (#106).
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import { couponDates } from './bdt.ts';
import type { Envelope } from './business-message.ts';
import { heldVersions } from './calendar.ts';
import { conversionReferenceCommitment, couponPaymentKey } from './commitments.ts';
import { biOrganizationId } from './config.ts';
import { confirmationBytes32, transaction, withConversionLock } from './conversions.ts';
import { couponFreezeWindow, dfabiSigningIdentities, rdInstance, rdSigningIdentities } from './deployments.ts';
import { notoTransfersListener } from './ledger-events.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import { MockRtgsRefusal, type Confirmation, type MockRtgsAdapter } from './mock-rtgs.ts';
import type { HookGroup, PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import { couponPaymentRefusal, currentRdPolicy } from './rd-policy.ts';
import type { RecoveryEngine } from './recovery.ts';

export const couponPaymentStatuses = ['FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'AUTHORIZATION_PENDING', 'PAYING', 'CLOSED'] as const;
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
}

interface EntitlementRow {
  entitlement_id: string;
  organization_id: string;
  beneficiary: string;
  amount: string;
  status: string;
  failure: string | null;
}

/** The Series' Pente group, DFABI hook and Product terms, whatever its lifecycle status: a final coupon is paid at Maturity. */
const seriesOf = async (pool: pg.Pool, instanceId: string) =>
  (
    await pool.query<{ group_id: string; group_address: string; hook_address: string; configuration: ProductConfiguration; terms: { firstCouponDate: string; maturityDate: string } }>(
      `SELECT g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, p.configuration, st.terms
         FROM asset_instance a
         JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
         JOIN series_terms st ON st.series_id = a.series_id AND st.version = a.terms_version
         JOIN series s ON s.id = a.series_id JOIN product p ON p.id = s.product_id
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
  registry?: string;
  /** The conversion settlement time limit: the funding attempt's escalation limit. */
  timeLimitMs: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

export function couponPayments({ pool, engine, paladin, mockRtgs, chainId, registry, timeLimitMs, now = () => new Date(), log }: CouponPaymentOptions) {
  const fundingSpec = (e: EventRow) => ({
    operationType: fundingOperation,
    businessReference: e.funding!.conversionReference,
    parties: [biOrganizationId],
    signingIdentities: [ids.conversionRegistrar, ids.minter, ids.policyAdmin],
    deadline: new Date(now().getTime() + timeLimitMs),
  });
  const paymentSpec = (n: EntitlementRow) => ({
    operationType: paymentOperation,
    businessReference: n.entitlement_id,
    parties: [biOrganizationId, n.organization_id],
    signingIdentities: [treasury, dfabiSigningIdentities.policyAdmin],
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

  /** One funding or authorization step of the Coupon Event; returns false when it must wait. */
  async function fund(e: EventRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    if (!e.payment_status) {
      const conversionReference = `CR-${randomUUID()}`;
      const salt = `0x${randomBytes(32).toString('hex')}`;
      const commitment = conversionReferenceCommitment(chainId, { reference: conversionReference, conversionType: 'COUPON_FUNDING', wallet: treasury, amount: e.total, salt });
      await setEvent(pool, e, { payment_status: 'FUNDING_PENDING', funding: { conversionReference, salt, commitment, rtgsConfirmation: null, mint: null } });
      return true;
    }
    const f = e.funding!;
    const attempt = await engine.open(fundingSpec(e));

    if (e.payment_status === 'FUNDING_PENDING') {
      // Status first: a debit whose reply was lost is found, never booked twice (spec §7.3).
      const request = { reference: f.conversionReference, type: 'debit' as const, account: governmentAccount, amount: e.total };
      let confirmation = await mockRtgs.find('debit', request.reference);
      try {
        confirmation ??= await mockRtgs.move(request);
      } catch (err) {
        if (err instanceof MockRtgsRefusal) return waitEvent(e, `Mock RTGS refused the Government account's debit: ${err.problemType}`);
        throw err;
      }
      if (confirmation.account !== request.account || confirmation.amount !== request.amount || !(await mockRtgs.verify(confirmation))) {
        throw new Error('the Mock RTGS confirmation does not verify');
      }
      await setEvent(pool, e, { payment_status: 'FUNDED', funding: { ...f, rtgsConfirmation: confirmation } });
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
      if (registered.status === 'failed') return waitEvent(e, `the RD hook refused the funding reference: ${registered.failure}`);
      await setEvent(pool, e, { payment_status: 'MINT_PENDING' });
      return true;
    }

    if (e.payment_status === 'MINT_PENDING') {
      if (attempt.status === 'FAILED') return false; // a reverted mint waits for a BI Operator's retry
      const mint = await engine.submit(attempt, 'mint', (key) => paladin.mintNoto(key, rd.noto, ids.minter, treasury, e.total, f.commitment), { newOperation: true });
      if (mint.status === 'pending') return waitEvent(e, `the funding mint is not confirmed: ${mint.reason ?? 'submitted'}`);
      if (mint.status === 'failed') {
        await engine.mark(attempt, 'FAILED');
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
    const authorized = await engine.submit(attempt, 'authorize', (key) =>
      paladin.sendToHook(key, rd.group, rd.hook, ids.policyAdmin, 'authorizeCouponPayments', [e.event_id, e.salt, e.commitment, entitlements]),
    );
    if (authorized.status === 'pending') return waitEvent(e, `the Payment Authorizations are not confirmed: ${authorized.reason ?? 'submitted'}`);
    if (authorized.status === 'failed') return waitEvent(e, `the RD hook refused the Payment Authorizations: ${authorized.failure}`);
    // AC-10.4: what the RD group holds must be the commitment registered in the Series' group; the groups cannot read each other.
    const held = await paladin.couponFunding(rd.group, rd.hook, e.event_id);
    if (held.commitment.toLowerCase() !== e.commitment.toLowerCase() || held.amount !== e.total) {
      log.error({ alert: 'coupon-authorization-mismatch', couponEventId: e.id }, 'The RD hook holds another commitment or total than the Coupon Event');
      return waitEvent(e, 'The RD hook holds another commitment or total than the Coupon Event; nothing is paid');
    }
    const { transactionHash, blockNumber } = authorized.receipt;
    await transaction(pool, async (db) => {
      await setEvent(db, e, { payment_status: 'PAYING', payment_authorization: { transactionHash, blockNumber, commitment: held.commitment } });
      await db.query(`UPDATE entitlement SET status = 'AUTHORIZED' WHERE coupon_event_id = $1 AND status = 'APPROVED'`, [e.id]);
      await engine.mark(attempt, 'SETTLED', { commitment: held.commitment, funded: held.amount }, db);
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
      await engine.open(paymentSpec(n));
      await setEntitlement(pool, e, n, 'PAYMENT_PENDING', null);
      n = { ...n, status: 'PAYMENT_PENDING' };
    }
    if (n.status !== 'PAYMENT_PENDING') return; // PAID, DISPUTED and RETRY_PENDING wait here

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
      });
      return;
    }
    const block = await finalBlock(rd.noto, sent.receipt.transactionHash);
    if (!block) return;
    const payment = { transactionHash: sent.receipt.transactionHash, blockNumber: Number(block) };
    // The Fixed Coupon Module records it on BI's word (spec §5.9); the Series' group cannot see the RD transfer.
    const s = await seriesOf(pool, e.instance_id);
    const recorded = await engine.submit(attempt, 'record', (key) =>
      paladin.sendToHook(key, { id: s.group_id, address: s.group_address } satisfies HookGroup, s.hook_address, dfabiSigningIdentities.policyAdmin, 'recordEntitlementPayment', [
        e.event_id,
        n.entitlement_id,
      ]),
    );
    if (recorded.status !== 'success') {
      return setEntitlement(pool, e, n, 'PAYMENT_PENDING', `Paid on the ledger; the Fixed Coupon Module has not recorded it: ${recorded.status === 'failed' ? recorded.failure : 'submitted'}`);
    }
    await transaction(pool, async (db) => {
      await setEntitlement(db, e, n, 'PAID', null, payment);
      await engine.mark(attempt, 'SETTLED', payment, db);
      await enqueueMessage(db, {
        messageType: 'entitlement.payment',
        recipientOrganizationId: n.organization_id,
        correlationId: n.entitlement_id,
        schemaVersion: 1,
        payload: { eventId: e.event_id, entitlementId: n.entitlement_id, amount: String(n.amount), ...payment },
      });
    });
  }

  /** Every Entitlement PAID: the Coupon Event closes, and its Record Date freeze window moves on to the next coupon. */
  async function close(e: EventRow, paladin: PaladinAdapter) {
    const s = await seriesOf(pool, e.instance_id);
    if (s.configuration.recordDateFreezeWindow && registry) {
      const next = couponDates(s.terms.firstCouponDate, s.terms.maturityDate).find((d) => d > e.coupon_date);
      const window = next ? couponFreezeWindow(s.configuration, next, await heldVersions(pool)) : { freezeWindowStart: 0, freezeWindowEnd: 0 };
      const { metadata } = await paladin.registryEntry(registry, e.instance_id);
      if (metadata.freezeWindowStart !== window.freezeWindowStart || metadata.freezeWindowEnd !== window.freezeWindowEnd) {
        await paladin.updateRegistryMetadata(`coupon-event/${e.id}/freeze-window`, registry, dfabiSigningIdentities.registrar, e.instance_id, { ...metadata, ...window });
      }
    }
    await setEvent(pool, e, { payment_status: 'CLOSED' });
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
          const { rows } = await pool.query<{ open: number }>(`SELECT count(*)::int AS open FROM entitlement WHERE coupon_event_id = $1 AND status <> 'PAID'`, [id]);
          if (rows[0]!.open === 0) await close(e, paladin);
          return;
        } catch (err) {
          await waitEvent(e, `${e.payment_status ?? 'APPROVED'}: ${err instanceof Error ? err.message : String(err)}`);
          log.warn({ errorCategory: 'coupon-payment-step-failed', couponEventId: id }, 'A Coupon Event funding or payment step failed; it is retried');
          return;
        }
      }
    });
  }

  /** A BI Operator's retry: a new Settlement Attempt for a reverted funding mint and for each reverted payment, no new mint. */
  async function retry(id: string) {
    const e = (await pool.query<EventRow>('SELECT * FROM coupon_event WHERE id = $1', [id])).rows[0];
    if (!e) throw new Problem(404, 'not-found', 'No such Coupon Event');
    let retried = 0;
    if (e.payment_status === 'MINT_PENDING' && (await engine.find(fundingOperation, e.funding!.conversionReference))?.status === 'FAILED') {
      await engine.next(fundingSpec(e));
      retried++;
    }
    const { rows } = await pool.query<EntitlementRow>(`SELECT * FROM entitlement WHERE coupon_event_id = $1 AND status = 'RETRY_PENDING'`, [id]);
    for (const n of rows) {
      await engine.next(paymentSpec(n));
      await setEntitlement(pool, e, n, 'AUTHORIZED', null);
      retried++;
    }
    return retried;
  }

  return {
    retry,
    start() {
      engine.register({
        operationType: paymentOperation,
        async run() {
          if (!paladin || !mockRtgs) return;
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM coupon_event WHERE status = 'APPROVED' AND salt IS NOT NULL AND payment_status IS DISTINCT FROM 'CLOSED' ORDER BY created_at`,
          );
          for (const { id } of rows) await run(id, paladin, mockRtgs);
        },
      });
    },
  };
}

/** BI's retry route: a BI Operator restarts what reverted, from the same funding and reserve. */
export async function couponPaymentRoutes(app: FastifyInstance, { pool, payments }: { pool: pg.Pool; payments?: ReturnType<typeof couponPayments> }) {
  app.post<{ Params: { id: string } }>(
    '/v1/coupon-events/:id/retry',
    {
      config: { access: ['bi.operator'] },
      schema: {
        summary: "Retry a Coupon Event's reverted funding mint and reverted Coupon Payments (BI Operator): new Settlement Attempts from the same funding, never a new mint",
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
        response: { 200: { type: 'object', properties: { retried: { type: 'integer' } } }, ...errors },
      },
    },
    async (request) => {
      const action = 'retry-coupon-payment';
      const target = `coupon-event ${request.params.id}`;
      if (!payments) throw new Problem(409, 'not-bi', 'Only BI pays coupons');
      const retried = await payments.retry(request.params.id);
      if (!retried) await refuse(pool, request, action, target, new Problem(409, 'nothing-to-retry', 'Nothing of this Coupon Event waits for a retry'));
      await audit(pool, request, action, 'allowed', target);
      return { retried };
    },
  );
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
