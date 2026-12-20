// Implementation integrity monitoring and the COMPROMISED status (spec §8.7, §5.11, #103) at S1: BI's and Bank BRI's
// backends on one scripted ledger, each reading the Noto proxy through its own scripted Besu node. T12-A, T12-B (S1 path).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { call, clock, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';
import { declareCompromised, hookContracts, retryAtOnce, startIssuanceStacks } from './issuance-stacks.ts';
import { wibDate } from '../src/business-calendar.ts';

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 2,
  mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
  businessCalendar: 'IDJA-2026-v1',
};
const rogue = '0x00000000000000000000000000000000000bad01';

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition never held');
}

/** BI and Bank BRI with peer listeners, one ledger and one swarm, and an RD Asset Instance BI has deployed and activated. */
async function world(briBaseline?: { implementation: string; codeHash: string }) {
  const ledger = new ScriptedLedger();
  const swarm = new Map<string, Uint8Array>();
  const script: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  const paladin = scriptedPaladin(script, ledger);
  const registry = deployScriptedRegistry(script, ledger, 'bi.asset.registrar');
  const briBesu = { down: false };
  const configured = { assetRegistryAddress: registry, registryPollMs: 20, integrityPollMs: 20, notoBaseline: ledger.baseline, ...hookContracts };
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const [bi, bri] = await Promise.all([
    startPeerStack('bi', biCreds, { paladin, ipfs: scriptedIpfs(swarm), besu: scriptedBesu(ledger) }, configured),
    startPeerStack('bank', briCreds, { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, ledger), besu: scriptedBesu(ledger, briBesu) }, { ...configured, notoBaseline: briBaseline ?? ledger.baseline }),
  ]);
  // Bank Mandiri and Bank BCA are in BI's peer directory but not running: their messages stay retrying.
  await bi.reloadPeers([peerEntry(briCreds, bri.url), peerEntry(credentials('mandiri'), 'https://127.0.0.1:1'), peerEntry(credentials('bca'), 'https://127.0.0.1:1')]);
  await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
  const [operator, approver, briOperator, briApprover] = await Promise.all([
    bi.stack.signIn('bi.operator'),
    bi.stack.signIn('bi.approver'),
    bri.stack.signIn('bank.operator'),
    bri.stack.signIn('bank.approver'),
  ]);

  const { id } = (await bi.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
  await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
  await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
  const instance = async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
  const active = await until(instance, (i) => i.status === 'ACTIVE');

  /** This instance as an Organization's backend sees it in its registry read model. */
  const seenBy = (stack: typeof bi.stack, session: Session) => async () =>
    (await stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items?.find(
      (r: { instanceId: string }) => r.instanceId === active.instanceId,
    );
  const atBi = seenBy(bi.stack, operator);
  const atBri = seenBy(bri.stack, briOperator);
  await until(atBi, (r) => r?.integrityStatus === 'CLEAN');
  if (!briBaseline) await until(atBri, (r) => r?.integrityStatus === 'CLEAN');
  const proxy = ledger.proxies.get(active.noto)!;

  return { ledger, script, paladin, registry, bi, bri, briBesu, operator, approver, briOperator, briApprover, active, instance, atBi, atBri, proxy };
}

describe('the deployment baseline (§8.7)', () => {
  // Builds two backends, their databases and an Asset Instance in its body, as the other tests do in beforeEach (10 s).
  it('compares each Noto proxy with the configured deployment baseline, never trusting what it sees first', { timeout: 20_000 }, async () => {
    const ledger = new ScriptedLedger(); // the same seeds: its implementation and code hash are the world's
    const w = await world({ implementation: ledger.baseline.implementation, codeHash: '0x' + 'ee'.repeat(32) });
    try {
      const seen = await until(w.atBri, (r) => r?.integrityStatus === 'COMPROMISED');
      expect(seen.compromise).toMatchObject({ source: 'integrity-check', reasons: ['bytecode-changed'] });
      expect((await w.atBi()).integrityStatus).toBe('CLEAN');
    } finally {
      await Promise.all([w.bi.stop(), w.bri.stop()]);
    }
  });
});

describe('implementation integrity monitoring (§8.7)', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => {
    w = await world();
  });
  afterEach(async () => {
    clock.offsetMs = 0;
    await Promise.all([w?.bi.stop(), w?.bri.stop()]);
  });

  it("every backend baselines each Noto proxy from its initialization at deployment, which is not an upgrade", async () => {
    const codeHash = w.ledger.code.get(w.ledger.implementation);
    for (const seen of [await w.atBi(), await w.atBri()]) {
      expect(seen).toMatchObject({
        integrityStatus: 'CLEAN',
        baselineImplementation: w.ledger.implementation,
        baselineCodeHash: codeHash,
        lastCleanCheck: { implementation: w.ledger.implementation, codeHash, blockNumber: expect.any(Number), checkedAt: expect.any(String) },
        compromise: null,
      });
    }
  });

  it('detects a changed ERC-1967 implementation slot although no Upgraded event was seen (T12-A)', async () => {
    w.ledger.code.set(rogue, '0x' + 'ab'.repeat(32));
    w.proxy.implementation = rogue;

    for (const at of [w.atBi, w.atBri]) {
      const seen = await until(at, (r) => r.integrityStatus === 'COMPROMISED');
      expect(seen.compromise).toMatchObject({ source: 'integrity-check', reasons: ['implementation-changed', 'bytecode-changed'], implementation: rogue });
    }
  });

  it('detects changed implementation bytecode at the baseline address (T12-A)', async () => {
    w.ledger.code.set(w.ledger.implementation, '0x' + 'cd'.repeat(32));

    const seen = await until(w.atBri, (r) => r.integrityStatus === 'COMPROMISED');

    expect(seen.compromise).toMatchObject({ reasons: ['bytecode-changed'], implementation: w.ledger.implementation, codeHash: '0x' + 'cd'.repeat(32) });
  });

  it('takes any Upgraded event after the initialization as an unauthorized upgrade, even one back to the baseline', async () => {
    w.proxy.upgrades.push({ implementation: rogue, blockNumber: ++w.ledger.block }, { implementation: w.ledger.implementation, blockNumber: ++w.ledger.block });

    const seen = await until(w.atBri, (r) => r.integrityStatus === 'COMPROMISED');

    expect(seen.compromise).toMatchObject({ reasons: ['upgraded'], upgrades: [{ implementation: rogue }, { implementation: w.ledger.implementation }] });
  });

  it('checks again on backend restart, against the baseline it kept (T12-A)', async () => {
    const { app, config, pool } = w.bri.stack;
    await app.close();
    w.ledger.code.set(rogue, '0x' + 'ab'.repeat(32));
    w.proxy.implementation = rogue;
    // The restarted backend's periodic check is an hour away: only the check on start can find the change.
    const restarted = await buildApp({
      config: { ...config, integrityPollMs: 3_600_000 },
      pool,
      paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, w.ledger),
      besu: scriptedBesu(w.ledger),
    });
    try {
      await restarted.ready();
      const seen = await until(
        async () => (await restarted.inject({ method: 'GET', url: '/v1/asset-registry', cookies: w.briOperator.cookies })).json().items[0],
        (r) => r.integrityStatus === 'COMPROMISED',
      );
      expect(seen).toMatchObject({ baselineImplementation: w.ledger.implementation, compromise: { implementation: rogue } });
    } finally {
      await restarted.close();
    }
  });

  it('on a change BI suspends the Asset Instance on the registry, notifies every bank and attempts a hook pause (T12-B, S1 path)', async () => {
    w.briBesu.down = true; // Bank BRI cannot check for itself: only BI's notification tells it
    w.proxy.implementation = rogue;

    const seen = await until(w.atBi, (r) => r.integrityStatus === 'COMPROMISED' && r.compromise.suspended && r.compromise.hookPause);

    expect((await w.instance()).status).toBe('COMPROMISED');
    // The public suspension can be lifted; COMPROMISED is for good, so it waits for two persons.
    expect(await w.paladin.registryEntry(w.registry, w.active.instanceId)).toMatchObject({ status: 'ACTIVE', metadata: { suspended: true } });
    // The RD policy pause, as the next policy version with no User behind it.
    expect(seen.compromise.hookPause).toBe('paused');
    const { rows: pause } = await w.bi.stack.pool.query(`SELECT version, change, changed_by FROM rd_policy_version WHERE status = 'APPLIED' ORDER BY version DESC LIMIT 1`);
    expect(pause[0]).toMatchObject({ version: 2, change: { change: 'pause', paused: true }, changed_by: null });
    const sent = await w.bi.deliver();
    expect(sent.delivered).toHaveLength(1); // to Bank BRI
    expect(sent.retrying).toHaveLength(2); // to Bank Mandiri and Bank BCA, not reachable in this test
    expect(await w.bri.process()).toBe(1);
    expect(await w.atBri()).toMatchObject({
      integrityStatus: 'COMPROMISED',
      compromise: { source: 'notification', reasons: ['implementation-changed', 'bytecode-changed'], implementation: rogue },
    });
  });

  it('suspends an Asset Instance on the registry although the ledger keeps refusing the suspension of another', async () => {
    // An instance the registry does not know, read before the real one.
    await w.bi.stack.pool.query(
      `INSERT INTO registry_instance (instance_id, series_code, terms_version, terms_manifest_cid, module_version, noto_address, group_address, hook_address, status, integrity_status, compromise)
       SELECT '0x00', '0x00', terms_version, terms_manifest_cid, module_version, noto_address, group_address, hook_address, 'ACTIVE', 'COMPROMISED', '{}' FROM registry_instance`,
    );
    await until(async () => (await w.bi.stack.pool.query('SELECT 1 FROM ledger_write')).rowCount, (n) => !!n);
    w.proxy.implementation = rogue;

    await until(w.atBi, (r) => r.integrityStatus === 'COMPROMISED' && r.compromise.suspended);

    expect((await w.paladin.registryEntry(w.registry, w.active.instanceId)).metadata.suspended).toBe(true);
  });

  it('is COMPROMISED on the registry once a BI Operator declares what the monitor found and a BI Approver approves it', async () => {
    const declare = () => w.bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...w.operator, payload: { operation: 'instance.declare-compromised', payload: { instanceId: w.active.instanceId } } });
    expect((await declare()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:instance-not-compromised' });
    w.proxy.implementation = rogue;
    await until(w.atBi, (r) => r.integrityStatus === 'COMPROMISED');

    await declareCompromised(w.bi.stack.app, w.operator, w.approver, w.active.instanceId);

    expect((await w.paladin.registryEntry(w.registry, w.active.instanceId)).status).toBe('COMPROMISED');
    expect((await declare()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:already-declared' });
  });

  it('refuses an instance.compromised that does not come from BI', async () => {
    const mandiri = credentials('mandiri');
    await w.bri.reloadPeers([peerEntry(credentials('bi'), w.bi.url), peerEntry(mandiri, 'https://127.0.0.1:1')]);
    const payload = { instanceId: w.active.instanceId, seriesCode: 'RD', reasons: ['upgraded'], implementation: rogue, codeHash: '0x' + 'ab'.repeat(32), blockNumber: 1 };

    await call(w.bri.url, mandiri, 'POST', '/v1/messages', signed(mandiri, 'bri', { messageType: 'instance.compromised', payload }));
    await w.bri.process();

    expect((await w.atBri()).integrityStatus).toBe('CLEAN');
  });

  it('every backend blocks new operations on a COMPROMISED instance', async () => {
    const transfer = { operation: 'rd.transfer', payload: { recipient: 'mandiri', amount: '100' } };
    const before = (await w.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...w.briOperator, payload: transfer })).json();
    w.proxy.implementation = rogue;
    await until(w.atBri, (r) => r.integrityStatus === 'COMPROMISED');

    const submitted = await w.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...w.briOperator, payload: transfer });
    const approved = await w.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${before.id}/approve`, ...w.briApprover });

    for (const refused of [submitted, approved]) {
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ type: 'urn:rd-v2:problem:instance-compromised' });
    }
  });

  // The registry's side (a COMPROMISED entry only moves to RETIRED) is S2: AssetRegistry.t.sol.
  it('COMPROMISED is not RETIRED: the last clean check stays as investigation evidence and the status never clears', async () => {
    w.proxy.implementation = rogue;
    await until(w.atBi, (r) => r.integrityStatus === 'COMPROMISED');
    // Bank BRI's monitor records clean checks every 20 ms until it sees the change: the evidence is the last one before it.
    const { lastCleanCheck: lastClean } = await until(w.atBri, (r) => r.integrityStatus === 'COMPROMISED');
    expect(lastClean.implementation).toBe(w.ledger.implementation);
    w.proxy.implementation = w.ledger.implementation; // put back: still COMPROMISED, the evidence unchanged
    await new Promise((r) => setTimeout(r, 100));

    for (const seen of [await w.atBi(), await w.atBri()]) {
      expect(seen.integrityStatus).toBe('COMPROMISED');
    }
    expect((await w.atBri()).lastCleanCheck).toEqual(lastClean);
  });
});

describe('the compromise response pauses a DFABI Series on its own hook (§5.11, rd C7)', () => {
  it("BI pauses a compromised DFABI instance with the DFABI hook's setPaused, never as an RD policy change", async () => {
    const s = await startIssuanceStacks(undefined, {}, { integrityPollMs: 20, settlementGuardAddress: '0x00000000000000000000000000000000000000a1' });
    try {
      const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' };
      await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
      const post = async (url: string, session: Session, payload?: object) => (await s.bi.stack.app.inject({ method: 'POST', url, ...session, payload })).json();
      const product = await post('/v1/products', s.biOperator, { name: 'SRBI', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' });
      const series = await post('/v1/series', s.biOperator, {
        productId: product.id,
        terms: { name: 'SRBI integrity', tokenSymbol: 'SRBII', issueDate: wibDate(new Date()), maturityDate: '2027-07-09' },
      });
      await post(`/v1/series/${series.id}/submit`, s.biOperator);
      await post(`/v1/series/${series.id}/approve`, s.biApprover);
      const instance = await post('/v1/asset-instances', s.biOperator, { seriesId: series.id });
      await post(`/v1/asset-instances/${instance.id}/submit`, s.biOperator);
      await post(`/v1/asset-instances/${instance.id}/approve`, s.biApprover);
      const read = async () => (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${instance.id}`, cookies: s.biOperator.cookies })).json();
      const active = await until(read, (i) => i.status === 'ACTIVE');
      const rdPolicy = await s.bi.stack.pool.query('SELECT count(*)::int AS n FROM rd_policy_version');
      // The hook refuses the pause seven times: more than stop any other write.
      await retryAtOnce(s.bi.stack.pool);
      s.biScript.refuse = /^integrity-pause\/(?!.*\/retry-7$)/;

      s.ledger.proxies.get(active.noto)!.implementation = rogue;
      await until(read, (i) => i.status === 'COMPROMISED');
      const pause = await until(
        async () => (await s.bi.stack.pool.query(`SELECT compromise->>'hookPause' AS outcome FROM registry_instance WHERE instance_id = $1`, [active.instanceId])).rows[0]?.outcome,
        (outcome) => outcome === 'paused',
      );

      expect(pause).toBe('paused');
      expect((await s.bi.stack.pool.query(`SELECT attempt FROM ledger_write WHERE write_key = $1`, [`integrity-pause/${active.instanceId}`])).rows).toEqual([{ attempt: 7 }]);
      // Nothing lifts a pause of a COMPROMISED instance.
      const policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
      const { rows: held } = await s.bi.stack.pool.query<{ id: string }>(
        `WITH i AS (INSERT INTO incident (kind, key, detail) VALUES ('dfabi-mirror-mismatch', 'test', '{}') RETURNING id)
         INSERT INTO dfabi_pause (series_code, paused, reason, incident_id) SELECT $1, true, 'Difference', id FROM i RETURNING id`,
        [active.seriesCode],
      );
      const lift = await post('/v1/instructions', policyAdmin, { operation: 'dfabi.pause.lift', payload: { seriesCode: active.seriesCode, reason: 'Checked', pauseId: held[0]!.id } });
      expect(lift).toMatchObject({ type: 'urn:rd-v2:problem:instance-compromised' });
      expect(s.ledger.hooks.get(active.hook)!.paused).toBe(true);
      expect((await s.bi.stack.pool.query('SELECT count(*)::int AS n FROM rd_policy_version')).rows[0].n).toBe(rdPolicy.rows[0].n);
    } finally {
      await s.stop();
    }
  }, 60_000);
});
