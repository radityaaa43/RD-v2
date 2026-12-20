// Mirror correction in BI's backend (spec §9.7, AC-14.3, ADR-0013). A failed `handleDelegateUnlock` callback is final, so a
// hook's mirror can lag canonical Noto for good, and an unapplied unlock holds the startup barrier closed for the whole Asset
// Instance. The correction is a Recovery Console manual action under maker-checker (ADR-0024 keeps it there): a BI Operator
// asks for the exact correction BI read from canonical Noto, a different BI Approver approves it, and BI's Recovery Engine
// poll applies it once through the recovery identity, under the Instruction's own key. It drops delegated locks Noto has
// already ended and moves mirrored holdings by the differences; it never calls Noto, so ownership and supply stay as they
// are. It runs only while the instance is in reconciliation (an unapplied unlock) or paused, never on a COMPROMISED
// instance, and reconciliation reruns afterwards. The Instruction, the audit trail and the hook's `MirrorCorrected` event
// are its private audit trail.
import { id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { auditSystem } from './audit.ts';
import { rdSigningIdentities } from './instances.ts';
import { isLedgerRevert, type PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import type { OrganizationConfig } from './config.ts';
import type { PeerDirectory } from './peers.ts';
import { currentDfabiPause, currentPause } from './pauses.ts';
import { reconciledInstances, type Trigger } from './reconciliation.ts';
import type { RecoveryEngine } from './recovery.ts';
import { walletsByAddress } from './supervision.ts';

/** What a correction does: the delegated locks it drops, and each Wallet's mirrored holding moved by a raw amount. */
export interface Correction {
  settledLocks: string[];
  adjustments: { wallet: string; amount: string }[];
}

export interface CorrectionRequest extends Correction {
  seriesCode: string;
  reason: string;
}

const bytes32 = { type: 'string', pattern: '^0x[0-9a-f]{64}$' } as const;
export const correctionPayload = {
  type: 'object',
  required: ['seriesCode', 'settledLocks', 'adjustments', 'reason'],
  additionalProperties: false,
  properties: {
    seriesCode: { type: 'string', minLength: 1, maxLength: 100, description: 'The Asset Instance whose mirror is corrected, by Series code (RD for RD)' },
    settledLocks: { type: 'array', maxItems: 50, items: bytes32, description: 'Delegated locks Noto has already ended whose callback failed' },
    adjustments: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        required: ['wallet', 'amount'],
        additionalProperties: false,
        properties: {
          wallet: { type: 'string', pattern: '^0x[0-9a-f]{40}$' },
          amount: { type: 'string', pattern: '^-?[1-9][0-9]*$', maxLength: 79, description: 'Raw ledger units added to the mirrored holding; negative takes away' },
        },
      },
    },
    reason: { type: 'string', minLength: 1, maxLength: 500 },
  },
} as const;

const correctionOf = (c: Correction): Correction => ({
  settledLocks: [...c.settledLocks].sort(),
  adjustments: [...c.adjustments].sort((a, b) => a.wallet.localeCompare(b.wallet)).map(({ wallet, amount }) => ({ wallet, amount })),
});
const same = (a: Correction, b: Correction) => JSON.stringify(correctionOf(a)) === JSON.stringify(correctionOf(b));

async function instanceFor(db: pg.Pool | pg.PoolClient, seriesCode: string) {
  const instance = (await reconciledInstances(db)).find((i) => i.seriesCode === seriesCode);
  if (!instance) throw new Problem(409, 'series-not-active', 'The Series has no active Asset Instance');
  if (instance.compromised) throw new Problem(409, 'instance-compromised', 'A COMPROMISED instance is reconciled for evidence only: its mirror is never corrected');
  return instance;
}

/**
 * The correction that brings an instance's mirror back to canonical Noto now: every delegated lock Noto has ended, and for
 * each Wallet canonical minus mirrored holding once those locks are dropped. Refused when the mirror holds supply no
 * canonical state or dropped lock accounts for (it would need a Wallet this read cannot name), and when nothing differs.
 */
export async function planCorrection(db: pg.Pool | pg.PoolClient, paladin: PaladinAdapter, seriesCode: string): Promise<Correction> {
  const i = await instanceFor(db, seriesCode);
  const canonical = await paladin.notoSupply(i.noto);
  const supply = { total: canonical.total, balances: Object.fromEntries(Object.entries(canonical.balances).map(([owner, amount]) => [owner.toLowerCase(), amount])) };
  const owners = new Set(Object.keys(supply.balances));
  const settledLocks: string[] = [];
  const dropped = new Map<string, bigint>();
  for (const lockId of await paladin.delegatedLocks(i.group, i.hook)) {
    if ((await paladin.notoLock(i.noto, lockId)).active) continue;
    const lock = await paladin.hookLock(i.group, i.hook, lockId);
    if (!lock) continue;
    const owner = lock.owner.toLowerCase();
    settledLocks.push(lockId.toLowerCase());
    owners.add(owner);
    dropped.set(owner, (dropped.get(owner) ?? 0n) + BigInt(lock.amount));
  }
  const mirror = await paladin.hookMirror(i.group, i.hook, [...owners]);
  const adjustments = [...owners]
    .map((wallet) => ({ wallet, amount: BigInt(supply.balances[wallet] ?? '0') - (BigInt(mirror.balances[wallet] ?? '0') - (dropped.get(wallet) ?? 0n)) }))
    .filter((a) => a.amount !== 0n);
  const after = BigInt(mirror.totalSupply) - [...dropped.values()].reduce((s, a) => s + a, 0n) + adjustments.reduce((s, a) => s + a.amount, 0n);
  // ponytail: Wallets are found from canonical owners and dropped locks; a mirrored holding of a Wallet with no canonical
  // RD left is not named, so the plan is refused rather than guessed. Add BI's peer Wallets if that case shows up.
  if (after !== BigInt(supply.total)) throw new Problem(409, 'correction-incomplete', 'The mirror holds supply that no canonical holding or ended lock accounts for');
  if (!settledLocks.length && !adjustments.length) throw new Problem(409, 'nothing-to-correct', 'The mirror already equals canonical Noto');
  return correctionOf({ settledLocks, adjustments: adjustments.map((a) => ({ wallet: a.wallet, amount: a.amount.toString() })) });
}

/** Whether a correction may run now (spec §9.7 control 3): it settles an unapplied unlock, or the instance's pause is on the hook. */
async function inReconciliationOrPause(db: pg.Pool | pg.PoolClient, seriesCode: string, correction: Correction) {
  if (correction.settledLocks.length > 0) return true;
  const pause = seriesCode === 'RD' ? await currentPause(db) : await currentDfabiPause(db, seriesCode);
  return !!pause?.paused && pause.ledger !== null;
}

/** On submission and approval: the instance exists, is not COMPROMISED, and the correction does something. */
export async function checkCorrectionRequest(db: pg.Pool | pg.PoolClient, request: CorrectionRequest) {
  await instanceFor(db, request.seriesCode);
  if (!request.settledLocks.length && !request.adjustments.length) throw new Problem(409, 'nothing-to-correct', 'The correction changes nothing');
}

/** On approval: the exact correction to apply, in the approval's transaction. */
export async function approveCorrection(db: pg.PoolClient, instruction: { id: string; payload: object }) {
  const request = instruction.payload as CorrectionRequest;
  await checkCorrectionRequest(db, request);
  await db.query(`INSERT INTO mirror_correction (instruction_id, series_code, correction, status) VALUES ($1, $2, $3, 'PENDING')`, [
    instruction.id,
    request.seriesCode,
    correctionOf(request),
  ]);
}

/** BI's applier of approved mirror corrections, on the Recovery Engine's poll; each is followed by a reconciliation run. */
export function mirrorCorrections({
  pool,
  engine,
  paladin,
  reconcile,
  log,
}: {
  pool: pg.Pool;
  engine: RecoveryEngine;
  paladin?: PaladinAdapter;
  reconcile: (trigger: Trigger) => Promise<{ runId: string | null }>;
  log: FastifyBaseLogger;
}) {
  async function apply(paladin: PaladinAdapter, r: { instruction_id: string; series_code: string; correction: Correction }) {
    const key = `mirror-correction/${r.instruction_id}`;
    // A correction whose reply was lost has landed already: it is never planned again, which would find nothing to do.
    let landed = await paladin.receiptOf(key);
    if (landed?.status !== 'success') {
      const plan = await planCorrection(pool, paladin, r.series_code);
      if (!same(plan, r.correction)) throw new Problem(409, 'correction-stale', 'Canonical Noto or the mirror changed since the correction was approved; ask for it again');
      if (!(await inReconciliationOrPause(pool, r.series_code, plan))) throw new Problem(409, 'not-in-reconciliation-or-pause', 'The instance is neither in reconciliation nor paused');
      const i = await instanceFor(pool, r.series_code);
      const receipt = await paladin.sendToHook(key, i.group, i.hook, rdSigningIdentities.recovery, 'correctMirror', [r.correction.settledLocks, r.correction.adjustments, keccakText(key)]);
      landed = { status: 'success', receipt };
    }
    const { receipt } = landed;
    const events = await paladin.hookEvents(receipt.transactionId);
    await pool.query(`UPDATE mirror_correction SET status = 'APPLIED', ledger = $2, failure = NULL, updated_at = now() WHERE instruction_id = $1`, [
      r.instruction_id,
      { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, events },
    ]);
    await auditSystem(pool, 'apply-mirror-correction', 'allowed', `mirror.correction ${r.instruction_id}`);
  }

  async function run(paladin: PaladinAdapter) {
    const { rows } = await pool.query<{ instruction_id: string; series_code: string; correction: Correction; status: string }>(
      `SELECT instruction_id, series_code, correction, status FROM mirror_correction WHERE status = 'PENDING' OR (status = 'APPLIED' AND rerun_id IS NULL) ORDER BY created_at`,
    );
    for (const r of rows) {
      try {
        if (r.status === 'PENDING') await apply(paladin, r);
        // Reconciliation reruns after every correction (spec §9.7 control 5).
        const { runId } = await reconcile('CORRECTION');
        if (runId) await pool.query('UPDATE mirror_correction SET rerun_id = $2, updated_at = now() WHERE instruction_id = $1', [r.instruction_id, runId]);
      } catch (err) {
        const message = err instanceof Problem ? `${err.type}: ${err.message}` : err instanceof Error ? err.message : String(err);
        // A refusal or a revert is final for this correction; anything else (node down, no receipt yet) is tried again.
        const final = err instanceof Problem || isLedgerRevert(err);
        await pool.query(`UPDATE mirror_correction SET status = CASE WHEN $3 THEN 'FAILED' ELSE status END, failure = $2, updated_at = now() WHERE instruction_id = $1`, [
          r.instruction_id,
          message.slice(0, 500),
          final,
        ]);
        if (final) await auditSystem(pool, 'apply-mirror-correction', 'refused', `mirror.correction ${r.instruction_id}`);
        log.warn({ errorCategory: 'mirror-correction-not-applied' }, 'A mirror correction was not applied');
      }
    }
  }

  return {
    start() {
      engine.register({
        operationType: 'mirror.correction',
        async run() {
          if (paladin) await run(paladin);
        },
      });
    },
  };
}

/**
 * A correction as a reader without per-owner access sees it (spec §8.4): the ended locks and the Asset Instance totals,
 * never which Wallet moves by how much.
 */
export const maskedCorrection = <T extends Correction>({ adjustments, ...rest }: T) => ({
  ...rest,
  adjustments: [],
  walletsAdjusted: adjustments.length,
  netAdjustment: adjustments.reduce((sum, a) => sum + BigInt(a.amount), 0n).toString(),
});

/** Whether this reader sees a correction's per-owner figures: the BI Supervisor, or the BI Approver on a request it decides. */
export const seesOwners = (roles: readonly string[], pending: boolean) => roles.includes('bi.supervisor') || (pending && roles.includes('bi.approver'));

const correctionSchema = {
  type: 'object',
  required: ['settledLocks', 'adjustments'],
  properties: {
    settledLocks: { type: 'array', items: { type: 'string' } },
    adjustments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['wallet', 'amount'],
        properties: {
          wallet: { type: 'string' },
          amount: { type: 'string' },
          organizationId: { type: ['string', 'null'], description: 'The Organization whose Wallet this is, when known' },
          walletId: { type: ['string', 'null'], description: 'The Wallet, such as bri.rd.settlement, when known' },
        },
      },
    },
    walletsAdjusted: { type: 'integer', description: 'Masked view (spec §8.4): how many Wallets move' },
    netAdjustment: { type: 'string', description: 'Masked view (spec §8.4): raw ledger units the mirrored supply moves by' },
  },
} as const;
const planners = ['bi.operator', 'bi.supervisor'] as const;
const viewers = ['bi.operator', 'bi.approver', 'bi.supervisor'] as const;

/**
 * The correction to ask for now, and BI's mirror corrections with their outcome. BI only. Per-owner figures (spec §8.4):
 * the plan goes to the BI Operator who asks for it and to the BI Supervisor; a correction's Wallets to the BI Supervisor
 * and, while it awaits a decision, to the BI Approver; every other reader sees the Asset Instance totals.
 */
export async function mirrorCorrectionRoutes(
  app: FastifyInstance,
  { pool, paladin, organization, peers }: { pool: pg.Pool; paladin?: PaladinAdapter; organization: OrganizationConfig; peers?: PeerDirectory },
) {
  /** Each adjustment with the Wallet it names, as people name it rather than by address. */
  const known = async () => (paladin ? walletsByAddress(paladin, organization, peers) : new Map<string, { organizationId: string; wallet: string }>());
  function named(correction: Correction, wallets: Awaited<ReturnType<typeof known>>) {
    return {
      ...correction,
      adjustments: correction.adjustments.map((a) => ({ ...a, organizationId: wallets.get(a.wallet)?.organizationId ?? null, walletId: wallets.get(a.wallet)?.wallet ?? null })),
    };
  }

  app.get<{ Querystring: { seriesCode: string } }>(
    '/v1/mirror-corrections/plan',
    {
      config: { access: planners },
      schema: {
        summary: "The mirror correction that would bring an Asset Instance's hook mirror back to canonical Noto now (spec §9.7)",
        querystring: { type: 'object', required: ['seriesCode'], additionalProperties: false, properties: { seriesCode: { type: 'string', minLength: 1, maxLength: 100 } } },
        response: { 200: correctionSchema, ...errors },
      },
    },
    async (request) => {
      if (!paladin) throw new Problem(503, 'ledger-unavailable', 'This backend has no Paladin node');
      return named(await planCorrection(pool, paladin, request.query.seriesCode), await known());
    },
  );

  app.get(
    '/v1/mirror-corrections',
    {
      config: { access: viewers },
      schema: {
        summary: 'Mirror corrections, newest first: requested ones awaiting a BI Approver, then approved ones with the hook transaction and the reconciliation run after each',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              required: ['instructionId', 'seriesCode', 'correction', 'status', 'failure', 'ledger', 'rerunId', 'makerId', 'checkerId', 'createdAt'],
              properties: {
                instructionId: { type: 'string', format: 'uuid' },
                seriesCode: { type: 'string' },
                correction: correctionSchema,
                status: { type: 'string', enum: ['REQUESTED', 'PENDING', 'APPLIED', 'FAILED'], description: 'REQUESTED awaits a BI Approver; PENDING is approved, not yet applied' },
                failure: { type: ['string', 'null'] },
                ledger: { type: ['object', 'null'], additionalProperties: true, description: 'The hook transaction and the events it emitted, each with its emitting contract' },
                rerunId: { type: ['string', 'null'], description: 'The reconciliation run after the correction' },
                makerId: { type: 'string' },
                checkerId: { type: ['string', 'null'] },
                reason: { type: 'string' },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
          },
          ...errors,
        },
      },
    },
    // ponytail: unpaged; a mirror correction is an exception, a handful per instance at most.
    async (request) => {
      const { rows } = await pool.query<{ instruction_id: string; series_code: string; correction: Correction; status: string; failure: string | null; ledger: object | null; rerun_id: string | null; maker_id: string; checker_id: string | null; reason: string; created_at: Date }>(
        `SELECT i.id AS instruction_id, i.payload->>'seriesCode' AS series_code,
                jsonb_build_object('settledLocks', i.payload->'settledLocks', 'adjustments', i.payload->'adjustments') AS correction,
                'REQUESTED' AS status, NULL AS failure, NULL::jsonb AS ledger, NULL AS rerun_id, i.maker_id, i.checker_id, i.payload->>'reason' AS reason, i.created_at
           FROM instruction i WHERE i.operation = 'mirror.correction' AND i.status = 'pending'
         UNION ALL
         SELECT c.instruction_id, c.series_code, c.correction, c.status, c.failure, c.ledger, c.rerun_id, i.maker_id, i.checker_id, i.payload->>'reason', c.created_at
           FROM mirror_correction c JOIN instruction i ON i.id = c.instruction_id
         ORDER BY created_at DESC`,
      );
      const roles = request.user!.roles;
      const wallets = rows.some((r) => seesOwners(roles, r.status === 'REQUESTED')) ? await known() : new Map();
      return rows.map((r) => ({
          instructionId: r.instruction_id,
          seriesCode: r.series_code,
          correction: seesOwners(roles, r.status === 'REQUESTED') ? named(r.correction, wallets) : maskedCorrection(r.correction),
          status: r.status,
          failure: r.failure,
          ledger: r.ledger,
          rerunId: r.rerun_id,
          makerId: r.maker_id,
          checkerId: r.checker_id,
          reason: r.reason,
          createdAt: r.created_at.toISOString(),
      }));
    },
  );
}
