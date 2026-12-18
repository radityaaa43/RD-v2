// Fail-closed around a BI outage (#104, spec §9.6, T26-B at S1): BI's backend walks the startup barrier after its node
// returns, renews the lease only while it is READY, and its Recovery Engine holds new operations until then; recovery is
// never held. Scripted nodes on one shared ledger, the real Mock RTGS.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startupBarrier } from '../src/startup-barrier.ts';
import { leaseGuardAddress, startIssuanceStacks, until } from './issuance-stacks.ts';
import { scriptedPaladin, ScriptedLedger } from './scripted-paladin.ts';
import { startStack } from './stack.ts';

interface Barrier {
  state: string;
  transitions: { state: string; at: string; detail: Record<string, unknown> }[];
  lease: { validUntil: string | null; renewedAt: string | null };
}

describe('the startup barrier in BI’s backend', { timeout: 30_000 }, () => {
  let env: Awaited<ReturnType<typeof startIssuanceStacks>>;
  beforeAll(async () => {
    env = await startIssuanceStacks(undefined, {}, { leaseRenewMs: 60_000, leaseValidMs: 120_000 });
  });
  afterAll(async () => env?.stop());

  const barrier = async () => {
    const supervisor = await env.bi.stack.signIn('bi.supervisor');
    const res = await env.bi.stack.app.inject({ method: 'GET', url: '/v1/startup-barrier', cookies: supervisor.cookies });
    expect(res.statusCode).toBe(200);
    return res.json() as Barrier;
  };
  const barrierUntil = (state: string) => until(barrier, (b) => b.state === state);

  it('walks RECONCILIATION_PENDING, EVENT_CATCH_UP, STATE_RECONCILIATION to READY on start, and only then renews the lease', async () => {
    const ready = await barrierUntil('READY');
    expect(ready.transitions.map((t) => t.state)).toEqual(['RECONCILIATION_PENDING', 'EVENT_CATCH_UP', 'STATE_RECONCILIATION', 'READY']);
    const lease = await until(
      async () => env.ledger.leases.get(leaseGuardAddress),
      (l) => !!l,
    );
    expect(lease!.keeper).toBe(env.ledger.addressOf('bi', 'bi.lease.keeper'));
    expect(lease!.validUntil - Math.floor(Date.now() / 1000)).toBeGreaterThan(100);
    expect(Date.parse((await barrier()).lease.renewedAt!)).toBeGreaterThanOrEqual(Date.parse(ready.transitions.at(-1)!.at));
  });

  it('holds a new mint while BI’s node is down and while a delegated unlock is not applied, then mints it once at READY', async () => {
    await barrierUntil('READY');
    const mints = () => env.ledger.minters.get(env.hook)?.length ?? 0;
    const before = mints();
    const renewed = env.ledger.leases.get(leaseGuardAddress)!.validUntil;

    env.biScript.down = true;
    await barrierUntil('RECONCILIATION_PENDING');
    // An atom executed on Besu during the outage: the mirror still holds its lock as delegated, Noto no longer has it.
    const hook = env.ledger.hooks.get(env.hook)!;
    hook.delegated.push('0x' + 'ab'.repeat(32));

    const requestId = await env.requestIssuance('500000000');
    await env.bri.deliver();
    env.biScript.down = false;
    await env.bi.process();
    await barrierUntil('EVENT_CATCH_UP');

    const held = await env.biUntil(requestId, (c) => c.status === 'MINT_PENDING' && !!c.failure?.includes('startup barrier'));
    expect(held.failure).toContain('startup barrier');
    expect(mints()).toBe(before);
    expect(env.ledger.leases.get(leaseGuardAddress)!.validUntil).toBe(renewed);

    // The callback backlog is applied: the barrier opens only after the mirror is reconciled.
    hook.delegated.pop();
    const ready = await barrierUntil('READY');
    expect(ready.transitions.slice(-4).map((t) => t.state)).toEqual(['RECONCILIATION_PENDING', 'EVENT_CATCH_UP', 'STATE_RECONCILIATION', 'READY']);
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(mints()).toBe(before + 1);
  });

  it('shows the state of its last saved transition: the state and the transitions come from one read', async () => {
    await barrierUntil('READY');
    // A transition saved but not yet published in memory, as when the route reads between the two.
    const { rows } = await env.bi.stack.pool.query<{ id: string }>(
      `INSERT INTO startup_barrier_transition (state, detail) VALUES ('RECONCILIATION_PENDING', '{"reason": "saved, not yet published"}') RETURNING id`,
    );
    try {
      const shown = await barrier();
      expect(shown.state).toBe(shown.transitions.at(-1)!.state);
    } finally {
      await env.bi.stack.pool.query('DELETE FROM startup_barrier_transition WHERE id = $1', [rows[0]!.id]);
    }
  });
});

describe('the lease renewal condition (spec §9.6)', { timeout: 30_000 }, () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(async () => stack?.stop());

  const guard = `0x${'1e'.repeat(20)}`;
  const run = (ageMs: number) => stack.pool.query("INSERT INTO reconciliation_run (organization_id, trigger, started_at) VALUES ('bi', 'INTERVAL', $1)", [new Date(Date.now() - ageMs)]);

  async function walk(reconcile?: () => Promise<boolean>) {
    const ledger = new ScriptedLedger();
    const barrier = startupBarrier({ pool: stack.pool, paladin: scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger), leaseGuard: guard, pollMs: 10, renewMs: 0, validMs: 60_000, reconcile, log: stack.app.log });
    barrier.start();
    await new Promise((r) => setTimeout(r, 300));
    return { barrier, ledger };
  }

  it('renews only on a clean reconciliation run within the lease period, never on a stale one', async () => {
    await run(120_000);
    const { barrier, ledger } = await walk(async () => true);
    expect(barrier.state()).toBe('READY');
    expect(ledger.leases.get(guard)).toBeUndefined(); // the last clean run is older than the lease: a stalled reconciler
    await run(0);
    await until(async () => ledger.leases.get(guard), (l) => !!l);
    await barrier.stop();
  });

  it('treats a missing reconciler as not clean: never READY, never renewed', async () => {
    await run(0);
    const { barrier, ledger } = await walk();
    expect(barrier.state()).toBe('STATE_RECONCILIATION');
    expect(ledger.leases.get(guard)).toBeUndefined();
    await barrier.stop();
  });
});
