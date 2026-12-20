// Full reconciliation and mirror correction (#105, spec §9.5, §9.7, AC-14.1, AC-14.3, ADR-0013, ADR-0024) at S1: BI's and
// Bank BRI's backends, the real Mock RTGS, and scripted Paladin nodes on one shared ledger that keeps the RD core hook's
// mirror apart from canonical Noto. A failed `handleDelegateUnlock` callback is final: the mirror keeps a delegated lock
// Noto has already spent, which holds the instance in reconciliation until a mirror correction under maker-checker.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from './peer-stack.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger } from './scripted-paladin.ts';
import type { Session } from './stack.ts';
import { hookContracts } from './issuance-stacks.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';

const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
const minutes = (n: number) => n * 60_000;

interface Finding {
  scope: string;
  subject: string | null;
  class: 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
  detail: Record<string, unknown>;
  incidentId: string | null;
}
interface Run {
  id: string;
  trigger: string;
  failure: string | null;
  findings: Finding[];
}
interface Correction {
  instructionId: string;
  seriesCode: string;
  status: 'PENDING' | 'APPLIED' | 'FAILED';
  failure: string | null;
  ledger: { transactionHash: string; events: { address: string; name: string | null }[] } | null;
  rerunId: string | null;
  makerId: string;
  checkerId: string | null;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
    value = await read();
  }
  if (!done(value)) throw new Error(`never reached the expected state; last ${JSON.stringify(value).slice(0, 3000)}`);
  return value;
}

describe('mirror correction after a failed callback', { timeout: 30_000 }, () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const ledger = new ScriptedLedger();
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let mockRtgs: MockRtgsAdapter;
  let bi: Awaited<ReturnType<typeof startPeerStack>>;
  let bri: Awaited<ReturnType<typeof startPeerStack>>;
  let supervisor: Session;
  let policyAdmin: Session;
  let biOperator: Session;
  let biApprover: Session;
  let hook: string;
  let noto: string;
  const lockId = `0x${'ab'.repeat(32)}`;
  const locked = 300_000_000n;

  beforeAll(async () => {
    const registry = deployScriptedRegistry({ node: 'bi', blockHeight: 1 }, ledger, 'bi.asset.registrar');
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    const polling = { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20, reconciliationIntervalMs: 50 };
    [bi, bri] = await Promise.all([
      startPeerStack('bi', biCreds, { paladin: scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger), besu: scriptedBesu(ledger), ipfs: scriptedIpfs(), mockRtgs }, { ...polling, notoBaseline: ledger.baseline, ...hookContracts }),
      startPeerStack('bank', briCreds, { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, ledger) }, polling),
    ]);
    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    let briOperator: Session, briApprover: Session;
    [supervisor, policyAdmin, biOperator, biApprover, briOperator, briApprover] = await Promise.all([
      bi.stack.signIn('bi.supervisor'),
      bi.stack.signIn('bi.policy-admin'),
      bi.stack.signIn('bi.operator'),
      bi.stack.signIn('bi.approver'),
      bri.stack.signIn('bank.operator'),
      bri.stack.signIn('bank.approver'),
    ]);
    const { id } = (await bi.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...biOperator, payload: { terms: rdTerms } })).json();
    await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...biOperator });
    await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...biApprover });
    ({ hook, noto } = await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE',
    ));
    // RD is issued only to an eligible Wallet.
    expect(await approvedRdPolicyChange(bi.stack.app, policyAdmin, biApprover, { change: 'eligibility', organizationId: 'bri', wallet: 'bri.rd.settlement', eligible: true })).not.toBeNull();
    // BRI holds 100,000 RD.
    const made = await bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount: '1000000000' } } });
    await bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
    await bri.deliver();
    await bi.process();
    await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=10', cookies: biOperator.cookies })).json().items as { status: string }[],
      (cs) => cs.some((c) => c.status === 'ISSUED'),
    );
  });
  afterAll(async () => {
    clock.offsetMs = 0;
    await Promise.all([bi?.stop(), bri?.stop()]);
    await rtgs?.stop();
  });

  const runs = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=20', cookies: supervisor.cookies })).json().items as Run[];
  /** A run recorded after now that satisfies `done`. */
  const nextRun = async (done: (r: Run) => boolean) => {
    const before = new Set((await runs()).map((r) => r.id));
    return (await until(runs, (rs) => rs.some((r) => !before.has(r.id) && done(r)))).find((r) => !before.has(r.id) && done(r))!;
  };
  const pause = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/rd/conversion-pause', cookies: supervisor.cookies })).json();
  const plan = (session: Session = biOperator) => bi.stack.app.inject({ method: 'GET', url: '/v1/mirror-corrections/plan?seriesCode=RD', cookies: session.cookies });
  const corrections = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/mirror-corrections', cookies: supervisor.cookies })).json() as Correction[];
  const ask = (payload: object) => bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...biOperator, payload: { operation: 'mirror.correction', payload } });

  it('holds an unapplied unlock as UNKNOWN within the conversion settlement time limit, then raises an incident and the conversion pause', async () => {
    const settlement = ledger.addressOf('bri', 'bri.rd.settlement');
    const treasury = ledger.addressOf('bi', 'bi.rd.treasury');
    // BRI's lock, delegated to BI and spent by it to the Treasury Wallet; the hook's callback fails, which is final.
    ledger.balances.get(noto)!.set(settlement, 1_000_000_000n - locked);
    ledger.locks.set(lockId, { noto, owner: settlement, amount: locked, spender: treasury, recipients: [{ to: treasury, amount: locked }], active: true });
    ledger.hooks.get(hook)!.delegated.push(lockId);
    ledger.callbacksFail = true;
    ledger.unlock(lockId, 'spend');
    ledger.callbacksFail = false;

    const pending = await nextRun((r) => r.findings.some((f) => f.scope === 'RD_MIRROR'));
    expect(pending.findings.filter((f) => f.scope === 'RD_MIRROR')).toEqual([expect.objectContaining({ scope: 'RD_MIRROR', subject: 'RD', class: 'UNKNOWN', incidentId: null, detail: expect.objectContaining({ unappliedUnlocks: [lockId] }) })]);

    clock.offsetMs = minutes(16); // the callback can no longer land
    const failed = await nextRun((r) => r.findings.some((f) => f.class === 'MISMATCH'));
    const mirror = failed.findings.find((f) => f.scope === 'RD_MIRROR')!;
    expect(mirror).toMatchObject({ class: 'MISMATCH', detail: { unappliedUnlocks: [lockId] } });
    expect(mirror.incidentId).not.toBeNull();
    expect(await until(pause, (p) => p.paused && p.appliedOnLedger)).toMatchObject({ incidentId: mirror.incidentId });
  });

  it('plans the exact correction from canonical Noto: drop the ended lock, credit what the mirror never received', async () => {
    expect((await plan(policyAdmin)).statusCode).toBe(403);
    const res = await plan();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ settledLocks: [lockId], adjustments: [{ wallet: ledger.addressOf('bi', 'bi.rd.treasury'), amount: String(locked), organizationId: 'bi', walletId: 'bi.rd.treasury' }] });
  });

  it('serves per-owner figures only to the BI Supervisor and to the BI Approver on the pending item it decides (spec §8.4, AC-15.1)', async () => {
    const treasury = ledger.addressOf('bi', 'bi.rd.treasury');
    const read = async (session: Session, url: string) => (await bi.stack.app.inject({ method: 'GET', url, cookies: session.cookies })).json();
    const mirrorFinding = async (session: Session) => ((await read(session, '/v1/reconciliation/runs?limit=1')).items as Run[])[0]!.findings.find((f) => f.scope === 'RD_MIRROR')!;
    // Reconciliation: the Supervisor sees each differing owner; Operator and Approver the Asset Instance totals; the Policy Administrator no detail.
    expect((await mirrorFinding(supervisor)).detail).toHaveProperty('owners');
    for (const session of [biOperator, biApprover]) {
      const { detail } = await mirrorFinding(session);
      expect(detail).not.toHaveProperty('owners');
      expect(detail).toMatchObject({ canonical: expect.any(String), mirror: expect.any(String), ownersDiffering: expect.any(Number) });
    }
    expect(await mirrorFinding(policyAdmin)).toMatchObject({ scope: 'RD_MIRROR', class: 'MISMATCH', detail: {} });
    expect(Object.keys((await mirrorFinding(policyAdmin)).detail)).toEqual([]);
    // The plan is the maker's: the Approver decides the request, never reads the plan.
    expect((await plan(biApprover)).statusCode).toBe(403);

    const { settledLocks } = (await plan()).json();
    const made = await ask({ seriesCode: 'RD', settledLocks, adjustments: [{ wallet: treasury, amount: String(locked) }], reason: 'Callback failed' });
    expect(made.statusCode).toBe(201);
    const masked = { settledLocks, adjustments: [], walletsAdjusted: 1, netAdjustment: String(locked) };
    const named = { settledLocks, adjustments: [{ wallet: treasury, amount: String(locked), organizationId: 'bi', walletId: 'bi.rd.treasury' }] };
    const requested = async (session: Session) => ((await read(session, '/v1/mirror-corrections')) as (Correction & { correction: object })[]).find((c) => c.instructionId === made.json().id);
    expect(await requested(biApprover)).toMatchObject({ status: 'REQUESTED', seriesCode: 'RD', correction: named });
    expect(await requested(supervisor)).toMatchObject({ status: 'REQUESTED', correction: named });
    expect((await requested(biOperator))!.correction).toEqual(masked);
    // The Instruction itself: whole for the Approver while pending and for the Supervisor; totals for everyone else.
    const instruction = (session: Session) => read(session, `/v1/instructions/${made.json().id}`);
    expect((await instruction(biApprover)).payload.adjustments).toEqual([{ wallet: treasury, amount: String(locked) }]);
    expect((await instruction(supervisor)).payload.adjustments).toEqual([{ wallet: treasury, amount: String(locked) }]);
    for (const session of [biOperator, policyAdmin]) expect((await instruction(session)).payload).toMatchObject({ seriesCode: 'RD', ...masked });

    // Once decided, the Approver sees the totals only.
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/reject`, ...biApprover })).statusCode).toBe(200);
    expect((await instruction(biApprover)).payload).toMatchObject(masked);
    expect(await requested(biApprover)).toBeUndefined();
  });

  it('corrects the mirror only under maker-checker, from the recovery identity, without changing Noto; reconciliation reruns clean (AC-14.3)', async () => {
    const { settledLocks, adjustments } = (await plan()).json() as { settledLocks: string[]; adjustments: { wallet: string; amount: string }[] };
    const correction = { settledLocks, adjustments: adjustments.map(({ wallet, amount }) => ({ wallet, amount })) };
    const balancesBefore = new Map(ledger.balances.get(noto));
    expect((await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'mirror.correction', payload: { seriesCode: 'RD', ...correction, reason: 'Callback failed' } } })).statusCode).toBe(403);
    const made = await ask({ seriesCode: 'RD', ...correction, reason: 'Callback failed' });
    expect(made.statusCode).toBe(201);
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biOperator })).statusCode).toBe(403);
    expect(ledger.hooks.get(hook)!.delegated).toEqual([lockId]); // nothing before approval
    const approved = await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', from: 'bi.recovery', method: 'correctMirror' });

    const [applied] = await until(corrections, (cs) => cs[0]?.status === 'APPLIED' && !!cs[0].rerunId);
    expect(applied).toMatchObject({ instructionId: made.json().id, seriesCode: 'RD', failure: null });
    // Attributed to the contract that emitted it (T34-B).
    expect(applied!.ledger!.events).toEqual([{ address: hook, name: 'MirrorCorrected' }]);
    // Noto ownership and supply are unchanged; the mirror equals them again and holds no delegated lock.
    expect(ledger.balances.get(noto)).toEqual(balancesBefore);
    const h = ledger.hooks.get(hook)!;
    expect(h.delegated).toEqual([]);
    for (const [owner, amount] of balancesBefore) expect(h.mirror.get(owner) ?? 0n).toBe(amount);

    const rerun = (await runs()).find((r) => r.id === applied!.rerunId)!;
    expect(rerun).toMatchObject({ trigger: 'CORRECTION', failure: null, findings: [] });
    expect((await plan()).json()).toMatchObject({ type: expect.stringContaining('nothing-to-correct') });

    // The pause stays until a lift names it.
    const { id: pauseId } = await pause();
    const lift = await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Mirror corrected', pauseId } } });
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${lift.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    expect(await until(pause, (p) => !p.paused && p.appliedOnLedger)).toMatchObject({ paused: false });
  });

  it('refuses a correction that no longer matches canonical Noto, and one outside reconciliation or a pause', async () => {
    const treasury = ledger.addressOf('bi', 'bi.rd.treasury');
    // Nothing differs and no pause is in force: the correction is refused when applied, and nothing changes.
    const made = await ask({ seriesCode: 'RD', settledLocks: [], adjustments: [{ wallet: treasury, amount: '1' }], reason: 'Wrong' });
    expect(made.statusCode).toBe(201);
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    const [failed] = await until(corrections, (cs) => cs[0]?.instructionId === made.json().id && cs[0]?.status === 'FAILED');
    expect(failed!.failure).toMatch(/correction-stale|nothing-to-correct/);
    expect(ledger.hooks.get(hook)!.mirror.get(treasury)).toBe(locked);
  });

  it('never corrects a COMPROMISED instance, which reconciliation reports for evidence only and never reopens', async () => {
    await bi.stack.pool.query(`UPDATE asset_instance SET status = 'COMPROMISED' WHERE series_code = 'RD'`);
    try {
      const mirror = ledger.hooks.get(hook)!.mirror;
      const settlement = ledger.addressOf('bri', 'bri.rd.settlement');
      mirror.set(settlement, mirror.get(settlement)! - 10_000n); // the mirror lost a holding
      const evidence = await nextRun((r) => r.findings.some((f) => f.scope === 'RD_MIRROR'));
      expect(evidence.findings.find((f) => f.scope === 'RD_MIRROR')).toMatchObject({ class: 'MISMATCH', detail: { evidence: true } });
      expect((await plan()).statusCode).toBe(409);
      expect((await ask({ seriesCode: 'RD', settledLocks: [], adjustments: [{ wallet: ledger.addressOf('bri', 'bri.rd.settlement'), amount: '10000' }], reason: 'x' })).statusCode).toBe(409);
      const { rows } = await bi.stack.pool.query(`SELECT status FROM asset_instance WHERE series_code = 'RD'`);
      expect(rows[0].status).toBe('COMPROMISED');
      expect(evidence.findings.every((f) => f.incidentId === null || f.detail.evidence === true)).toBe(true);
      expect((await pause()).paused).toBe(false);
      mirror.set(settlement, mirror.get(settlement)! + 10_000n);
    } finally {
      await bi.stack.pool.query(`UPDATE asset_instance SET status = 'ACTIVE' WHERE series_code = 'RD'`);
    }
  });
});
