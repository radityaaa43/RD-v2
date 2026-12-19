// RD Redemption (spec §5.4, ADR-0007): final burn first, Giro credit second. REDEMPTION_REQUESTED → LOCKED → DELEGATED →
// BURNED → CREDIT_PENDING → REDEEMED, plus REJECTED (refused before anything was locked) and CANCELLED (the burn-lock
// returned to the bank before the burn was final). It runs as a Settlement Attempt on both sides, through the Recovery
// Engine's `rd.redemption` handler:
//
// - The bank asks with conversion.request after its maker-checker approval. Once BI accepted it with a Conversion
//   Reference, the bank burn-locks its own RD on its own node (the hook checks the conversion pause, policy and the
//   per-redemption and minimum balance limits), delegates the lock to `bi.rd.redemption`, the only delegate the hook
//   accepts, and sends BI the lock with conversion.lock. Until it delegates, the bank's own engine can take the lock back.
// - BI checks the lock on its own node (active, delegated to `bi.rd.redemption`, the hook's record of a burn-lock of the
//   bank's Wallet and amount), spends it, and calls the burn final only when the Noto `LockSpent` event is in a confirmed
//   block: canonical burn evidence, never the mirror callback. Then Mock RTGS credits the Giro Account under the
//   Conversion Reference, retried until it succeeds; a failed credit is never answered by a re-mint.
// - Cancellation is only before the burn is final: BI, as the lock's delegate, runs its cancelCall (the engine's
//   named-delegate case), at the bank's request or by recovery once the attempt passed its deadline.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import type { Envelope } from './business-message.ts';
import { biOrganizationId, settlementWallet, type OrganizationConfig } from './config.ts';
import {
  advance,
  columns,
  defaultConversionTimeLimitMs,
  resultOf,
  statusOf,
  walletOnLedger,
  withConversionLock,
  type ConversionRow,
} from './conversions.ts';
import { transaction } from './db.ts';
import { rdInstance, rdSigningIdentities } from './deployments.ts';
import { isCompromised } from './integrity.ts';
import { ledgerListener } from './ledger-events.ts';
import { enqueueMessage, markSettlementFinalized } from './messaging.ts';
import type { MockRtgsAdapter } from './mock-rtgs.ts';
import type { NotoLockEvent, PaladinAdapter, PreparedLock } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { currentRdPolicy, redemptionRefusal } from './rd-policy.ts';
import { currentPause } from './reconciliation.ts';
import type { Attempt, RecoveryEngine } from './recovery.ts';

export const redemptionStatuses = ['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED', 'CANCELLED'] as const;
export type RedemptionStatus = (typeof redemptionStatuses)[number] | 'REJECTED';
const finalStatuses = ['REDEEMED', 'REJECTED', 'CANCELLED'];
const finalList = finalStatuses.map((s) => `'${s}'`).join(', ');
/** Before the burn is final: what a cancel may still return. */
const cancellable = ['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED'];

const operationType = 'rd.redemption';
/** BI's redemption delegate (spec §2.3): the only delegate of a burn-lock, never an owner of RD. */
const redemptionDelegate = rdSigningIdentities.redemption;

/** The listener of the RD Noto's lock ends: where the canonical burn evidence lands. */
export const lockEventsOf = (noto: string) => `noto-lock:${noto.toLowerCase()}`;

/** The canonical burn of a lock: its `LockSpent` event in a confirmed block, as BI's listener stored it. */
export async function burnEvidence(db: pg.Pool | pg.PoolClient, noto: string, lockId: string) {
  const { rows } = await db.query<{ transaction_hash: string; block_number: string }>(
    `SELECT transaction_hash, block_number FROM ledger_event WHERE listener = $1 AND event->>'lockId' = $2 AND event->>'outcome' = 'spent'`,
    [lockEventsOf(noto), lockId.toLowerCase()],
  );
  return rows[0] && { transactionHash: rows[0].transaction_hash, blockNumber: Number(rows[0].block_number) };
}

/** On a bank, when a Bank Approver approves an `rd.redemption` Instruction: records the request and sends it to BI. */
export async function requestRedemption(db: pg.PoolClient, instruction: { id: string; payload: { amount: string } }, organization: OrganizationConfig) {
  const wallet = organization.wallets.find((w) => w.function === 'rd.settlement')!.id;
  const request = { requestId: instruction.id, conversionType: 'REDEMPTION', wallet, amount: instruction.payload.amount };
  await db.query(
    `INSERT INTO conversion (organization_id, request_id, conversion_type, wallet, amount, status, history)
     VALUES ($1, $2, 'REDEMPTION', $3, $4, 'REDEMPTION_REQUESTED', jsonb_build_array(jsonb_build_object('status', 'REDEMPTION_REQUESTED', 'at', now())))`,
    [organization.id, request.requestId, wallet, request.amount],
  );
  await enqueueMessage(db, { messageType: 'conversion.request', recipientOrganizationId: biOrganizationId, correlationId: request.requestId, schemaVersion: 1, payload: request });
}

/** What a bank may start on its redemption: a cancel while its burn-lock is with BI and not yet burned. */
export const redemptionActions = (c: Pick<ConversionRow, 'status' | 'cancel_requested_at'>, role: OrganizationConfig['role']) =>
  role === 'bank' && c.status === 'DELEGATED' && !c.cancel_requested_at ? ['cancel'] : [];

type Notice = { requestId: string; wallet: string; amount: string; conversionReference: string };

/** The bank's message about its own redemption, sent to BI. */
const toBi = (c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount' | 'reference'>, messageType: 'conversion.lock' | 'conversion.cancel', extra: object) => ({
  messageType,
  recipientOrganizationId: biOrganizationId,
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: 'REDEMPTION', wallet: c.wallet, amount: c.amount, conversionReference: c.reference, ...extra },
});

const fromBi = (e: Envelope, alert: string) => {
  if (e.senderOrganizationId === biOrganizationId) return true;
  console.error(JSON.stringify({ alert, senderOrganizationId: e.senderOrganizationId }));
  return false;
};

/** conversion.status of a redemption on a bank: ACCEPTED carries the Conversion Reference; BURNED; OVERDUE marks the escalation. */
export async function receiveRedemptionStatus(db: pg.PoolClient, e: Envelope) {
  if (!fromBi(e, 'conversion-status-not-from-bi')) return;
  const n = e.payload as Notice & { status: 'ACCEPTED' | 'BURNED' | 'OVERDUE' };
  const match = `conversion_type = 'REDEMPTION' AND request_id = $1 AND wallet = $2 AND amount = $3 AND status NOT IN (${finalList})`;
  const args = [n.requestId, n.wallet, n.amount, n.conversionReference];
  if (n.status === 'ACCEPTED') {
    await db.query(`UPDATE conversion SET reference = $4, updated_at = now() WHERE ${match} AND status = 'REDEMPTION_REQUESTED' AND reference IS NULL`, args);
  } else if (n.status === 'BURNED') {
    await db.query(
      `UPDATE conversion SET status = 'BURNED', history = history || jsonb_build_array(jsonb_build_object('status', 'BURNED', 'at', now())), updated_at = now()
        WHERE ${match} AND reference = $4 AND status <> 'BURNED'`,
      args,
    );
  } else {
    await db.query(`UPDATE conversion SET overdue_at = coalesce(overdue_at, now()), updated_at = now() WHERE ${match} AND reference = $4`, args);
  }
}

/** conversion.result of a redemption on a bank: BI's outcome, which also ends the bank's own Settlement Attempt. */
export async function receiveRedemptionResult(db: pg.PoolClient, e: Envelope) {
  if (!fromBi(e, 'conversion-result-not-from-bi')) return;
  const r = e.payload as Notice & { status: 'REDEEMED' | 'REJECTED' | 'CANCELLED'; reason?: string; ledger?: object };
  const { rowCount } = await db.query(
    `UPDATE conversion
        SET status = $4, history = history || jsonb_build_array(jsonb_build_object('status', $4::text, 'at', now())),
            reference = coalesce(reference, $5), finality = $6, failure = $7, updated_at = now()
      WHERE conversion_type = 'REDEMPTION' AND request_id = $1 AND wallet = $2 AND amount = $3 AND status NOT IN (${finalList})`,
    [r.requestId, r.wallet, r.amount, r.status, r.conversionReference ?? null, r.ledger ?? null, r.reason ?? null],
  );
  if (!rowCount || !r.conversionReference) return;
  const attempt = { REDEEMED: 'SETTLED', REJECTED: 'FAILED', CANCELLED: 'CANCELLED' }[r.status];
  await db.query(
    `UPDATE settlement_attempt SET status = $2, finality = coalesce($3, finality), updated_at = now()
      WHERE operation_type = '${operationType}' AND business_reference = $1 AND status IN ('PENDING', 'UNKNOWN')`,
    [r.conversionReference, attempt, r.ledger ?? null],
  );
}

/** conversion.lock on BI: the bank's burn-lock for its accepted redemption. BI checks it on its own node before burning. */
export async function receiveConversionLock(db: pg.PoolClient, e: Envelope) {
  const n = e.payload as Notice & { lockId: string; spendCall: string; cancelCall: string };
  const { rowCount } = await db.query(
    `UPDATE conversion
        SET status = 'LOCKED', history = history || jsonb_build_array(jsonb_build_object('status', 'LOCKED', 'at', now())), burn_lock = $6, failure = NULL, updated_at = now()
      WHERE organization_id = $1 AND conversion_type = 'REDEMPTION' AND request_id = $2 AND wallet = $3 AND amount = $4 AND reference = $5
        AND salt IS NOT NULL AND status = 'REDEMPTION_REQUESTED'`,
    [e.senderOrganizationId, n.requestId, n.wallet, n.amount, n.conversionReference, { lockId: n.lockId.toLowerCase(), spendCall: n.spendCall, cancelCall: n.cancelCall }],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'conversion-lock-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** conversion.cancel on BI: recorded only before the burn is final; the saga acts on it. A reason says nothing was locked. */
export async function receiveConversionCancel(db: pg.PoolClient, e: Envelope) {
  const n = e.payload as Notice & { reason?: string };
  await db.query(
    `UPDATE conversion SET cancel_requested_at = coalesce(cancel_requested_at, now()), failure = coalesce($6, failure), updated_at = now()
      WHERE organization_id = $1 AND conversion_type = 'REDEMPTION' AND request_id = $2 AND wallet = $3 AND amount = $4 AND reference = $5
        AND salt IS NOT NULL AND status IN (${cancellable.map((s) => `'${s}'`).join(', ')})`,
    [e.senderOrganizationId, n.requestId, n.wallet, n.amount, n.conversionReference, n.reason ?? null],
  );
}

export interface RedemptionsOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  organization: OrganizationConfig;
  paladin?: PaladinAdapter;
  /** BI only. */
  mockRtgs?: MockRtgsAdapter;
  pollMs: number;
  /** The conversion settlement time limit: BI's burn waits that long, then recovery returns the lock. */
  timeLimitMs?: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

/** The `rd.redemption` handler of this Organization's Recovery Engine: BI's side or a bank's, by its role. */
export function redemptions({ pool, engine, organization, paladin, mockRtgs, pollMs, timeLimitMs = defaultConversionTimeLimitMs, now = () => new Date(), log }: RedemptionsOptions) {
  const bi = organization.role === 'bi';
  const signer = organization.wallets.find((w) => w.function === 'rd.settlement')?.signingIdentity;

  const listener =
    bi && paladin
      ? ledgerListener<NotoLockEvent>({
          pool,
          pollMs,
          log,
          source: async () => {
            const rd = await rdInstance(pool, { orCompromised: true });
            return rd ? { listener: lockEventsOf(rd.noto), startBlock: rd.notoBlock, read: (from) => paladin.notoLockEvents(rd.noto, from) } : null;
          },
        })
      : undefined;

  /** BI's attempt: an execution deadline at the time limit, so recovery may cancel what was not burned by then. */
  const openAttempt = (c: ConversionRow, db: pg.Pool | pg.PoolClient = pool) =>
    engine.open(
      bi
        ? {
            operationType,
            businessReference: c.reference!,
            parties: [c.organization_id, biOrganizationId],
            signingIdentities: [redemptionDelegate],
            idempotencyKeys: { spend: `redemption/${c.id}/spend`, rtgsCredit: c.reference! },
            deadline: new Date(c.created_at.getTime() + timeLimitMs),
            dTradeMs: timeLimitMs,
          }
        : {
            operationType,
            businessReference: c.reference!,
            parties: [c.organization_id, biOrganizationId],
            signingIdentities: [signer!],
            idempotencyKeys: { burnLock: `redemption/${c.id}/burn-lock`, delegate: `redemption/${c.id}/delegate` },
            deadline: new Date(c.created_at.getTime() + timeLimitMs),
          },
      db,
    );

  async function wait(c: ConversionRow, why: string) {
    await pool.query('UPDATE conversion SET failure = $2, updated_at = now() WHERE id = $1', [c.id, `${c.status}: ${why}`.slice(0, 500)]);
    return false;
  }

  /** BI ends the redemption without a burn: REJECTED if nothing was ever locked, CANCELLED once the lock returned. */
  async function end(c: ConversionRow, status: 'REJECTED' | 'CANCELLED', reason: string, attempt?: Attempt) {
    await transaction(pool, async (db) => {
      // Recovery's `ended` and the saga may both get here: only the first ends it.
      const { rowCount } = await db.query(`SELECT 1 FROM conversion WHERE id = $1 AND status NOT IN (${finalList}) FOR UPDATE`, [c.id]);
      if (!rowCount) return;
      await advance(db, c.id, status);
      await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason.slice(0, 200)]);
      if (attempt && (attempt.status === 'PENDING' || attempt.status === 'UNKNOWN')) await engine.mark(attempt, status === 'REJECTED' ? 'FAILED' : 'CANCELLED', null, db);
      await enqueueMessage(db, { ...resultOf(c, { status, conversionReference: c.reference, reason: reason.slice(0, 200) }), recipientOrganizationId: c.organization_id });
    });
    return false;
  }

  /** BI's pre-check (spec §5.4 step 1): what policy refuses before the bank locks anything; the hook checks again. */
  async function precheck(c: ConversionRow) {
    if (c.wallet !== settlementWallet(c.organization_id)) return 'The wallet is not the RD Settlement Wallet of the requesting bank';
    if (!(await rdInstance(pool))) return 'RD has no active Asset Instance';
    if ((await currentPause(pool))?.paused) return 'RD conversions are paused';
    return redemptionRefusal(await currentRdPolicy(pool), c);
  }

  async function biStep(c: ConversionRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    // New redemptions need an ACTIVE instance (precheck); a COMPROMISED one keeps cancel and the credit of a final burn (§5.11).
    const rd = await rdInstance(pool, { orCompromised: true });
    if (!rd) throw new Error('RD has no active Asset Instance');
    const found = await engine.find(operationType, c.reference!);

    if (c.status === 'REDEMPTION_REQUESTED') {
      if (c.cancel_requested_at) {
        // Nothing was delegated to BI: the bank's burn-lock was refused, or the bank took it back itself.
        return c.failure ? end(c, 'REJECTED', c.failure, found) : end(c, 'CANCELLED', 'Cancelled before anything was locked', found);
      }
      if (found) return false; // accepted: waits for the bank's burn-lock
      const problem = await precheck(c);
      if (problem) return end(c, 'REJECTED', problem);
      await transaction(pool, async (db) => {
        await openAttempt(c, db);
        await enqueueMessage(db, statusOf(c, 'ACCEPTED'));
      });
      return false;
    }

    const attempt = await openAttempt(c);
    const lock = c.burn_lock!;

    if (c.status === 'LOCKED') {
      const on = await paladin.notoLock(rd.noto, lock.lockId);
      const delegate = (await paladin.resolveSigningIdentity(redemptionDelegate)).toLowerCase();
      if (!on.active || on.spender !== delegate) return wait(c, 'the burn-lock is not delegated to bi.rd.redemption on the ledger yet');
      // Tracked once it is ours to cancel: whatever else is wrong with it, recovery returns it to its owner.
      await engine.track(attempt, { lock: { noto: rd.noto, lockId: lock.lockId, owner: walletOnLedger(c), amount: c.amount, cancelCall: lock.cancelCall, delegate: redemptionDelegate } });
      const recorded = await paladin.hookLock(rd.group, rd.hook, lock.lockId);
      const owner = (await paladin.resolveSigningIdentity(walletOnLedger(c))).toLowerCase();
      if (!recorded?.burn || recorded.owner !== owner || recorded.amount !== c.amount) {
        return wait(c, "the delegated lock is not a burn-lock of this redemption's Wallet and amount; recovery returns it after the deadline");
      }
      await advance(pool, c.id, 'DELEGATED');
      return true;
    }

    if (c.status === 'DELEGATED') {
      const burned = await burnEvidence(pool, rd.noto, lock.lockId);
      if (burned) {
        await transaction(pool, async (db) => {
          await advance(db, c.id, 'BURNED', { finality: burned });
          await engine.mark(attempt, 'SETTLED', burned, db);
          await enqueueMessage(db, statusOf(c, 'BURNED'));
        });
        return true;
      }
      if (c.cancel_requested_at) {
        // Only before the burn: a burn sent or in flight is waited for, and its outcome decides.
        const spend = await paladin.transaction(attempt.idempotencyKeys.spend!);
        if (spend && spend.status !== 'failed') return wait(c, 'a cancel was requested, but the burn is already sent; its outcome decides');
        if ((await engine.recover(attempt.id)) !== 'cancelled') return wait(c, 'the cancel is not confirmed on the ledger yet');
        return end(c, 'CANCELLED', "Cancelled at the bank's request before the burn: BI returned the RD through the lock's cancelCall");
      }
      if (!engine.executable(attempt)) return wait(c, 'past the conversion settlement time limit without a burn; recovery returns the lock to the bank');
      // A COMPROMISED instance's pending atoms are not presumed safe to execute (§8.7): a burn not yet sent is held, and
      // the bank's cancel stays open (§5.11).
      const spend = await engine.submit(attempt, 'spend', (key) => paladin.spendLock(key, redemptionDelegate, rd.noto, lock.spendCall), {
        holdWhile: async () => ((await isCompromised(pool, rd.noto)) ? 'the COMPROMISED RD Asset Instance; the bank may cancel' : undefined),
      });
      if (spend.status === 'pending' && spend.held) return wait(c, `the burn is ${spend.reason}`);
      if (spend.status === 'pending') return wait(c, `the burn's outcome is unknown: ${spend.reason ?? 'submitted, not confirmed'}`);
      if (spend.status === 'failed') return wait(c, `the burn reverted: ${spend.failure}`);
      return (await burnEvidence(pool, rd.noto, lock.lockId)) ? true : wait(c, 'the burn is submitted; waiting for it in a confirmed block');
    }

    if (c.status === 'BURNED') {
      await advance(pool, c.id, 'CREDIT_PENDING');
      return true;
    }

    // CREDIT_PENDING: status first, so a credit whose reply was lost is found and never booked twice (spec §7.3).
    const request = { reference: attempt.idempotencyKeys.rtgsCredit!, type: 'credit' as const, account: `giro.${c.organization_id}`, amount: c.amount };
    const confirmation = (await mockRtgs.find('credit', request.reference)) ?? (await mockRtgs.move(request));
    if (confirmation.account !== request.account || confirmation.amount !== request.amount || !(await mockRtgs.verify(confirmation))) {
      throw new Error('the Mock RTGS credit does not verify');
    }
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'REDEEMED', { credit_confirmation: confirmation });
      await enqueueMessage(db, { ...resultOf(c, { status: 'REDEEMED', conversionReference: c.reference, ledger: c.finality }), recipientOrganizationId: c.organization_id });
      await markSettlementFinalized(db, c.organization_id, c.request_message_id!);
    });
    return false;
  }

  async function bankStep(c: ConversionRow, paladin: PaladinAdapter): Promise<boolean> {
    if (c.status !== 'REDEMPTION_REQUESTED' && c.status !== 'LOCKED') return false; // with BI now
    if (!c.reference) return false; // waits for BI's Conversion Reference
    const { rows } = await pool.query<{ noto_address: string }>(
      `SELECT noto_address FROM registry_instance WHERE series_code = 'RD' AND status = 'ACTIVE'`,
    );
    const noto = rows[0]?.noto_address;
    if (!noto) throw new Error('RD is not on the ledger yet');
    const attempt = await openAttempt(c);
    // This bank's own integrity check, or BI's notice, stops a new burn-lock or delegation (§5.11); a lock already made
    // goes back to the bank through recovery after the deadline.
    const compromised = async () => ((await isCompromised(pool, noto)) ? 'the COMPROMISED RD Asset Instance' : undefined);

    if (c.status === 'REDEMPTION_REQUESTED') {
      let burn: Omit<PreparedLock, 'spendOutputs'> | undefined;
      const sent = await engine.submit(attempt, 'burnLock', async (key) => (burn = await paladin.createBurnLock(key, noto, signer!, c.amount)).receipt, {
        holdWhile: compromised,
      });
      if (sent.status === 'pending' && sent.held) return wait(c, `the burn-lock is ${sent.reason}`);
      if (sent.status === 'pending') return wait(c, `the burn-lock's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      if (sent.status === 'failed') {
        // The hook refused it: nothing is locked. BI hears why and records the rejection too.
        const reason = `The RD hook refused the burn-lock: ${sent.failure}`.slice(0, 200);
        await transaction(pool, async (db) => {
          await advance(db, c.id, 'REJECTED');
          await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason]);
          await engine.mark(attempt, 'FAILED', null, db);
          await enqueueMessage(db, toBi(c, 'conversion.cancel', { reason }));
        });
        return false;
      }
      burn ??= await paladin.createBurnLock(attempt.idempotencyKeys.burnLock!, noto, signer!, c.amount); // the same key: the node answers with the first
      await engine.track(attempt, {
        lock: { noto, lockId: burn.lockId, owner: signer!, amount: c.amount, cancelCall: burn.cancelCall, delegate: `${redemptionDelegate}@${biOrganizationId}` },
      });
      await advance(pool, c.id, 'LOCKED', { burn_lock: { lockId: burn.lockId, spendCall: burn.spendCall, cancelCall: burn.cancelCall } });
      return true;
    }

    const lock = c.burn_lock!;
    const delegate = await paladin.resolveSigningIdentity(`${redemptionDelegate}@${biOrganizationId}`);
    const sent = await engine.submit(attempt, 'delegate', (key) => paladin.delegateLock(key, noto, signer!, lock.lockId, delegate), { holdWhile: compromised });
    if (sent.status === 'pending' && sent.held) return wait(c, `the delegation is ${sent.reason}`);
    if (sent.status === 'pending') return wait(c, `the delegation's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
    if (sent.status === 'failed') return wait(c, `the delegation reverted: ${sent.failure}; recovery returns the lock after the deadline`);
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'DELEGATED');
      await enqueueMessage(db, toBi(c, 'conversion.lock', lock));
    });
    return false;
  }

  /** Past the time limit: escalates once, with an alert and, from BI, a notice to the bank. Never proof of failure. */
  async function escalate(c: ConversionRow) {
    if (c.overdue_at || !c.reference) return;
    const attempt = await engine.find(operationType, c.reference);
    if (!attempt || now().getTime() < c.created_at.getTime() + timeLimitMs) return;
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query('UPDATE conversion SET overdue_at = $2, updated_at = now() WHERE id = $1 AND overdue_at IS NULL', [c.id, now()]);
      if (!rowCount) return;
      await engine.escalate(attempt, 'past the conversion settlement time limit', db);
      if (bi) await enqueueMessage(db, statusOf(c, 'OVERDUE'));
    });
  }

  async function run(id: string, paladin: PaladinAdapter) {
    await withConversionLock(pool, id, async () => {
      for (;;) {
        const c = (await pool.query<ConversionRow>(`SELECT ${columns} FROM conversion WHERE id = $1`, [id])).rows[0]!;
        if (finalStatuses.includes(c.status)) return;
        try {
          await escalate(c);
          if (!(await (bi ? biStep(c, paladin, mockRtgs!) : bankStep(c, paladin)))) return;
        } catch (err) {
          await pool.query('UPDATE conversion SET failure = $2, updated_at = now() WHERE id = $1', [id, `${c.status}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500)]);
          log.warn({ errorCategory: 'redemption-step-failed' }, 'RD Redemption step failed; it is retried');
          return;
        }
      }
    });
  }

  return {
    start() {
      listener?.start();
      engine.register({
        operationType,
        async run() {
          if (!paladin || (bi && !mockRtgs)) return;
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM conversion WHERE conversion_type = 'REDEMPTION' AND status NOT IN (${finalList}) AND (salt IS NOT NULL) = $1 ORDER BY created_at`,
            [bi],
          );
          for (const { id } of rows) await run(id, paladin);
        },
        /** Recovery ended the attempt without a burn: the lock went back to the bank. */
        async ended(attempt) {
          if (attempt.status !== 'CANCELLED') return;
          const { rows } = await pool.query<ConversionRow>(
            `SELECT ${columns} FROM conversion WHERE conversion_type = 'REDEMPTION' AND reference = $1 AND status IN (${cancellable.map((s) => `'${s}'`).join(', ')})`,
            [attempt.businessReference],
          );
          const c = rows[0];
          if (!c) return;
          if (bi) {
            await end(c, 'CANCELLED', 'No burn within the conversion settlement time limit: BI returned the RD through the lock\'s cancelCall', attempt);
            return;
          }
          // The bank took back its own lock before delegating it: BI hears that nothing is left to burn.
          await transaction(pool, async (db) => {
            await advance(db, c.id, 'CANCELLED');
            await enqueueMessage(db, toBi(c, 'conversion.cancel', {}));
          });
        },
      });
    },
    async stop() {
      await listener?.stop();
    },
  };
}

/** A bank's cancel of its own redemption (US-27): only while its burn-lock is with BI and not burned; BI decides. */
export async function redemptionRoutes(app: FastifyInstance, { pool, organization }: { pool: pg.Pool; organization: OrganizationConfig }) {
  if (organization.role !== 'bank') return;
  app.post<{ Params: { id: string } }>(
    '/v1/conversions/:id/cancel',
    {
      config: { access: ['bank.operator'] },
      schema: {
        summary: 'Ask BI to cancel an RD Redemption before its burn is final; BI returns the RD through the lock',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
        response: { 202: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, ...errors },
      },
    },
    async (request, reply) => {
      const target = `conversion:${request.params.id}`;
      await transaction(pool, async (db) => {
        const { rows } = await db.query<ConversionRow>(
          `SELECT ${columns} FROM conversion WHERE id = $1 AND conversion_type = 'REDEMPTION' AND organization_id = $2 FOR UPDATE`,
          [request.params.id, organization.id],
        );
        const c = rows[0];
        if (!c) await refuse(db, request, 'cancel-redemption', target, new Problem(404, 'conversion-not-found', 'Conversion not found'));
        if (redemptionActions(c!, 'bank').length === 0) {
          await refuse(db, request, 'cancel-redemption', target, new Problem(409, 'conversion-not-cancellable', 'Only a redemption whose burn-lock is with BI and not yet burned can be cancelled'));
        }
        await db.query('UPDATE conversion SET cancel_requested_at = now(), updated_at = now() WHERE id = $1', [c!.id]);
        await enqueueMessage(db, toBi(c!, 'conversion.cancel', {}));
        await audit(db, request, 'cancel-redemption', 'allowed', target);
      });
      return reply.code(202).send({ id: request.params.id });
    },
  );
}
