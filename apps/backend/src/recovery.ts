// The Recovery Engine (spec §9.1 to §9.4, §9.9, ADR-0013): one per Organization. Every multi-step flow runs as Settlement
// Attempts (spec §2.9). An operation-specific handler drives an attempt's forward steps; the engine owns what every flow
// shares: opening an attempt with its keys and policy values locked, submitting under a fixed key (a timeout is UNKNOWN, and
// the node is asked before anything is sent again), escalation, and recovery of locks and atoms by canonical state.
// It never trusts its own records or a receipt: each recovery pass reads Noto and the atom on Besu and acts on what it finds.
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { Atom, LedgerReceipt, PaladinAdapter } from './paladin.ts';
import { pollLoop } from './poll.ts';
import { tryLocked } from './db.ts';

export const attemptStatuses = ['PENDING', 'UNKNOWN', 'SETTLED', 'FAILED', 'CANCELLED'] as const;
export type AttemptStatus = (typeof attemptStatuses)[number];
const endStatuses: readonly AttemptStatus[] = ['SETTLED', 'FAILED', 'CANCELLED'];

/**
 * Reverts that mean "not yet", never a failure, by name or selector: the ledger barrier (`LeaseGuard.UnprocessedUnlock`,
 * spec §9.6), which only a mirror-dependent operation meets; a lapsed lease (`LeaseGuard.LeaseLapsed`), which delays
 * settlement while BI's backend is down and never ends it (§9.9); and the RD conversion pause (`ConversionPaused`), which
 * blocks new RD Issuance and Redemption but never ends one already under way (spec §5.4).
 */
const notYet: [RegExp, string][] = [
  [/UnprocessedUnlock|5d3f8023/i, 'the ledger barrier'],
  [/LeaseLapsed|9f201845/i, 'the lapsed lease'],
  [/ConversionPaused|8be54e1c/i, 'the conversion pause'],
];
export const notYetOf = (failure: string) => notYet.find(([revert]) => revert.test(failure))?.[1];

/** The default recovery grace period (spec §6.2): 5 minutes; it triggers recovery and never extends execution rights. */
export const defaultRecoveryGracePeriodMs = 5 * 60_000;

/** A Noto lock of the attempt. */
export interface AttemptLock {
  noto: string;
  lockId: string;
  /** The owner's Signing Identity: a name on this node, or `name@node` for another Organization's. */
  owner: string;
  /** The locked amount, raw units. */
  amount: string;
  /** The prepared `cancelLock` call: recorded by whoever prepared the lock. */
  cancelCall?: string;
  /**
   * A named delegate the owner hands the lock to instead of an atom, such as `bi.rd.redemption` for an RD Redemption
   * burn-lock (spec §5.4): a name on this node, or `name@node` for another Organization's. Only that delegate spends or
   * cancels it once delegated.
   */
  delegate?: string;
  /** A lock its owner cannot take back through Noto, such as a mint-lock: the flow's handler releases it, after the deadline. */
  releasedByFlow?: boolean;
}

/** The attempt's `RestrictedAtom` and this Organization's per-atom Signing Identity, one of its cancellers. */
export interface AttemptAtom {
  address: string;
  canceller: string;
}

/** One try at settling a business obligation (spec §2.9). */
export interface Attempt {
  id: string;
  /** The flow, e.g. `rd.issuance`. */
  operationType: string;
  businessReference: string;
  attemptNumber: number;
  /** The Organizations settling the obligation. */
  parties: string[];
  /** This Organization's Signing Identities the attempt may act with: the decided authorizations of automatic recovery. */
  signingIdentities: string[];
  /** Per step, fixed once used: the same step always goes out under the same key. */
  idempotencyKeys: Record<string, string>;
  /** Receipts by step: progress only, never finality. */
  transactions: Record<string, LedgerReceipt>;
  locks: AttemptLock[];
  atom: AttemptAtom | null;
  /**
   * Locked when the attempt opens (spec §6.2). With `dTradeMs` the deadline is an execution deadline; without it (an RD
   * conversion) the deadline is an escalation limit and execution is never cut off.
   */
  policy: { dTradeMs: number | null; recoveryGracePeriodMs: number };
  deadline: Date;
  status: AttemptStatus;
  finality: object | null;
  escalatedAt: Date | null;
}

export interface AttemptSpec {
  operationType: string;
  businessReference: string;
  parties: string[];
  signingIdentities: string[];
  deadline: Date;
  dTradeMs?: number | null;
  /** Keys fixed up front; any other step's key is derived from the attempt (operation, reference, number, step). */
  idempotencyKeys?: Record<string, string>;
}

/** What the node says of a write after `submit`: pending covers a timeout and any reply that never came. */
export type Submission =
  | { status: 'success'; receipt: LedgerReceipt; fresh: boolean }
  /** `held`: a new operation the startup barrier kept back; nothing was sent. */
  | { status: 'pending'; reason?: string; held?: true }
  | { status: 'failed'; failure: string };

/**
 * A lock as canonical state shows it to this Organization. An inactive lock its named delegate spent or cancelled, with no
 * cancel of this engine's on record, is `byDelegate`: its outcome is the flow's to settle from canonical evidence.
 */
export type LockView =
  | { active: false; byDelegate?: boolean }
  /** `prepared`: prepared back to its owner by this engine's recovery (the only spend the owner may take back, §9.4). */
  | { active: true; prepared: boolean; delegate: 'none' | 'atom' | 'owner' | 'named' };

export interface CanonicalState {
  atom: 'NONE' | Atom['status'];
  /** Whether this Organization holds one of the atom's cancellers. */
  mayCancelAtom: boolean;
  /**
   * `ours`: the owner is one of this attempt's Signing Identities, so this Organization may recover the lock.
   * `delegateOurs`: the lock's named delegate is one of them, so this Organization may cancel it as that delegate.
   */
  locks: { ours: boolean; delegateOurs?: boolean; releasedByFlow?: boolean; lock: LockView }[];
}

export type RecoveryAction =
  | { kind: 'reconcile' }
  | { kind: 'cancel-atom' }
  | { kind: 'retry-release'; lock: number }
  | { kind: 'prepare'; lock: number }
  | { kind: 'delegate-to-owner'; lock: number }
  | { kind: 'cancel-lock'; lock: number }
  | { kind: 'release'; lock: number }
  | { kind: 'await-party'; reason: string }
  | { kind: 'done' };

/**
 * The recovery table of spec §9.3, from canonical state alone. "Transaction not final or unknown" is `submit`'s answer, not
 * a row here: a write in flight is waited for before anything is decided again.
 */
export function decide(s: CanonicalState): RecoveryAction {
  if (s.atom === 'EXECUTED') return { kind: 'reconcile' }; // final: never cancelled or executed again
  const toAtom = s.locks.findIndex(({ lock }) => lock.active && lock.delegate === 'atom');
  if (toAtom >= 0 && s.atom === 'PENDING') {
    // Some or all legs delegated: cancelling the atom releases the delegated ones; the others are recovered next.
    return s.mayCancelAtom ? { kind: 'cancel-atom' } : { kind: 'await-party', reason: 'a delegated leg waits for a canceller of the atom' };
  }
  if (toAtom >= 0) return s.mayCancelAtom ? { kind: 'retry-release', lock: toAtom } : { kind: 'await-party', reason: 'a failed release waits for a canceller' };
  if (s.locks.some(({ lock }) => !lock.active && lock.byDelegate)) {
    // Spent (for a burn-lock, burned) or cancelled by its delegate: never called cancelled before the flow knows which.
    return { kind: 'await-party', reason: "a lock's delegate ended it; the flow settles it from canonical evidence" };
  }
  for (const [i, { ours, delegateOurs, releasedByFlow, lock }] of s.locks.entries()) {
    if (lock.active && lock.delegate === 'named') {
      // §9.4 as the named delegate: only it may cancel, returning the lock to its owner; anyone else waits for it.
      return delegateOurs ? { kind: 'cancel-lock', lock: i } : { kind: 'await-party', reason: "a lock waits for its named delegate" };
    }
    if (!lock.active || !ours) continue;
    if (releasedByFlow) return { kind: 'release', lock: i };
    if (lock.delegate === 'owner') return { kind: 'cancel-lock', lock: i };
    if (!lock.prepared) return { kind: 'prepare', lock: i }; // prepare back to the owner (never prepared, or prepared to another), then §9.4
    return { kind: 'delegate-to-owner', lock: i }; // §9.4: the owner delegates to itself, then runs the cancelCall
  }
  // Another Organization's undelegated lock is recovered by its owner only (spec §9.9); nobody gains a forced transfer.
  if (s.locks.some(({ lock }) => lock.active)) return { kind: 'await-party', reason: "another Organization's lock waits for its owner" };
  return { kind: 'done' };
}

/** How a recovery pass ended. */
export type RecoveryOutcome = 'settled' | 'cancelled' | 'waiting' | 'awaiting-party' | 'escalated';

/** One operation type's forward steps: run on every poll. `ended` hears of an attempt the engine ended by recovery. */
export interface RecoveryHandler {
  operationType: string;
  run(): Promise<void>;
  ended?(attempt: Attempt): Promise<void>;
  /** Releases a lock marked `releasedByFlow`, once the attempt's deadline and grace period are over. */
  release?(attempt: Attempt, lock: AttemptLock, key: string): Promise<LedgerReceipt>;
}

export interface AttemptRow {
  id: string;
  operation_type: string;
  business_reference: string;
  attempt_number: number;
  parties: string[];
  signing_identities: string[];
  idempotency_keys: Record<string, string>;
  transactions: Record<string, LedgerReceipt>;
  locks: AttemptLock[];
  atom: AttemptAtom | null;
  policy: Attempt['policy'];
  deadline: Date;
  status: AttemptStatus;
  finality: object | null;
  escalated_at: Date | null;
}

export const toAttempt = (r: AttemptRow): Attempt => ({
  id: r.id,
  operationType: r.operation_type,
  businessReference: r.business_reference,
  attemptNumber: r.attempt_number,
  parties: r.parties,
  signingIdentities: r.signing_identities,
  idempotencyKeys: r.idempotency_keys,
  transactions: r.transactions,
  locks: r.locks,
  atom: r.atom,
  policy: r.policy,
  deadline: r.deadline,
  status: r.status,
  finality: r.finality,
  escalatedAt: r.escalated_at,
});

export interface RecoveryEngineOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  /**
   * BI's startup barrier (spec §9.6): while it is not open, a new-operation step is held, never sent. Recovery, cancellation
   * and steps already on the node never wait for it. Absent on a bank, whose new operations the lease guard stops on Besu.
   */
  barrier?: { open(): boolean; state(): string };
  pollMs?: number;
  recoveryGracePeriodMs?: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

type Db = pg.Pool | pg.PoolClient;

export function recoveryEngine({ pool, paladin, barrier, pollMs = 2000, recoveryGracePeriodMs = defaultRecoveryGracePeriodMs, now = () => new Date(), log }: RecoveryEngineOptions) {
  const handlers: RecoveryHandler[] = [];
  const node = () => {
    if (!paladin) throw new Error('this Organization has no Paladin node');
    return paladin;
  };

  async function get(id: string, db: Db = pool) {
    return toAttempt((await db.query<AttemptRow>('SELECT * FROM settlement_attempt WHERE id = $1', [id])).rows[0]!);
  }

  /** The obligation's latest attempt. */
  async function find(operationType: string, businessReference: string, db: Db = pool) {
    const { rows } = await db.query<AttemptRow>(
      'SELECT * FROM settlement_attempt WHERE operation_type = $1 AND business_reference = $2 ORDER BY attempt_number DESC LIMIT 1',
      [operationType, businessReference],
    );
    return rows[0] && toAttempt(rows[0]);
  }

  async function insert(spec: AttemptSpec, attemptNumber: number, db: Db) {
    await db.query(
      `INSERT INTO settlement_attempt
         (operation_type, business_reference, attempt_number, parties, signing_identities, idempotency_keys, deadline, policy)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [
        spec.operationType,
        spec.businessReference,
        attemptNumber,
        spec.parties,
        spec.signingIdentities,
        spec.idempotencyKeys ?? {},
        spec.deadline,
        { dTradeMs: spec.dTradeMs ?? null, recoveryGracePeriodMs },
      ],
    );
    return (await find(spec.operationType, spec.businessReference, db))!;
  }

  /** The obligation's attempt: its latest, or a first one opened now with its keys and policy values locked. */
  const open = async (spec: AttemptSpec, db: Db = pool) => (await find(spec.operationType, spec.businessReference, db)) ?? insert(spec, 1, db);

  /**
   * A missed deadline ends one attempt, never the obligation: the next attempt, with keys of its own. Refused while the
   * last attempt is open, and once one settled.
   */
  async function next(spec: Omit<AttemptSpec, 'idempotencyKeys'>, db: Db = pool) {
    const last = await find(spec.operationType, spec.businessReference, db);
    if (last?.status === 'SETTLED') throw new Error(`${spec.businessReference} settled in attempt ${last.attemptNumber}: an obligation settles at most once`);
    if (last && !endStatuses.includes(last.status)) throw new Error(`${spec.businessReference}: attempt ${last.attemptNumber} is still open`);
    return insert(spec, (last?.attemptNumber ?? 0) + 1, db);
  }

  const keyOf = (a: Attempt, step: string) => a.idempotencyKeys[step] ?? `${a.operationType}/${a.businessReference}/${a.attemptNumber}/${step}`;

  /** Sets the attempt's status; an ended status may carry its canonical finality evidence. */
  async function mark(a: Attempt, status: AttemptStatus, finality: object | null = null, db: Db = pool) {
    await db.query('UPDATE settlement_attempt SET status = $2, finality = coalesce($3, finality), updated_at = now() WHERE id = $1', [a.id, status, finality]);
  }

  /**
   * Sends one step of the attempt under its fixed key (spec §9.1). The node is asked about the key first: a write still
   * pending is waited for and a reverted one reported, never sent again; only a key the node never received is sent. A
   * timeout or lost reply makes the attempt UNKNOWN, and the next call asks the node again.
   */
  /**
   * `newOperation`: the step starts a mirror-dependent operation (a mint, a transfer, a lock), which the startup barrier
   * holds until READY.
   */
  /**
   * `holdWhile`: asked only when nothing was sent under the step's key; a reason it gives holds the step unsent.
   */
  async function submit(
    a: Attempt,
    step: string,
    send: (key: string) => Promise<LedgerReceipt>,
    { newOperation = false, holdWhile }: { newOperation?: boolean; holdWhile?: () => Promise<string | undefined> } = {},
  ): Promise<Submission> {
    const key = keyOf(a, step);
    if (!a.idempotencyKeys[step]) {
      await pool.query('UPDATE settlement_attempt SET idempotency_keys = idempotency_keys || jsonb_build_object($2::text, $3::text) WHERE id = $1', [a.id, step, key]);
    }
    const recorded = a.transactions[step];
    const known = recorded ? ({ status: 'success', receipt: recorded } as const) : await node().transaction(key);
    if (known?.status === 'pending') {
      await mark(a, 'UNKNOWN');
      return { status: 'pending' };
    }
    if (known?.status === 'failed') return notYetOf(known.failure) ? heldNotYet(a, step, key, known.failure) : known;
    if (!known && newOperation && barrier && !barrier.open()) return { status: 'pending', reason: `held by the startup barrier (${barrier.state()})`, held: true };
    const hold = !known && holdWhile ? await holdWhile() : undefined;
    if (hold) return { status: 'pending', reason: `held by ${hold}`, held: true };
    let receipt = known?.receipt;
    if (!receipt) {
      try {
        receipt = await send(key);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (notYetOf(reason)) return heldNotYet(a, step, key, reason);
        await mark(a, 'UNKNOWN');
        return { status: 'pending', reason };
      }
    }
    const { transactionId, transactionHash, blockNumber } = receipt;
    await pool.query(
      `UPDATE settlement_attempt SET transactions = transactions || jsonb_build_object($2::text, $3::jsonb),
              status = CASE WHEN status = 'UNKNOWN' THEN 'PENDING' ELSE status END, updated_at = now()
        WHERE id = $1`,
      [a.id, step, { transactionId, transactionHash, blockNumber }],
    );
    return { status: 'success', receipt, fresh: !known };
  }

  /**
   * A "not yet" revert: the step is held, and its next try goes under a new key, since the reverted key would only replay
   * the revert. The attempt's own deadline, not the barrier or pause, ends it.
   */
  async function heldNotYet(a: Attempt, step: string, key: string, failure: string): Promise<Submission> {
    const retry = /^(.*)\/retry-(\d+)$/.exec(key);
    const next = retry ? `${retry[1]}/retry-${Number(retry[2]) + 1}` : `${key}/retry-1`;
    await pool.query('UPDATE settlement_attempt SET idempotency_keys = idempotency_keys || jsonb_build_object($2::text, $3::text) WHERE id = $1', [a.id, step, next]);
    a.idempotencyKeys[step] = next;
    return { status: 'pending', reason: `held by ${notYetOf(failure)} (${failure.slice(0, 200)})`, held: true };
  }

  /** Escalates once (spec §9.2): an incident and an alert. Returns whether this call escalated it. */
  async function escalate(a: Attempt, reason: string, db: Db = pool) {
    const { rowCount } = await db.query('UPDATE settlement_attempt SET escalated_at = $2, updated_at = now() WHERE id = $1 AND escalated_at IS NULL', [a.id, now()]);
    if (!rowCount) return false;
    await db.query(`INSERT INTO incident (kind, key, detail) VALUES ('settlement-attempt-escalated', $1, $2) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO NOTHING`, [
      a.id,
      { operationType: a.operationType, businessReference: a.businessReference, attemptNumber: a.attemptNumber, reason },
    ]);
    log.error({ alert: 'settlement-attempt-escalated', attemptId: a.id, operationType: a.operationType }, 'Settlement Attempt escalated');
    return true;
  }

  /** Records a lock (replacing one with its lockId) or the atom, as the handler creates them. */
  async function track(a: Attempt, change: { lock?: AttemptLock; atom?: AttemptAtom }) {
    if (change.lock) {
      await pool.query(
        `UPDATE settlement_attempt
            SET locks = (SELECT coalesce(jsonb_agg(l), '[]') FROM jsonb_array_elements(locks) l WHERE l->>'lockId' <> $2) || $3::jsonb, updated_at = now()
          WHERE id = $1`,
        [a.id, change.lock.lockId, JSON.stringify([change.lock])],
      );
    }
    if (change.atom) await pool.query('UPDATE settlement_attempt SET atom = $2, updated_at = now() WHERE id = $1', [a.id, change.atom]);
  }

  /** Before the deadline; then the grace period; then recovery, which the grace period only delays (spec §9.3). */
  function phase(a: Attempt, at = now()): 'execution' | 'grace' | 'recovery' {
    const t = at.getTime();
    const deadline = a.deadline.getTime();
    return t < deadline ? 'execution' : t < deadline + a.policy.recoveryGracePeriodMs ? 'grace' : 'recovery';
  }

  /** Whether a forward step may still be sent: never past an execution deadline, grace period or not. */
  const executable = (a: Attempt) => a.policy.dTradeMs === null || phase(a) === 'execution';

  async function inspect(a: Attempt): Promise<{ state: CanonicalState; atom?: Atom }> {
    const paladin = node();
    const atom = a.atom ? await paladin.atom(a.atom.address) : undefined;
    const locks = await Promise.all(
      a.locks.map(async (l) => {
        const ours = a.signingIdentities.includes(l.owner);
        const delegateOurs = !!l.delegate && a.signingIdentities.includes(l.delegate);
        const on = await paladin.notoLock(l.noto, l.lockId);
        const { releasedByFlow } = l;
        if (!on.active) return { ours, delegateOurs, releasedByFlow, lock: { active: false, byDelegate: !!l.delegate && !a.transactions[`recover/cancel-lock/${l.lockId}`] } as const };
        // The spender is the notary until the lock is delegated. Another Organization's owner is never resolved: its node
        // may be down, and its lock is only ever released through the atom or its named delegate.
        const resolved = async (name: string) => (await paladin.resolveSigningIdentity(name)).toLowerCase();
        const delegate =
          atom && on.spender === atom.address
            ? 'atom'
            : ours && on.spender === (await resolved(l.owner))
              ? 'owner'
              : l.delegate && on.spender === (await resolved(l.delegate))
                ? 'named'
                : 'none';
        // The owner delegates to itself only a lock prepared back to it (spec §9.4): a spend prepared to someone else is
        // prepared back first, so `prepared` here means this engine's own return landed.
        const prepared = on.prepared && !!a.transactions[`recover/prepare/${l.lockId}`];
        return { ours, delegateOurs, releasedByFlow, lock: { active: true, prepared, delegate } as const };
      }),
    );
    const mayCancelAtom = !!a.atom && a.signingIdentities.includes(a.atom.canceller);
    return { state: { atom: atom?.status ?? 'NONE', mayCancelAtom, locks }, atom };
  }

  /** The lock's cancelCall: as recorded, or from the engine's own prepare, asked again under its key (the node answers with the first). */
  async function cancelCallOf(a: Attempt, l: AttemptLock) {
    if (l.cancelCall) return l.cancelCall;
    const step = `recover/prepare/${l.lockId}`;
    if (!a.idempotencyKeys[step]) return undefined;
    const prepared = await node().prepareUnlock(keyOf(a, step), l.noto, l.owner, l.lockId, [{ to: l.owner, amount: l.amount }]);
    await track(a, { lock: { ...l, cancelCall: prepared.cancelCall } });
    return prepared.cancelCall;
  }

  /**
   * Brings the attempt as far as canonical state allows now (spec §9.3, §9.4): one action at a time, each under its fixed
   * key, until it settles, is cancelled with every lock returned, or must wait. Completes only once the return is final.
   */
  async function recover(id: string): Promise<RecoveryOutcome> {
    const paladin = node();
    for (;;) {
      const a = await get(id);
      if (a.status === 'SETTLED') return 'settled';
      if (endStatuses.includes(a.status)) return 'cancelled';
      // A forward write of the flow still pending on the node may yet land: nothing is decided under it (spec §9.3).
      for (const [step, key] of Object.entries(a.idempotencyKeys)) {
        if (!step.startsWith('recover/') && !a.transactions[step] && (await paladin.transaction(key))?.status === 'pending') return 'waiting';
      }
      const { state, atom } = await inspect(a);
      const action = decide(state);
      if (action.kind === 'reconcile') {
        await mark(a, 'SETTLED', { atom: a.atom!.address, status: 'EXECUTED' });
        return 'settled';
      }
      if (action.kind === 'done') {
        await mark(a, 'CANCELLED');
        return 'cancelled';
      }
      if (action.kind === 'await-party') {
        log.info({ attemptId: a.id, reason: action.reason }, 'Settlement Attempt recovery waits for another party');
        return 'awaiting-party';
      }
      // Besu refuses the release before the deadline, whoever asks.
      if (action.kind === 'release' && phase(a) !== 'recovery') return 'waiting';
      let step: string;
      let send: (key: string) => Promise<LedgerReceipt>;
      if (action.kind === 'cancel-atom') {
        step = 'recover/cancel-atom';
        send = (key) => paladin.cancelAtom(key, a.atom!.address, a.atom!.canceller);
      } else {
        const l = a.locks[action.lock]!;
        step = `recover/${action.kind}/${l.lockId}`;
        if (action.kind === 'retry-release') {
          const index = atom!.releases.findIndex((r) => r.lockId === l.lockId);
          // A failed release leaves the transaction successful (LegReleaseFailed): each retry is a new write.
          step = `${step}/${Object.keys(a.transactions).filter((s) => s.startsWith(`${step}/`)).length + 1}`;
          send = (key) => paladin.retryRelease(key, a.atom!.address, a.atom!.canceller, index);
        } else if (action.kind === 'release') {
          const release = handlers.find((h) => h.operationType === a.operationType)?.release;
          if (!release) throw new Error(`${a.operationType} releases no lock`);
          send = (key) => release(a, l, key);
        } else if (action.kind === 'prepare') {
          send = async (key) => {
            const prepared = await paladin.prepareUnlock(key, l.noto, l.owner, l.lockId, [{ to: l.owner, amount: l.amount }]);
            await track(a, { lock: { ...l, cancelCall: prepared.cancelCall } });
            return prepared.receipt;
          };
        } else if (action.kind === 'delegate-to-owner') {
          send = async (key) => paladin.delegateLock(key, l.noto, l.owner, l.lockId, await paladin.resolveSigningIdentity(l.owner));
        } else {
          const cancelCall = await cancelCallOf(a, l);
          if (!cancelCall) {
            await escalate(a, `the cancelCall of lock ${l.lockId} is not recorded`);
            return 'escalated';
          }
          const view = state.locks[action.lock]!.lock;
          const canceller = view.active && view.delegate === 'named' ? l.delegate! : l.owner;
          send = (key) => paladin.spendLock(key, canceller, l.noto, cancelCall);
        }
      }
      const sent = await submit(a, step, send);
      if (sent.status === 'pending') return 'waiting';
      if (sent.status === 'failed') {
        await escalate(a, `${action.kind} reverted: ${sent.failure}`);
        return 'escalated';
      }
      if (!sent.fresh) return 'waiting'; // landed before, and canonical state does not show it yet
      if (action.kind === 'retry-release') return 'waiting'; // at most one retry per pass: a release may keep failing
    }
  }

  /** Runs `work` holding the attempt's advisory lock; skips it when another run holds it. */
  async function exclusively(id: string, work: () => Promise<RecoveryOutcome>) {
    return tryLocked(pool, `attempt:${id}`, work, () => undefined);
  }

  /**
   * One recovery pass now, holding the attempt's lock, and the flow's handler told when it ends. Undefined when another
   * pass holds the attempt.
   */
  async function recoverNow(id: string) {
    const outcome = await exclusively(id, () => recover(id));
    if (outcome === 'settled' || outcome === 'cancelled') {
      const a = await get(id);
      await handlers.find((h) => h.operationType === a.operationType)?.ended?.(a);
    }
    return outcome;
  }

  /** What canonical state shows of an open attempt now, and the action of spec §9.3 it allows. */
  async function canonical(id: string) {
    const { state } = await inspect(await get(id));
    return { ...state, action: decide(state) };
  }

  /** Every handler's forward steps, then automatic recovery of each open attempt with locks or an atom past its grace period. */
  async function tick() {
    // Recovery takes only what the handlers already saw in recovery, so each flow records its RECOVERY_PENDING first.
    const started = now();
    for (const handler of handlers) {
      await handler.run().catch((err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', operationType: handler.operationType }, 'Settlement run failed'));
    }
    if (!paladin) return;
    const { rows } = await pool.query<AttemptRow>(`SELECT * FROM settlement_attempt WHERE status IN ('PENDING', 'UNKNOWN') AND (atom IS NOT NULL OR locks <> '[]') ORDER BY created_at`);
    for (const a of rows.map(toAttempt)) {
      if (phase(a, started) !== 'recovery') continue;
      try {
        await recoverNow(a.id);
      } catch (err) {
        log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', attemptId: a.id }, 'Settlement Attempt recovery failed; it is retried');
      }
    }
  }

  let stopPolling: (() => Promise<void>) | undefined;
  return {
    open,
    next,
    get,
    find,
    mark,
    submit,
    escalate,
    track,
    phase,
    executable,
    recover: (id: string) => exclusively(id, () => recover(id)),
    recoverNow,
    canonical,
    register(handler: RecoveryHandler) {
      handlers.push(handler);
    },
    start() {
      stopPolling = pollLoop(tick, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'Settlement run failed'));
    },
    /** Stops polling and waits for the run in progress. */
    stop: async () => stopPolling?.(),
  };
}

export type RecoveryEngine = ReturnType<typeof recoveryEngine>;
