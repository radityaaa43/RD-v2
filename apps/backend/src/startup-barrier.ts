// Fail-closed around a BI outage in BI's backend (spec §9.6, ADR-0013). Two controls, both required, both on Besu: the
// lease, which this module renews only while BI's Paladin node is healthy, the barrier is READY and reconciliation is clean;
// and the startup barrier in the lease guard, which an unapplied `handleDelegateUnlock` callback closes by itself while BI
// is down (contracts/src/LeaseGuard.sol). Here, after BI's node returns (or this backend starts), the barrier walks
//   RECONCILIATION_PENDING → EVENT_CATCH_UP (every lock a hook's mirror holds as delegated is still active on Noto)
//   → STATE_RECONCILIATION (every mirror equals canonical Noto, and an RD reconciliation run is clean) → READY
// and the Recovery Engine holds the new-operation steps of every flow until READY. Callbacks, cancellation and recovery
// never wait for it.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { HookGroup, PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import { pollLoop } from './poll.ts';

export const barrierStates = ['RECONCILIATION_PENDING', 'EVENT_CATCH_UP', 'STATE_RECONCILIATION', 'READY'] as const;
export type BarrierState = (typeof barrierStates)[number];

/** BI's lease Signing Identity: the lease guard's only renewer. */
export const leaseKeeper = 'bi.lease.keeper';
/** Spec §6.2 defaults: renew every 5 minutes, valid 10 minutes. */
export const defaultLeaseRenewMs = 5 * 60_000;
export const defaultLeaseValidMs = 10 * 60_000;

export interface StartupBarrierOptions {
  pool: pg.Pool;
  paladin: PaladinAdapter;
  leaseGuard: string;
  pollMs: number;
  renewMs?: number;
  validMs?: number;
  /** Runs a reconciliation now and says whether it is clean; absent when this backend cannot reconcile, which is never clean. */
  reconcile?: () => Promise<boolean>;
  log: FastifyBaseLogger;
}

interface Instance {
  instanceId: string;
  group: HookGroup;
  hook: string;
  noto: string;
}

/** Every active Asset Instance's hook group, hook and Noto. */
async function activeInstances(pool: pg.Pool): Promise<Instance[]> {
  const { rows } = await pool.query<{ instance_id: string; group_id: string; group_address: string; hook_address: string; noto_address: string }>(
    `SELECT a.instance_id, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address
       FROM asset_instance a JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
      WHERE a.status = 'ACTIVE' ORDER BY a.instance_id`,
  );
  return rows.map((r) => ({ instanceId: r.instance_id, group: { id: r.group_id, address: r.group_address }, hook: r.hook_address, noto: r.noto_address }));
}

/**
 * Whether the latest reconciliation run (RD and DFABI distribution) read the ledger, found no unexplained mismatch, and
 * started within the last `withinMs`: a stalled reconciler is not clean, and neither is no run at all.
 */
async function reconciliationClean(pool: pg.Pool, withinMs: number) {
  const { rows } = await pool.query<{ clean: boolean }>(
    `SELECT r.failure IS NULL AND r.started_at > $1
            AND NOT EXISTS (SELECT 1 FROM reconciliation_finding f
                             WHERE f.run_id = r.id AND f.class = 'MISMATCH' AND f.detail->>'evidence' IS DISTINCT FROM 'true') AS clean
       FROM reconciliation_run r ORDER BY r.started_at DESC, r.id DESC LIMIT 1`,
    [new Date(Date.now() - withinMs)],
  );
  return rows[0]?.clean ?? false;
}

export function startupBarrier({ pool, paladin, leaseGuard, pollMs, renewMs = defaultLeaseRenewMs, validMs = defaultLeaseValidMs, reconcile, log }: StartupBarrierOptions) {
  let state: BarrierState | undefined;
  let renewedAt = 0;

  async function enter(next: BarrierState, detail: Record<string, unknown> = {}) {
    if (next === state) return;
    await pool.query('INSERT INTO startup_barrier_transition (state, detail) VALUES ($1, $2)', [next, detail]);
    state = next;
    log.info({ barrier: next }, `Startup barrier: ${next}`);
  }

  /** Delegated locks a mirror still holds that Noto no longer has: callbacks the hook has not applied. */
  async function unappliedUnlocks(instances: Instance[]) {
    const unapplied: { instanceId: string; lockId: string }[] = [];
    for (const i of instances) {
      for (const lockId of await paladin.delegatedLocks(i.group, i.hook)) {
        if (!(await paladin.notoLock(i.noto, lockId)).active) unapplied.push({ instanceId: i.instanceId, lockId });
      }
    }
    return unapplied;
  }

  /** Instances whose mirror differs from canonical Noto, in total or for one owner. */
  async function differingMirrors(instances: Instance[]) {
    const differing: string[] = [];
    for (const i of instances) {
      const supply = await paladin.notoSupply(i.noto);
      const mirror = await paladin.hookMirror(i.group, i.hook, Object.keys(supply.balances));
      const same = mirror.totalSupply === supply.total && Object.entries(supply.balances).every(([owner, b]) => mirror.balances[owner] === b);
      if (!same) differing.push(i.instanceId);
    }
    return differing;
  }

  async function renew() {
    if (Date.now() - renewedAt < renewMs || !(await reconciliationClean(pool, validMs))) return;
    const receipt = await paladin.renewLease(`lease/${leaseGuard}/${Date.now()}`, leaseGuard, leaseKeeper, Math.round(validMs / 1000));
    renewedAt = Date.now();
    const validUntil = await paladin.leaseValidUntil(leaseGuard);
    await pool.query('INSERT INTO lease_renewal (valid_until, transaction_hash) VALUES (to_timestamp($1), $2)', [validUntil, receipt.transactionHash]);
  }

  /** One step of the walk; READY renews the lease when it is due. */
  async function tick() {
    if (state === undefined) await enter('RECONCILIATION_PENDING', { reason: 'backend start' });
    const health = await paladin.health();
    if (!health.ok) {
      renewedAt = 0; // the first renewal after READY is immediate
      return enter('RECONCILIATION_PENDING', { problem: health.problem });
    }
    if (state === 'RECONCILIATION_PENDING') await enter('EVENT_CATCH_UP', { blockHeight: health.blockHeight });
    if (state === 'EVENT_CATCH_UP') {
      const unapplied = await unappliedUnlocks(await activeInstances(pool));
      if (unapplied.length > 0) return;
      await enter('STATE_RECONCILIATION');
    }
    if (state === 'STATE_RECONCILIATION') {
      const differing = await differingMirrors(await activeInstances(pool));
      if (differing.length > 0 || !reconcile || !(await reconcile())) return; // no reconciler is not clean
      await enter('READY');
    }
    await renew();
  }

  let stop: (() => Promise<void>) | undefined;
  return {
    state: () => state ?? 'RECONCILIATION_PENDING',
    /** Whether new operations may be submitted. */
    open: () => state === 'READY',
    start() {
      stop = pollLoop(tick, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'Startup barrier step failed; it is retried'));
    },
    stop: async () => stop?.(),
  };
}

export type StartupBarrier = ReturnType<typeof startupBarrier>;

/** BI's operations and supervision; neither policy administration nor approvals need it. */
const viewers = ['bi.operator', 'bi.supervisor'] as const;

/** The startup barrier and the lease, for BI's operators. BI only; 503 while no lease guard is configured. */
export async function startupBarrierRoutes(app: FastifyInstance, { pool, barrier }: { pool: pg.Pool; barrier?: StartupBarrier }) {
  app.get(
    '/v1/startup-barrier',
    {
      config: { access: viewers },
      schema: {
        summary: 'The startup barrier after a BI outage (spec §9.6), its last transitions, and the lease',
        response: {
          200: {
            type: 'object',
            required: ['state', 'transitions', 'lease'],
            properties: {
              state: { type: 'string', enum: barrierStates },
              transitions: {
                type: 'array',
                description: 'Oldest first, the last 50',
                items: {
                  type: 'object',
                  required: ['state', 'at', 'detail'],
                  properties: { state: { type: 'string', enum: barrierStates }, at: { type: 'string', format: 'date-time' }, detail: { type: 'object', additionalProperties: true } },
                },
              },
              lease: {
                type: 'object',
                required: ['validUntil', 'renewedAt'],
                properties: {
                  validUntil: { type: ['string', 'null'], format: 'date-time', description: 'Besu time the last renewal holds until' },
                  renewedAt: { type: ['string', 'null'], format: 'date-time' },
                },
              },
            },
          },
          ...errors,
          503: problemResponse,
        },
      },
    },
    async () => {
      if (!barrier) throw new Problem(503, 'lease-guard-unconfigured', 'This backend runs without a lease guard (LEASE_GUARD=off)');
      const { rows } = await pool.query<{ state: BarrierState; created_at: Date; detail: Record<string, unknown> }>(
        'SELECT * FROM (SELECT state, detail, created_at, id FROM startup_barrier_transition ORDER BY id DESC LIMIT 50) t ORDER BY id',
      );
      const lease = (await pool.query<{ valid_until: Date; renewed_at: Date }>('SELECT valid_until, renewed_at FROM lease_renewal ORDER BY id DESC LIMIT 1')).rows[0];
      return {
        // The last saved transition, not the in-memory state: the two would differ between a save and its publication.
        state: rows.at(-1)?.state ?? 'RECONCILIATION_PENDING',
        transitions: rows.map((r) => ({ state: r.state, at: r.created_at.toISOString(), detail: r.detail })),
        lease: { validUntil: lease?.valid_until.toISOString() ?? null, renewedAt: lease?.renewed_at.toISOString() ?? null },
      };
    },
  );
}
