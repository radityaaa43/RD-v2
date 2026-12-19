// The Recovery Console (#106, spec §9.8, §9.2, §6.5, FR-14, AC-14.2, ADR-0013, ADR-0024) at S1: Bank BRI's backend on its
// own database and a scripted Paladin node. Every manual action is an Instruction a maker submits and a different checker
// approves; the Recovery Engine then acts from canonical state with the attempt's own Signing Identities only.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import type { PaladinAdapter } from '../src/paladin.ts';
import { recoveryEngine } from '../src/recovery.ts';
import { leaseGuardAddress, until } from './issuance-stacks.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';

const rd = `0x${'d1'.repeat(20)}`;
const minutes = (m: number) => m * 60_000;

interface AttemptView {
  id: string;
  status: string;
  stale: boolean;
  phase: string;
  locks: { lockId: string; amount: string; ownerOrganization: string }[];
}

describe('Recovery Console (bank)', { timeout: 30_000 }, () => {
  const ledger = new ScriptedLedger();
  const script: PaladinScript = { node: 'bri', blockHeight: 1, submitted: [] };
  const biScript: PaladinScript = { node: 'bi', blockHeight: 1 };
  let clock = new Date('2026-12-18T03:00:00Z');
  let node: PaladinAdapter;
  let biNode: PaladinAdapter;
  let stack: Awaited<ReturnType<typeof startStack>>;
  let fixture: ReturnType<typeof recoveryEngine>;
  let operator: Session;
  let approver: Session;
  let viewer: Session;
  let n = 0;

  beforeAll(async () => {
    node = scriptedPaladin(script, ledger);
    biNode = scriptedPaladin(biScript, ledger);
    stack = await startStack('bank', { paladin: node, now: () => clock }, { ledgerPollMs: 20 });
    await stack.app.ready();
    // The flows' own writer of attempts, never started: it only opens and tracks them, as a flow's forward steps do.
    fixture = recoveryEngine({ pool: stack.pool, paladin: node, now: () => clock, log: stack.app.log });
    [operator, approver, viewer] = await Promise.all([stack.signIn('bank.operator'), stack.signIn('bank.approver'), stack.signIn('bank.viewer')]);
    ledger.fund(rd, ledger.addressOf('bri', 'bri.rd.settlement'), 10_000n);
    ledger.fund(rd, ledger.addressOf('bi', 'bi.rd.treasury'), 10_000n);
  });
  afterAll(async () => stack?.stop());
  beforeEach(() => {
    clock = new Date('2026-12-18T03:00:00Z');
  });

  /** An attempt whose deadline passed a minute ago: inside the grace period, so automatic recovery has not started yet. */
  async function staleAttempt(owner: { node: PaladinAdapter; name: string; recorded: string } = { node, name: 'bri.rd.settlement', recorded: 'bri.rd.settlement' }) {
    const a = await fixture.open({
      operationType: 'test.flow',
      businessReference: `obligation-${++n}`,
      parties: ['bri', 'mandiri'],
      signingIdentities: ['bri.rd.settlement'],
      deadline: new Date(clock.getTime() - minutes(1)),
      dTradeMs: minutes(30),
    });
    const { lockId } = await owner.node.lockNoto(`${a.businessReference}/lock`, rd, owner.name, '1000');
    const prepared = await owner.node.prepareUnlock(`${a.businessReference}/prepare`, rd, owner.name, lockId, [{ to: 'mandiri.rd.settlement@mandiri', amount: '1000' }]);
    await fixture.track(a, { lock: { noto: rd, lockId, owner: owner.recorded, amount: '1000', cancelCall: owner.recorded.includes('@') ? undefined : prepared.cancelCall } });
    return a;
  }

  const attempts = async (session: Session = operator) => (await stack.app.inject({ method: 'GET', url: '/v1/settlement-attempts?limit=100', cookies: session.cookies })).json().items as AttemptView[];
  const attempt = (id: string, session: Session = operator) => stack.app.inject({ method: 'GET', url: `/v1/settlement-attempts/${id}`, cookies: session.cookies });
  const submit = (operation: string, payload: object, session: Session = operator) => stack.app.inject({ method: 'POST', url: '/v1/instructions', ...session, payload: { operation, payload } });
  const decide = (id: string, decision: 'approve' | 'reject', session: Session = approver) => stack.app.inject({ method: 'POST', url: `/v1/instructions/${id}/${decision}`, ...session });

  it('shows a stale lock with its canonical state; a Bank Operator asks for recovery, a Bank Approver approves, and the lock returns to its owner', async () => {
    const a = await staleAttempt();
    const before = BigInt(await node.notoBalance(rd, 'bri.rd.settlement'));

    expect((await attempts(viewer)).find((x) => x.id === a.id)).toMatchObject({ status: 'PENDING', phase: 'grace', stale: true, locks: [{ amount: '1000', ownerOrganization: 'bri' }] });
    expect((await attempt(a.id)).json()).toMatchObject({ id: a.id, canonical: { atom: 'NONE', action: { kind: 'prepare' } } });

    const made = await submit('settlement-attempt.recover', { attemptId: a.id });
    expect(made.statusCode).toBe(201);
    expect((await decide(made.json().id, 'approve', operator)).statusCode).toBe(403); // a maker never checks
    expect((await decide(made.json().id, 'approve')).statusCode).toBe(200);

    const ended = await until(async () => (await attempt(a.id)).json(), (x) => x.recoveries[0]?.outcome != null); // recorded once the pass ends
    expect(ended).toMatchObject({ status: 'CANCELLED', recoveries: [{ instructionId: made.json().id, outcome: 'cancelled' }] });
    expect(BigInt(await node.notoBalance(rd, 'bri.rd.settlement'))).toBe(before + 1000n);
    const audit = (await stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: viewer.cookies })).json().items as { action: string; target: string | null }[];
    expect(audit.map((e) => e.action)).toEqual(expect.arrayContaining(['submit-instruction', 'approve-instruction', 'manual-recovery']));
    expect(audit.find((e) => e.action === 'manual-recovery')?.target).toContain(made.json().id);
  });
  it('refuses a recovery inside the deadline, of an ended attempt, and a second request for the same attempt', async () => {
    const a = await staleAttempt();
    clock = new Date(clock.getTime() - minutes(2)); // before the deadline: the attempt may still execute
    expect((await submit('settlement-attempt.recover', { attemptId: a.id })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:attempt-executable' });

    clock = new Date('2026-12-18T03:00:00Z');
    const first = await submit('settlement-attempt.recover', { attemptId: a.id });
    expect(first.statusCode).toBe(201);
    expect((await submit('settlement-attempt.recover', { attemptId: a.id })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:recovery-requested' });
    await decide(first.json().id, 'approve');
    await until(async () => (await attempt(a.id)).json(), (x) => x.status === 'CANCELLED');
    expect((await submit('settlement-attempt.recover', { attemptId: a.id })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:attempt-ended' });
  });

  it("acts only within this Organization's authority: another Organization's lock waits for its owner and nothing is sent (AC-14.2)", async () => {
    const a = await staleAttempt({ node: biNode, name: 'bi.rd.treasury', recorded: 'bi.rd.treasury@bi' });
    expect((await attempt(a.id)).json()).toMatchObject({ locks: [{ ownerOrganization: 'bi' }], canonical: { action: { kind: 'await-party' } } });
    const sent = script.submitted!.length;

    const made = await submit('settlement-attempt.recover', { attemptId: a.id });
    await decide(made.json().id, 'approve');
    const after = await until(async () => (await attempt(a.id)).json(), (x) => x.recoveries[0]?.outcome != null);

    expect(after).toMatchObject({ status: 'PENDING', recoveries: [{ outcome: 'awaiting-party' }] });
    expect(script.submitted!.slice(sent)).toEqual([]); // no forced transfer, no forced burn
    expect(ledger.locks.get(after.locks[0].lockId)).toMatchObject({ active: true });
  });
  it('takes an incident through opened, investigated and resolved, each step approved and kept with its maker and checker', async () => {
    const a = await staleAttempt();
    await fixture.escalate(a, 'a test escalation');
    const incidents = async () => (await stack.app.inject({ method: 'GET', url: '/v1/incidents?limit=100', cookies: viewer.cookies })).json().items as { id: string; kind: string; status: string; detail: { businessReference?: string }; events: object[] }[];
    const incident = (await incidents()).find((x) => x.detail.businessReference === a.businessReference)!;
    expect(incident).toMatchObject({ kind: 'settlement-attempt-escalated', status: 'OPEN', events: [] });
    const step = (status: string, note: string, session = operator) => submit('incident.update', { incidentId: incident.id, status, note }, session);

    expect((await step('RESOLVED', 'skipped the investigation')).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:incident-out-of-order' });
    expect((await step('INVESTIGATING', 'an approver makes nothing', approver)).statusCode).toBe(403);
    const investigating = await step('INVESTIGATING', 'the lock is prepared to Bank Mandiri');
    expect((await decide(investigating.json().id, 'approve')).statusCode).toBe(200);
    expect((await incidents()).find((x) => x.id === incident.id)).toMatchObject({ status: 'INVESTIGATING' });

    // Resolved only once its cause is gone: the escalated attempt must end first, here through a manual recovery.
    expect((await step('RESOLVED', 'too early')).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:attempt-open' });
    const recovery = await submit('settlement-attempt.recover', { attemptId: a.id });
    await decide(recovery.json().id, 'approve');
    await until(async () => (await attempt(a.id)).json(), (x) => x.status === 'CANCELLED');
    const resolved = await step('RESOLVED', 'the lock returned to its owner');
    await decide(resolved.json().id, 'approve');

    expect((await incidents()).find((x) => x.id === incident.id)).toMatchObject({
      status: 'RESOLVED',
      events: [
        { status: 'INVESTIGATING', note: 'the lock is prepared to Bank Mandiri', instructionId: investigating.json().id, makerId: operator.user.id, checkerId: approver.user.id },
        { status: 'RESOLVED', note: 'the lock returned to its owner', instructionId: resolved.json().id, makerId: operator.user.id, checkerId: approver.user.id },
      ],
    });
    expect((await step('INVESTIGATING', 'reopened')).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:incident-out-of-order' });
  });

  it('offers no route that writes a Settlement Attempt or an incident, and no console action signs on the ledger (AC-14.2)', async () => {
    const doc = (await stack.app.inject({ method: 'GET', url: '/v1/openapi.json' })).json();
    const writes = Object.entries(doc.paths as Record<string, object>).flatMap(([path, item]) => Object.keys(item).filter((m) => m !== 'get').map((m) => `${m} ${path}`));
    expect(writes.filter((w) => /settlement-attempts|incidents/.test(w))).toEqual([]);
    // Read after the app has loaded every module: operations.ts reaches the flows through messaging.ts.
    const { operations } = await import('../src/operations.ts');
    for (const name of ['settlement-attempt.recover', 'incident.update'] as const) expect(operations[name]).toMatchObject({ signingIdentity: null });
  });
});

describe('Recovery Console (BI): an incident that raised a pause', { timeout: 30_000 }, () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  let policyAdmin: Session;

  beforeAll(async () => {
    stack = await startStack('bi');
    await stack.app.ready();
    [operator, approver, policyAdmin] = await Promise.all([stack.signIn('bi.operator'), stack.signIn('bi.approver'), stack.signIn('bi.policy-admin')]);
  });
  afterAll(async () => stack?.stop());

  const submit = (operation: string, payload: object, session: Session = operator) => stack.app.inject({ method: 'POST', url: '/v1/instructions', ...session, payload: { operation, payload } });
  const approve = (id: string) => stack.app.inject({ method: 'POST', url: `/v1/instructions/${id}/approve`, ...approver });
  /** A run of reconciliation as `record` writes it: one MISMATCH finding naming the incident, or none. */
  async function run(incidentId: string | null) {
    const { rows } = await stack.pool.query<{ id: string }>(`INSERT INTO reconciliation_run (organization_id, trigger) VALUES ('bi', 'INTERVAL') RETURNING id`);
    if (incidentId) {
      await stack.pool.query(`INSERT INTO reconciliation_finding (run_id, organization_id, scope, class, detail, incident_id) VALUES ($1, 'bi', 'RD_SUPPLY', 'MISMATCH', '{}', $2)`, [rows[0]!.id, incidentId]);
    }
  }

  it('is resolved only after a BI Approver approved the lift of its pause and reconciliation no longer finds the difference', async () => {
    // As reconciliation raises it: the incident and the conversion pause it sets.
    const { rows } = await stack.pool.query<{ id: string }>(`INSERT INTO incident (kind, key, detail) VALUES ('rd-supply-mismatch', 'since:start|RD_SUPPLY:5', '{}') RETURNING id`);
    const incidentId = rows[0]!.id;
    const paused = await stack.pool.query<{ id: string }>('INSERT INTO conversion_pause (paused, reason, incident_id) VALUES (true, $1, $2) RETURNING id', ['Unexplained RD supply difference', incidentId]);
    await run(incidentId);
    await approve((await submit('incident.update', { incidentId, status: 'INVESTIGATING', note: 'Mock RTGS shows 5 units more' })).json().id);
    const resolve = () => submit('incident.update', { incidentId, status: 'RESOLVED', note: 'explained' });

    expect((await resolve()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:pause-in-force' });
    const lift = await submit('rd.conversion-pause.lift', { reason: 'explained', pauseId: paused.rows[0]!.id }, policyAdmin);
    expect((await approve(lift.json().id)).statusCode).toBe(200);
    expect((await resolve()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:incident-still-found' });
    await run(null);
    const resolved = await resolve();
    expect(resolved.statusCode).toBe(201);
    expect((await approve(resolved.json().id)).statusCode).toBe(200);
    const incidents = (await stack.app.inject({ method: 'GET', url: '/v1/incidents?limit=100', cookies: policyAdmin.cookies })).json().items as { id: string; status: string }[];
    expect(incidents.find((i) => i.id === incidentId)).toMatchObject({ status: 'RESOLVED' });
  });
});

describe('Recovery Console (BI): a difference that recurs after its incident was resolved (C5)', { timeout: 30_000 }, () => {
  const ledger = new ScriptedLedger();
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let stack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  let policyAdmin: Session;
  let supervisor: Session;
  let noto: string;

  beforeAll(async () => {
    const registry = deployScriptedRegistry({ node: 'bi', blockHeight: 1 }, ledger, 'bi.asset.registrar');
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    const mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    stack = await startStack(
      'bi',
      { paladin: scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger), besu: scriptedBesu(ledger), ipfs: scriptedIpfs(), mockRtgs },
      // A settled attempt with an open lock is a MISMATCH at once, not UNKNOWN for the conversion settlement time limit.
      { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20, reconciliationIntervalMs: 50, conversionSettlementLimitMs: 1, notoBaseline: ledger.baseline, leaseGuardAddress },
    );
    await stack.app.ready();
    [operator, approver, policyAdmin, supervisor] = await Promise.all([stack.signIn('bi.operator'), stack.signIn('bi.approver'), stack.signIn('bi.policy-admin'), stack.signIn('bi.supervisor')]);
    const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
    const { id } = (await stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    ({ noto } = await until(async () => (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(), (i) => i.status === 'ACTIVE'));
  });
  afterAll(async () => {
    await stack?.stop();
    await rtgs?.stop();
  });

  interface Finding {
    scope: string;
    subject: string | null;
    class: string;
    incidentId: string | null;
  }
  const runs = async () => (await stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=5', cookies: supervisor.cookies })).json().items as { id: string; failure: string | null; findings: Finding[] }[];
  /** A run recorded after now that satisfies `done`. */
  const nextRun = async (done: (findings: Finding[]) => boolean) => {
    const before = new Set((await runs()).map((r) => r.id));
    const fresh = (rs: Awaited<ReturnType<typeof runs>>) => rs.find((r) => !before.has(r.id) && !r.failure && done(r.findings));
    return fresh(await until(runs, (rs) => !!fresh(rs)))!.findings;
  };
  const incidents = async () => (await stack.app.inject({ method: 'GET', url: '/v1/incidents?limit=100', cookies: supervisor.cookies })).json().items as { id: string; status: string }[];
  const submit = (operation: string, payload: object, session: Session = operator) => stack.app.inject({ method: 'POST', url: '/v1/instructions', ...session, payload: { operation, payload } });
  const approve = async (made: { statusCode: number; body: string; json(): { id: string } }) => {
    expect(made.statusCode, made.body).toBe(201);
    expect((await stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...approver })).statusCode).toBe(200);
  };
  const resolve = async (incidentId: string) => {
    await approve(await submit('incident.update', { incidentId, status: 'INVESTIGATING', note: 'looked into it' }));
    await approve(await submit('incident.update', { incidentId, status: 'RESOLVED', note: 'the difference is gone' }));
  };
  const pause = async () => (await stack.app.inject({ method: 'GET', url: '/v1/rd/conversion-pause', cookies: supervisor.cookies })).json() as { id: string; paused: boolean; incidentId: string | null };
  /**
   * Moves RD supply the way every RD conversion step does: holding the lock a reconciliation run takes exclusively while it
   * reads, so no run sees the supply before the change and the mirror after it (which would be a different difference).
   */
  async function betweenRuns(change: () => void) {
    // Read after the app has loaded every module: reconciliation.ts sits in an import cycle with the flows.
    const { conversionsLock } = await import('../src/reconciliation.ts');
    const client = await stack.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock_shared(hashtext($1))', [conversionsLock]);
      change();
      await client.query('SELECT pg_advisory_unlock_shared(hashtext($1))', [conversionsLock]);
    } finally {
      client.release();
    }
  }

  it('raises a new incident and the conversion pause again when the same RD difference recurs; the resolved one stays closed', async () => {
    const owner = ledger.addressOf('bri', 'bri.rd.settlement');
    const bypassed = 70_000_000n;
    const supplyMismatch = (fs: Finding[]) => fs.find((f) => f.scope === 'RD_SUPPLY' && f.class === 'MISMATCH');
    await betweenRuns(() => ledger.bypassMint(noto, owner, bypassed));
    const first = supplyMismatch(await nextRun((fs) => !!supplyMismatch(fs)))!.incidentId!;
    expect(await until(pause, (p) => p.paused)).toMatchObject({ incidentId: first });

    // The difference goes away, the pause is lifted under maker-checker, and the incident is resolved.
    const unmint = () => ledger.balances.get(noto)!.set(owner, ledger.balances.get(noto)!.get(owner)! - bypassed);
    await betweenRuns(unmint);
    await nextRun((fs) => !fs.some((f) => f.class === 'MISMATCH'));
    await approve(await submit('rd.conversion-pause.lift', { reason: 'explained', pauseId: (await pause()).id }, policyAdmin));
    await resolve(first);

    // The same difference again: a new incident that pauses, never the resolved one.
    await betweenRuns(() => ledger.bypassMint(noto, owner, bypassed));
    const second = supplyMismatch(await nextRun((fs) => !!supplyMismatch(fs)))!.incidentId!;
    expect(second).not.toBe(first);
    expect(await until(pause, (p) => p.paused)).toMatchObject({ incidentId: second });
    const all = await incidents();
    expect(all.find((i) => i.id === first)).toMatchObject({ status: 'RESOLVED' });
    expect(all.find((i) => i.id === second)).toMatchObject({ status: 'OPEN' });

    await betweenRuns(unmint); // leave the ledger clean for the next test
  });

  it('raises a new incident when a Settlement Attempt difference recurs after its incident was resolved; the resolved one stays closed', async () => {
    const fixture = recoveryEngine({ pool: stack.pool, log: stack.app.log });
    const a = await fixture.open({ operationType: 'test.flow', businessReference: 'recurring', parties: ['bi'], signingIdentities: ['bi.rd.treasury'], deadline: new Date() });
    const lockId = `0x${'cd'.repeat(32)}`;
    ledger.locks.set(lockId, { noto, owner: ledger.addressOf('bi', 'bi.rd.treasury'), amount: 1000n, spender: ledger.addressOf('bi', 'bi.rd.treasury'), recipients: [], active: true });
    await fixture.track(a, { lock: { noto, lockId, owner: 'bi.rd.treasury', amount: '1000' } });
    await fixture.mark(a, 'SETTLED'); // settled, yet its lock is still open on the ledger
    const attemptMismatch = (fs: Finding[]) => fs.find((f) => f.scope === 'SETTLEMENT_ATTEMPT' && f.subject === a.id && f.class === 'MISMATCH');

    const first = attemptMismatch(await nextRun((fs) => !!attemptMismatch(fs)))!.incidentId!;
    ledger.locks.get(lockId)!.active = false;
    await nextRun((fs) => !fs.some((f) => f.subject === a.id));
    await resolve(first);

    ledger.locks.get(lockId)!.active = true; // the very same difference again
    const second = attemptMismatch(await nextRun((fs) => !!attemptMismatch(fs)))!.incidentId!;
    expect(second).not.toBe(first);
    const all = await incidents();
    expect(all.find((i) => i.id === first)).toMatchObject({ status: 'RESOLVED' });
    expect(all.find((i) => i.id === second)).toMatchObject({ status: 'OPEN' });
    ledger.locks.get(lockId)!.active = false;
  });
});
