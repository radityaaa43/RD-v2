// RD supply reconciliation and the conversion pause (#81, spec §5.4, §9.5, AC-14.1 for RD, AC-13.1 conversion pause part,
// T7 (c)) at S1: BI's and Bank BRI's backends, the real Mock RTGS, and scripted Paladin nodes on one shared ledger that
// enforces the RD core hook and keeps its mirror apart from canonical Noto.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from './peer-stack.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';
import { hookContracts } from './issuance-stacks.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import { inFlightExplains } from '../src/reconciliation.ts';

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};
const minutes = (n: number) => n * 60_000;

type PeerStack = Awaited<ReturnType<typeof startPeerStack>>;

interface Finding {
  organizationId: string;
  scope: 'RD_SUPPLY' | 'RD_MIRROR';
  subject: string | null;
  class: 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
  detail: Record<string, unknown>;
  incidentId: string | null;
}
interface Run {
  id: string;
  organizationId: string;
  trigger: 'RESTART' | 'INTERVAL';
  checkpointBlock: number | null;
  t: string | null;
  s: string | null;
  iP: string | null;
  rP: string | null;
  failure: string | null;
  startedAt: string;
  findings: Finding[];
}
interface Pause {
  id: string | null;
  paused: boolean;
  reason: string | null;
  incidentId: string | null;
  appliedOnLedger: boolean;
  inForce: { id: string }[];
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

async function rtgsService() {
  const rtgs = await startMockRtgs();
  await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
  return { rtgs, adapter: mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken) };
}

describe('what explains a supply difference', () => {
  it('counts in-flight mints and burns together: a mint and a burn landed at once explain burn − mint (C3)', () => {
    expect(inFlightExplains(-200n, [300n], [100n])).toBe(true);
    expect(inFlightExplains(-300n, [300n], [100n])).toBe(true);
    expect(inFlightExplains(100n, [300n], [100n])).toBe(true);
    expect(inFlightExplains(-250n, [300n], [100n])).toBe(false);
    expect(inFlightExplains(-300n, [], [])).toBe(false);
  });
});

describe('reconciliation on backend restart', { timeout: 30_000 }, () => {
  it('runs once when the backend starts, before its interval, and finds nothing on an empty ledger', async () => {
    const { rtgs, adapter } = await rtgsService();
    const stack = await startStack('bi', { paladin: scriptedPaladin({ node: 'bi', blockHeight: 7 }), mockRtgs: adapter }, { reconciliationIntervalMs: minutes(60) });
    try {
      await stack.app.ready();
      const supervisor = await stack.signIn('bi.supervisor');
      const runs = await until(
        async () => (await stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs', cookies: supervisor.cookies })).json().items as Run[],
        (items) => items?.length > 0,
      );
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ organizationId: 'bi', trigger: 'RESTART', checkpointBlock: 7, t: '0', s: '0', iP: '0', rP: '0', failure: null, findings: [] });
    } finally {
      await stack.stop();
      await rtgs.stop();
    }
  });
});

describe('RD supply reconciliation and the conversion pause', { timeout: 30_000 }, () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const ledger = new ScriptedLedger();
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let mockRtgs: MockRtgsAdapter;
  let bi: PeerStack;
  let bri: PeerStack;
  let supervisor: Session;
  let policyAdmin: Session;
  let biOperator: Session;
  let biApprover: Session;
  let briOperator: Session;
  let briApprover: Session;
  let hook: string;
  let noto: string;
  /** While set, BI's reconciliation runs wait in their mirror read, after their clock read: `reached` tells one arrived. */
  let holdMirror: { reached: () => void; release: Promise<void> } | undefined;

  beforeAll(async () => {
    const scripted = scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger);
    const biPaladin: typeof scripted = {
      ...scripted,
      async hookMirror(...args) {
        holdMirror?.reached();
        await holdMirror?.release;
        return scripted.hookMirror(...args);
      },
    };
    const registry = deployScriptedRegistry({ node: 'bi', blockHeight: 1 }, ledger, 'bi.asset.registrar');
    ({ rtgs, adapter: mockRtgs } = await rtgsService());
    const polling = { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20, reconciliationIntervalMs: 50 };
    [bi, bri] = await Promise.all([
      startPeerStack('bi', biCreds, { paladin: biPaladin, besu: scriptedBesu(ledger), ipfs: scriptedIpfs(), mockRtgs }, { ...polling, notoBaseline: ledger.baseline, ...hookContracts }),
      startPeerStack('bank', briCreds, { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, ledger) }, polling),
    ]);
    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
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
    const instance = await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE',
    );
    hook = instance.hook;
    noto = instance.noto;
    // RD is issued only to an eligible Wallet.
    expect(await approvedRdPolicyChange(bi.stack.app, policyAdmin, biApprover, { change: 'eligibility', organizationId: 'bri', wallet: 'bri.rd.settlement', eligible: true })).not.toBeNull();
  });
  afterAll(async () => {
    clock.offsetMs = 0;
    await Promise.all([bi?.stop(), bri?.stop()]);
    await rtgs?.stop();
  });

  const runs = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=5', cookies: supervisor.cookies })).json().items as Run[];
  /** The first run that starts after now and satisfies `done`. */
  const nextRun = async (done: (r: Run) => boolean = () => true) => {
    const after = new Date().toISOString(); // runs are stamped by the database clock, which the test clock does not move
    return (await until(runs, (rs) => rs.some((r) => r.startedAt > after && done(r)))).find((r) => r.startedAt > after && done(r))!;
  };
  const pause = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/rd/conversion-pause', cookies: supervisor.cookies })).json() as Pause;
  const atBi = async (requestId: string) =>
    ((await bi.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=100', cookies: biOperator.cookies })).json().items as { id: string; requestId: string; status: string; failure: string | null; conversionReference: string; overdueAt: string | null; attempt?: { status: string } | null }[]).find(
      (c) => c.requestId === requestId,
    );
  /** A Bank Operator requests RD Issuance, a Bank Approver approves it and BI receives it; returns the requestId. */
  const requestIssuance = async (amount: string) => {
    const made = await bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount } } });
    await bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
    await bri.deliver();
    await bi.process();
    return made.json().id as string;
  };
  const technical = async () => (await mockRtgs.accounts()).find((a) => a.id === 'bi.rd.technical')!.balance;

  it('evaluates T = S + I_p + R_p on its interval; a consistent ledger has no finding', async () => {
    const requestId = await requestIssuance('1000000000');
    await until(() => atBi(requestId), (c) => c?.status === 'ISSUED');

    const run = await nextRun();
    expect(run).toMatchObject({ trigger: 'INTERVAL', t: '1000000000', s: '1000000000', iP: '0', rP: '0', failure: null, findings: [] });
    expect(run.checkpointBlock).toEqual(expect.any(Number));
  });

  it('holds a funded issuance whose mint is not final as EXPECTED within the conversion settlement time limit, OVERDUE after it', async () => {
    ledger.hooks.get(hook)!.conversionPaused = true; // the mint cannot land: the debit stays pending
    const requestId = await requestIssuance('2000000000');
    const pending = (await until(() => atBi(requestId), (c) => c?.status === 'MINT_PENDING' && !!c.failure))!;
    expect(pending.failure).toMatch(/ConversionPaused/);

    const expected = await nextRun((r) => r.findings.length > 0);
    expect(expected).toMatchObject({ t: await technical(), s: '1000000000', iP: '2000000000', rP: '0' });
    expect(expected.findings).toEqual([
      expect.objectContaining({ organizationId: 'bri', scope: 'RD_SUPPLY', subject: pending.conversionReference, class: 'EXPECTED', incidentId: null }),
    ]);

    // A run that read the clock before it moves is recorded after: dated by its start, it is not taken for a run after the move.
    let release = () => {};
    await new Promise<void>((reached) => (holdMirror = { reached, release: new Promise((r) => (release = r)) }));
    clock.offsetMs = minutes(16); // past the 15-minute default
    const overdueRun = nextRun((r) => r.findings.length > 0);
    holdMirror = undefined;
    release();
    const overdue = await overdueRun;
    expect(overdue.findings).toEqual([expect.objectContaining({ subject: pending.conversionReference, class: 'OVERDUE', incidentId: null })]);
    await until(() => atBi(requestId), (c) => !!c?.overdueAt); // the saga escalates it on its own poll, not the run's
    clock.offsetMs = 0;
    expect((await pause()).paused).toBe(false); // explained differences never pause conversions

    // An overdue issuance may be compensated (#80): the void before the reversal, each under maker-checker. The pause
    // holds its mint meanwhile; once voided, the mint can never land.
    const compensate = async (operation: 'rd.issuance.void' | 'rd.issuance.reversal') => {
      const made = await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...biOperator, payload: { operation, payload: { conversionId: pending.id } } });
      expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    };
    await compensate('rd.issuance.void');
    await until(() => atBi(requestId), (c) => c?.status === 'VOIDED');
    expect((await nextRun()).findings).toEqual([expect.objectContaining({ subject: pending.conversionReference, class: 'EXPECTED' })]); // the debit stands until reversed
    await compensate('rd.issuance.reversal');
    await until(() => atBi(requestId), (c) => c?.status === 'COMPENSATED');
    ledger.hooks.get(hook)!.conversionPaused = false;
    expect(await nextRun()).toMatchObject({ t: '1000000000', s: '1000000000', iP: '0', findings: [] });
  });

  it('holds a difference as UNKNOWN while the canonical evidence of a landed mint is not yet indexed (AC-14.1)', async () => {
    ledger.indexing = false; // the mint lands, but no confirmed block shows its event yet
    const minted = ledger.transfers.length;
    const requestId = await requestIssuance('300000000');
    await until(async () => ledger.transfers.length, (n) => n > minted);
    expect((await atBi(requestId))!.status).toBe('MINT_PENDING');

    const unknown = await nextRun((r) => r.findings.some((f) => f.class === 'UNKNOWN'));
    expect(unknown.findings).toEqual([expect.objectContaining({ scope: 'RD_SUPPLY', class: 'UNKNOWN', incidentId: null })]);
    expect((await pause()).paused).toBe(false);

    ledger.indexing = true;
    await until(() => atBi(requestId), (c) => c?.status === 'ISSUED');
    expect((await nextRun()).findings).toEqual([]);
  });

  it('holds a mirror difference as UNKNOWN when canonical Noto moved between its two reads, as a DvP leg settling mid-run does', async () => {
    let release = () => {};
    await new Promise<void>((reached) => (holdMirror = { reached, release: new Promise((r) => (release = r)) }));
    // The held run may have started before the hold was set, so it is known by not being recorded yet: runs never overlap,
    // so the first run recorded after the release is the held one. Its start time says nothing.
    const recent = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=100', cookies: supervisor.cookies })).json().items as Run[];
    const before = new Set((await recent()).map((r) => r.id));
    // The held run has read canonical Noto; now RD moves between two Wallets, on Noto and in the mirror together.
    const [from, to, amount] = [ledger.addressOf('bri', 'bri.rd.settlement'), ledger.addressOf('bi', 'bi.rd.treasury'), 100000000n];
    const [balances, mirror] = [ledger.balances.get(noto)!, ledger.hooks.get(hook)!.mirror];
    for (const book of [balances, mirror]) {
      book.set(from, book.get(from)! - amount);
      book.set(to, (book.get(to) ?? 0n) + amount);
    }
    holdMirror = undefined;
    release();

    const recorded = (await until(recent, (rs) => rs.some((r) => !before.has(r.id)))).filter((r) => !before.has(r.id));
    const held = recorded.at(-1)!; // newest first: the earliest new run
    expect(held.findings).toEqual([expect.objectContaining({ scope: 'RD_MIRROR', class: 'UNKNOWN', incidentId: null })]);
    expect((await pause()).paused).toBe(false);
    expect((await nextRun()).findings).toEqual([]);
  });

  it('lets a BI Policy Administrator set the pause; it blocks new RD Issuance and is lifted only under maker-checker (AC-13.1)', async () => {
    const byOperator = await bi.stack.app.inject({ method: 'POST', url: '/v1/rd/conversion-pause', ...biOperator, payload: { reason: 'Supply check' } });
    expect(byOperator.statusCode).toBe(403);
    const set = await bi.stack.app.inject({ method: 'POST', url: '/v1/rd/conversion-pause', ...policyAdmin, payload: { reason: 'Supply check' } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ paused: true, reason: 'Supply check', incidentId: null });
    expect((await bi.stack.app.inject({ method: 'POST', url: '/v1/rd/conversion-pause', ...policyAdmin, payload: { reason: 'Again' } })).statusCode).toBe(409);
    await until(pause, (p) => p.appliedOnLedger);
    expect(ledger.hooks.get(hook)!.conversionPaused).toBe(true);

    const requestId = await requestIssuance('400000000');
    const refused = (await until(() => atBi(requestId), (c) => c?.status === 'REJECTED'))!;
    expect(refused.failure).toMatch(/paused/);
    expect(await mockRtgs.find('debit', refused.conversionReference)).toBeNull();

    const pauseId = (await pause()).id;
    const lift = await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Checked', pauseId } } });
    expect(lift.statusCode).toBe(201);
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${lift.json().id}/approve`, ...policyAdmin })).statusCode).toBe(403);
    expect((await pause()).paused).toBe(true);
    const approved = await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${lift.json().id}/approve`, ...biApprover });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', from: 'bi.policy.admin', method: 'setConversionPaused' });
    await until(pause, (p) => !p.paused && p.appliedOnLedger);
    expect(ledger.hooks.get(hook)!.conversionPaused).toBe(false);
    // Checkpoint 2 (contracts #5): each is the hook's next policy version, in the RD policy audit trail (spec §6.2).
    const versions = (await bi.stack.app.inject({ method: 'GET', url: '/v1/rd/policy/versions?limit=2', ...policyAdmin })).json().items;
    expect(versions.map((v: { version: number; change: object }) => [v.version, v.change])).toEqual([
      [ledger.hooks.get(hook)!.policyVersion, { change: 'conversion-pause', paused: false }],
      [ledger.hooks.get(hook)!.policyVersion! - 1, { change: 'conversion-pause', paused: true }],
    ]);

    // Lifting a pause that is not in force has no effect and is refused.
    const again = await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Twice', pauseId } } });
    expect(again.statusCode).toBe(409);
  });

  it("a BI Policy Administrator's pause outlives the lift of an incident's pause, and the other way round", async () => {
    const lift = async (pauseId: string) => {
      const made = await bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Checked', pauseId } } });
      expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    };
    for (const order of ['incident first', 'administrator first']) {
      const { rows } = await bi.stack.pool.query<{ id: string }>(
        `WITH i AS (INSERT INTO incident (kind, key, detail) VALUES ('rd-supply-mismatch', $1, '{}') RETURNING id)
         INSERT INTO conversion_pause (paused, reason, incident_id) SELECT true, 'Difference', id FROM i RETURNING id`,
        [order],
      );
      // An incident's pause in force does not keep a BI Policy Administrator from setting their own.
      const set = await bi.stack.app.inject({ method: 'POST', url: '/v1/rd/conversion-pause', ...policyAdmin, payload: { reason: 'Supply check' } });
      expect(set.statusCode).toBe(200);
      const both = await until(pause, (p) => p.id === set.json().id && p.appliedOnLedger);
      expect(both.inForce.map((p) => p.id)).toEqual([set.json().id, rows[0]!.id]);
      const [one, other] = order === 'incident first' ? [rows[0]!.id, set.json().id] : [set.json().id, rows[0]!.id];

      await lift(one);
      await new Promise((r) => setTimeout(r, 300));
      expect(await pause()).toMatchObject({ id: other, paused: true });
      expect(ledger.hooks.get(hook)!.conversionPaused).toBe(true);

      await lift(other);
      await until(pause, (p) => !p.paused && p.appliedOnLedger);
      expect(ledger.hooks.get(hook)!.conversionPaused).toBe(false);
    }
  });

  it('never takes a mint in flight for the reason of a Noto ↔ mirror difference: a hooked mint moves both at once (N2)', async () => {
    const amount = 400000000n;
    const hookState = ledger.hooks.get(hook)!;
    hookState.conversionPaused = true; // the mint can still land, and has not
    const requestId = await requestIssuance(String(amount));
    await until(() => atBi(requestId), (c) => c?.status === 'MINT_PENDING' && !!c.failure);
    const owner = ledger.addressOf('bri', 'bri.rd.settlement');
    hookState.mirror.set(owner, hookState.mirror.get(owner)! - amount); // the mirror lags Noto by exactly that amount

    const found = await nextRun((r) => r.findings.some((f) => f.scope === 'RD_MIRROR'));
    const mirror = found.findings.find((f) => f.scope === 'RD_MIRROR')!;
    expect(mirror.class).toBe('MISMATCH');
    const paused = await until(pause, (p) => p.paused && !!p.incidentId && p.appliedOnLedger);

    // Put back, lifted under maker-checker, and the held mint lands.
    hookState.mirror.set(owner, hookState.mirror.get(owner)! + amount);
    await nextRun((r) => !r.findings.some((f) => f.scope === 'RD_MIRROR'));
    const made = await bi.stack.app.inject({
      method: 'POST',
      url: '/v1/instructions',
      ...policyAdmin,
      payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Investigated', pauseId: paused.id } },
    });
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    await until(pause, (p) => !p.paused && p.appliedOnLedger);
    hookState.conversionPaused = false;
    await until(() => atBi(requestId), (c) => c?.status === 'ISSUED');
    expect((await nextRun()).findings).toEqual([]);
  });

  it('detects a mint on Noto that bypassed the hook: one incident, and the conversion pause set automatically (T7 c)', async () => {
    const bypassed = 5000000000n;
    // A debited issuance of the same amount whose mint reverted: it can never land, so it never explains the bypass (C1).
    const settlement = ledger.addressOf('bri', 'bri.rd.settlement');
    ledger.hooks.get(hook)!.frozen.add(settlement);
    const stuckId = await requestIssuance(String(bypassed));
    const stuck = (await until(() => atBi(stuckId), (c) => c?.status === 'MINT_PENDING' && /WalletFrozen/.test(c.failure ?? '') && c.attempt?.status === 'FAILED'))!;
    ledger.hooks.get(hook)!.frozen.delete(settlement);
    ledger.bypassMint(noto, settlement, bypassed);

    const found = await nextRun((r) => r.findings.some((f) => f.class === 'MISMATCH'));
    const supply = found.findings.find((f) => f.scope === 'RD_SUPPLY' && f.subject === null)!;
    const mirror = found.findings.find((f) => f.scope === 'RD_MIRROR')!;
    expect(supply).toMatchObject({ organizationId: 'bi', class: 'MISMATCH', detail: { difference: `-${bypassed}` } });
    expect(mirror).toMatchObject({ class: 'MISMATCH', detail: { canonical: expect.any(String), mirror: expect.any(String) } });
    expect(BigInt(mirror.detail.canonical as string) - BigInt(mirror.detail.mirror as string)).toBe(bypassed);
    expect(supply.incidentId).not.toBeNull();
    expect(mirror.incidentId).toBe(supply.incidentId);

    const paused = await until(pause, (p) => p.paused && p.appliedOnLedger);
    expect(paused.incidentId).toBe(supply.incidentId);
    expect(ledger.hooks.get(hook)!.conversionPaused).toBe(true);

    // The same unexplained difference stays the same incident.
    const later = await nextRun((r) => r.findings.some((f) => f.class === 'MISMATCH'));
    expect(later.findings.filter((f) => f.class === 'MISMATCH').map((f) => f.incidentId)).toEqual([supply.incidentId, supply.incidentId]);

    // An overdue conversion is reported even while the supply difference is not zero.
    clock.offsetMs = minutes(16);
    const overdue = await nextRun((r) => r.findings.some((f) => f.class === 'OVERDUE'));
    clock.offsetMs = 0;
    expect(overdue.findings).toEqual(expect.arrayContaining([expect.objectContaining({ subject: stuck.conversionReference, class: 'OVERDUE', incidentId: null })]));

    const requestId = await requestIssuance('500000000');
    expect((await until(() => atBi(requestId), (c) => c?.status === 'REJECTED'))!.failure).toMatch(/paused/);
  });

  it('raises a new incident and pause for a mismatch that remains after a lift; a lift ends only the pause it names (C5)', async () => {
    const first = await until(pause, (p) => p.paused && !!p.incidentId);
    const lift = (pauseId: string | null) =>
      bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...policyAdmin, payload: { operation: 'rd.conversion-pause.lift', payload: { reason: 'Investigated', pauseId } } });
    expect((await lift(null)).statusCode).toBe(400); // a lift always names its pause
    const made = await lift(first.id);
    expect(made.statusCode).toBe(201);
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...biApprover })).statusCode).toBe(200);

    // The same difference is still there after the lift: a new incident, and the pause again.
    const again = await until(pause, (p) => p.paused && !!p.incidentId && p.incidentId !== first.incidentId);
    const stale = await lift(again.id);
    expect(stale.statusCode).toBe(201);

    // A newer mismatch while the lift waits: approving the older lift does not end the newer incident's pause.
    ledger.bypassMint(noto, ledger.addressOf('bri', 'bri.rd.settlement'), 700n * 10_000n);
    const newer = await until(pause, (p) => p.paused && !!p.incidentId && p.incidentId !== again.incidentId);
    expect((await bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${stale.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
    const { rows } = await bi.stack.pool.query('SELECT 1 FROM conversion_pause WHERE id = $1 AND lift_id IS NULL', [newer.id]);
    expect(rows).toHaveLength(1);
    expect((await pause()).paused).toBe(true);
    expect(ledger.hooks.get(hook)!.conversionPaused).toBe(true);
  });

  it('a bank serves only its own runs, of its trades and Settlement Attempts (D4), and no conversion pause', async () => {
    const runs = (await bri.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs', cookies: briOperator.cookies })).json().items as Run[];
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.organizationId === 'bri' && r.t === null && r.findings.every((f) => ['TRADE', 'SETTLEMENT_ATTEMPT'].includes(f.scope)))).toBe(true);
    expect((await bri.stack.app.inject({ method: 'GET', url: '/v1/rd/conversion-pause', cookies: briOperator.cookies })).statusCode).toBe(404);
  });
});
