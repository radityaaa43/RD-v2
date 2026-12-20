// S1: an approved SRBI Series deploys through the deployment saga as its own Asset Instance (#91, spec §2.2, §4.2, §5.1),
// against a scripted Paladin node and IPFS swarm.
import { id as keccakText } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';
import { declareCompromised, deployRd, hookContracts } from './issuance-stacks.ts';

/** The ledger writes the saga submitted; BI's lease renewals (spec §9.6) go on alongside them. */
const sagaWrites = (script: PaladinScript) => script.submitted!.filter((m) => m !== 'renewLease');


const guard = '0x00000000000000000000000000000000000000a1';
// 8 July 2027 is a holiday, so the business day before the 9 July Maturity is 7 July.
const calendar = {
  identifier: 'IDJA',
  version: 1,
  effectiveDate: '2026-01-01',
  timezone: 'Asia/Jakarta',
  businessDays: [1, 2, 3, 4, 5],
  cutOffWarning: '23:59',
  holidays: [{ date: '2027-07-08', name: 'Test holiday' }],
};
const srbiTerms = (n: number) => ({ name: `SRBI test ${n}`, tokenSymbol: `SRBIT${n}`, issueDate: '2027-01-08', maturityDate: '2027-07-09' });

/** A BI stack on a scripted ledger with the registry deployed, a Business Calendar version held and one SRBI Product. */
async function biStack(ledger = new ScriptedLedger(), swarm = new Map<string, Uint8Array>(), configured: { integrityPollMs?: number } = {}) {
  const script: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  const paladin = scriptedPaladin(script, ledger);
  const registry = deployScriptedRegistry(script, ledger, 'bi.asset.registrar');
  script.submitted = [];
  const stack = await startStack(
    'bi',
    { paladin, besu: scriptedBesu(ledger), ipfs: scriptedIpfs(swarm) },
    { assetRegistryAddress: registry, settlementGuardAddress: guard, registryPollMs: 20, notoBaseline: ledger.baseline, ...hookContracts, ...configured },
  );
  await stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  const operator = await stack.signIn('bi.operator');
  const approver = await stack.signIn('bi.approver');
  const post = async (url: string, session: Session, payload?: object) => stack.app.inject({ method: 'POST', url, ...session, payload });
  await deployRd(stack.app, operator, approver);
  script.submitted = [];
  const product = (await post('/v1/products', operator, { name: 'SRBI', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).json();
  await post(`/v1/products/${product.id}/approve`, approver);

  /** Prepares and approves a Series, so its BDT document and Terms Manifest are pinned and verified. */
  const approvedSeries = async (n: number) => {
    const { id } = (await post('/v1/series', operator, { productId: product.id, terms: srbiTerms(n) })).json();
    await post(`/v1/series/${id}/submit`, operator);
    const approved = (await post(`/v1/series/${id}/approve`, approver)).json();
    expect(approved).toMatchObject({ status: 'APPROVED' });
    return approved as { id: string; seriesCode: string; inForce: { termsVersion: number; bdtCid: string; termsManifestCid: string } };
  };
  /** Creates the Series' Asset Instance as a draft, submits it and approves it; approval starts the saga. */
  const deploy = async (seriesId: string) => {
    const created = await post('/v1/asset-instances', operator, { seriesId });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    expect((await post(`/v1/asset-instances/${id}/approve`, approver)).json()).toMatchObject({ status: 'APPROVED' });
    return id as string;
  };
  const until = async (id: string, done: (i: { status: string; failure: string | null }) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const instance = (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
      if (done(instance)) return instance;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`instance ${id} never reached the expected state`);
  };
  return { stack, script, paladin, registry, ledger, swarm, operator, approver, post, product, approvedSeries, deploy, until };
}

// A final coupon on Monday 15 January 2029 has its Record Date two business days before, on Thursday 11 January.
const sbnTerms = { name: 'SBN Simulasi 001', tokenSymbol: 'SBNSIM1', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };

/** An SBN Product on a BI stack, and a Series approved by a BI Approver and then by the Issuer Representative. */
async function sbnStack() {
  const env = await biStack();
  const issuer = await env.stack.signIn('bi.issuer-rep');
  const product = (await env.post('/v1/products', env.operator, { name: 'SBN Simulasi', preset: 'SBN', contractModule: 'cashflow-module/1.0.0' })).json();
  await env.post(`/v1/products/${product.id}/approve`, env.approver);
  const { id } = (await env.post('/v1/series', env.operator, { productId: product.id, terms: sbnTerms })).json();
  await env.post(`/v1/series/${id}/submit`, env.operator);
  return { ...env, issuer, seriesId: id as string };
}

describe('an approved SRBI Series deploys as its own Asset Instance', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  beforeAll(async () => {
    env = await biStack();
  });
  afterAll(() => env.stack.stop());

  it('runs the bond steps: own notary, BI-only group, Cashflow Module installed in the DFABI core hook, Noto in hooks mode', async () => {
    const series = await env.approvedSeries(1);

    const active = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE' || i.failure !== null);

    expect(active).toMatchObject({ status: 'ACTIVE', failure: null, seriesCode: 'SRBI-001', seriesId: series.id, termsVersion: 1 });
    expect(active.steps.map((s: { step: string }) => s.step)).toEqual([
      'verify-terms-documents',
      'resolve-signing-identities',
      'create-hook-group',
      'deploy-core-hook',
      'deploy-module',
      'install-modules',
      'deploy-noto',
      'verify-noto',
      'bind-noto',
      'initialize-policy',
      'register-instance',
      'set-registry-metadata',
      'activate',
    ]);
    const hook = env.ledger.hooks.get(active.hook)!;
    expect(hook).toMatchObject({ kind: 'dfabi', active: true, noto: active.noto });
    // Denomination Rp1.000.000.000 at ledger scale 4.
    expect(hook.denomination).toBe('10000000000000');
    const keys = { notary: `srbi-001.${active.id}.notary`, minter: 'bi.dfabi.minter', redeemer: 'bi.dfabi.redemption' };
    for (const [role, name] of Object.entries(keys)) expect(hook.keys[role]).toBe(await env.paladin.resolveSigningIdentity(name));
    // Paid in the RD that is active now, to BI's Treasury Wallet.
    const rd = (await env.stack.app.inject({ method: 'GET', url: '/v1/asset-instances', cookies: env.operator.cookies })).json().items.find((i: { seriesCode: string }) => i.seriesCode === 'RD');
    expect(hook.rdInstance).toBe(rd.instanceId);
    expect(env.ledger.moduleOf(hook, 'CashflowModule')).toMatchObject({ hook: active.hook, treasury: await env.paladin.resolveSigningIdentity('bi.rd.treasury') });
    expect(env.ledger.notos.get(active.noto)).toMatchObject({ name: 'SRBI test 1', symbol: 'SRBIT1', notary: active.group, hook: active.hook });
    expect(active.steps.find((s: { step: string }) => s.step === 'install-modules').verification).toEqual({ modules: { CashflowModule: active.module } });
  });

  it('registers Series code, terms version, Terms Manifest CID, module version, trading cutoff, Maturity and no freeze window', async () => {
    const { items } = (await env.stack.app.inject({ method: 'GET', url: '/v1/asset-instances', cookies: env.operator.cookies })).json();
    const active = items.find((i: { seriesCode: string }) => i.seriesCode === 'SRBI-001');
    const series = (await env.stack.app.inject({ method: 'GET', url: `/v1/series/${active.seriesId}`, cookies: env.operator.cookies })).json();

    const entry = await env.paladin.registryEntry(env.registry, active.instanceId);

    expect(entry).toEqual({
      status: 'ACTIVE',
      registration: {
        seriesCode: 'SRBI-001',
        assetType: 'SRBI',
        isin: '',
        termsVersion: '1',
        termsManifestCid: series.inForce.termsManifestCid,
        moduleVersion: 'cashflow-module/1.0.0',
        noto: active.noto,
        group: active.group,
        hook: active.hook,
      },
      metadata: {
        // End of day WIB on 7 July, the business day before Maturity; Maturity at the start of 9 July WIB.
        tradingCutoff: Date.parse('2027-07-07T17:00:00Z') / 1000,
        maturityDate: Date.parse('2027-07-08T17:00:00Z') / 1000,
        freezeWindowStart: 0,
        freezeWindowEnd: 0,
        suspended: false,
      },
    });
    expect(active.termsManifestCid).toBe(series.inForce.termsManifestCid);
  });
});

describe('a Series deploys only from pinned and verified terms', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  beforeAll(async () => {
    env = await biStack();
  });
  afterAll(() => env.stack.stop());

  it('refuses an Asset Instance for a Series whose terms are not approved', async () => {
    const { id } = (await env.post('/v1/series', env.operator, { productId: env.product.id, terms: srbiTerms(9) })).json();

    const res = await env.post('/v1/asset-instances', env.operator, { seriesId: id });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:series-not-approved' });
  });

  it('deploys nothing when the pinned BDT document no longer matches its CID', async () => {
    const series = await env.approvedSeries(2);
    const genuine = env.swarm.get(series.inForce.bdtCid)!;
    env.swarm.set(series.inForce.bdtCid, new TextEncoder().encode('<not-the-approved-document/>'));
    try {
      const stopped = await env.until(await env.deploy(series.id), (i) => i.failure !== null);

      expect(stopped).toMatchObject({ status: 'DEPLOYING', steps: [] });
      expect(stopped.failure).toMatch(/^verify-terms-documents/);
      expect(sagaWrites(env.script)).toEqual([]);
    } finally {
      env.swarm.set(series.inForce.bdtCid, genuine);
    }
  });
});

describe("a Series' interrupted or abandoned deployment (AC-02.4)", () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  beforeAll(async () => {
    env = await biStack();
  });
  afterAll(() => env.stack.stop());

  it('resumes after a lost module deployment reply without a second module, and a second instance of the Series is refused', async () => {
    const series = await env.approvedSeries(1);
    env.script.interrupt = { method: 'deployModule', after: true };
    const id = await env.deploy(series.id);
    expect((await env.until(id, (i) => i.failure !== null)).failure).toMatch(/^deploy-module/);

    await env.post(`/v1/asset-instances/${id}/deploy`, env.operator);
    await env.until(id, (i) => i.status === 'ACTIVE');
    const second = (await env.post('/v1/asset-instances', env.operator, { seriesId: series.id })).json();
    await env.post(`/v1/asset-instances/${second.id}/submit`, env.operator);
    const approval = await env.post(`/v1/asset-instances/${second.id}/approve`, env.approver);

    expect(env.script.submitted!.filter((m) => m === 'deployModule')).toEqual(['deployModule']);
    expect([...env.ledger.modules.values()].filter((m) => m.name === 'CashflowModule')).toHaveLength(1);
    expect(approval.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:series-has-live-instance' });
  });

  it('stays inactive and unregistered once abandoned, and the Series then deploys afresh', async () => {
    const series = await env.approvedSeries(2);
    env.script.interrupt = { method: 'deployDfabiHook' };
    const abandoned = await env.deploy(series.id);
    const { instanceId } = await env.until(abandoned, (i) => i.failure !== null);

    expect((await env.post(`/v1/asset-instances/${abandoned}/abandon`, env.operator)).json()).toMatchObject({ status: 'ABANDONED', hook: null });
    const replacement = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE');

    expect((await env.paladin.registryEntry(env.registry, instanceId)).status).toBe('NONE');
    expect((await env.paladin.registryEntry(env.registry, replacement.instanceId)).registration.seriesCode).toBe(series.seriesCode);
  });
});

describe('a replacement Asset Instance of a Series whose instance is COMPROMISED', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  beforeAll(async () => {
    env = await biStack(undefined, undefined, { integrityPollMs: 20 });
  });
  afterAll(() => env.stack.stop());

  it('never reuses the notary key of the COMPROMISED instance: each Asset Instance has its own notary Signing Identity', async () => {
    const series = await env.approvedSeries(1);
    const compromised = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE');
    // An implementation change nobody authorized on its Noto proxy: BI's integrity monitor marks the instance COMPROMISED.
    const rogue = '0x00000000000000000000000000000000000bad01';
    env.ledger.code.set(rogue, '0x' + 'ab'.repeat(32));
    env.ledger.proxies.get(compromised.noto.toLowerCase())!.implementation = rogue;
    await env.until(compromised.id, (i) => i.status === 'COMPROMISED');

    // The registry keeps one live instance of a Series, so the old one is declared COMPROMISED before another is approved.
    const { id } = (await env.post('/v1/asset-instances', env.operator, { seriesId: series.id })).json();
    await env.post(`/v1/asset-instances/${id}/submit`, env.operator);
    expect((await env.post(`/v1/asset-instances/${id}/approve`, env.approver)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:compromise-not-declared' });
    await declareCompromised(env.stack.app, env.operator, env.approver, compromised.instanceId);

    const replacement = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE' || i.failure !== null);

    expect(replacement).toMatchObject({ status: 'ACTIVE', failure: null, seriesCode: series.seriesCode });
    const [old, fresh] = [env.ledger.hooks.get(compromised.hook)!.keys.notary, env.ledger.hooks.get(replacement.hook)!.keys.notary];
    expect(old).toBe(await env.paladin.resolveSigningIdentity(`srbi-001.${compromised.id}.notary`));
    expect(fresh).toBe(await env.paladin.resolveSigningIdentity(`srbi-001.${replacement.id}.notary`));
    expect(fresh).not.toBe(old);
  });
});

describe('a second SRBI Series from the same Product (AC-N01.1)', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  beforeAll(async () => {
    env = await biStack();
  });
  afterAll(() => env.stack.stop());

  it('deploys as its own Asset Instance with its own notary, group, module, hook and Noto, sharing nothing', async () => {
    const [first, second] = [await env.approvedSeries(1), await env.approvedSeries(2)];
    const [a, b] = await Promise.all([env.deploy(first.id), env.deploy(second.id)]);
    const [one, two] = await Promise.all([env.until(a, (i) => i.status === 'ACTIVE'), env.until(b, (i) => i.status === 'ACTIVE')]);

    expect([one.seriesCode, two.seriesCode]).toEqual(['SRBI-001', 'SRBI-002']);
    for (const field of ['instanceId', 'group', 'noto', 'termsManifestCid']) expect(one[field]).not.toBe(two[field]);
    expect(env.ledger.hooks.get(one.hook)!.group.id).not.toBe(env.ledger.hooks.get(two.hook)!.group.id);
    expect(env.ledger.hooks.get(two.hook)!.keys.notary).toBe(await env.paladin.resolveSigningIdentity(`srbi-002.${two.id}.notary`));
    expect(env.ledger.hooks.get(one.hook)!.keys.notary).not.toBe(env.ledger.hooks.get(two.hook)!.keys.notary);
    expect(env.ledger.modules.get(two.module)!.hook).toBe(two.hook);
  });
});

describe('the first Tranche of a deployed Series under maker-checker', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let series: Awaited<ReturnType<Awaited<ReturnType<typeof biStack>>['approvedSeries']>>;
  let hook: string;
  beforeAll(async () => {
    env = await biStack();
    series = await env.approvedSeries(1);
    ({ hook } = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE'));
  });
  afterAll(() => env.stack.stop());

  const capOnLedger = () => env.ledger.moduleOf(env.ledger.hooks.get(hook)!, 'CashflowModule')!.tranches;

  it('is refused for a Series with no active Asset Instance', async () => {
    const undeployed = await env.approvedSeries(2);

    const res = await env.post(`/v1/series/${undeployed.id}/tranches`, env.operator, { cap: '50000000000' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:series-not-active' });
  });

  it('refuses a cap that is not a multiple of the Denomination', async () => {
    const res = await env.post(`/v1/series/${series.id}/tranches`, env.operator, { cap: '1500000000' });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:not-denomination-multiple' });
  });

  it('is created by a BI Operator with its Tranche Reference and cap, and approved on the hook by another BI Approver', async () => {
    const created = await env.post(`/v1/series/${series.id}/tranches`, env.operator, { cap: '50000000000' });
    expect(created.statusCode).toBe(201);
    const tranche = created.json();
    expect(tranche).toMatchObject({ trancheReference: 'SRBI-001-T1', cap: '50000000000', status: 'PENDING_APPROVAL', makerId: env.operator.user.id });
    expect(capOnLedger().size).toBe(0);

    expect((await env.post(`/v1/tranches/${tranche.id}/approve`, env.operator)).statusCode).toBe(403);
    const approved = await env.post(`/v1/tranches/${tranche.id}/approve`, env.approver);

    expect(approved.json()).toMatchObject({ status: 'APPROVED', checkerId: env.approver.user.id });
    // Rp50.000.000.000 at ledger scale 4, under the keccak256 of the Tranche Reference.
    expect([...capOnLedger()]).toEqual([[keccakText('SRBI-001-T1'), { cap: 500000000000000n, used: 0n, issued: 0n }]]);
  });

  it('keeps the approved cap fixed: no second approval, and no further Tranche (reopening is Extended)', async () => {
    const [tranche] = (await env.stack.app.inject({ method: 'GET', url: `/v1/series/${series.id}/tranches`, cookies: env.operator.cookies })).json().items;

    const again = await env.post(`/v1/tranches/${tranche.id}/approve`, env.approver);
    const reopening = await env.post(`/v1/series/${series.id}/tranches`, env.operator, { cap: '90000000000' });

    expect(again.statusCode).toBe(409);
    expect(reopening.statusCode).toBe(409);
    expect(reopening.json()).toMatchObject({ type: 'urn:rd-v2:problem:tranche-exists' });
    expect([...capOnLedger().values()].map((t) => t.cap)).toEqual([500000000000000n]);
  });
});

describe('a Tranche approval whose answer from the ledger is missing or a refusal', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let n = 0;
  beforeAll(async () => {
    env = await biStack();
  });
  afterAll(() => env.stack.stop());
  afterEach(() => Object.assign(env.script, { refuse: undefined, queue: undefined, down: undefined }));

  const pendingTranche = async () => {
    const series = await env.approvedSeries(++n);
    await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE');
    return (await env.post(`/v1/series/${series.id}/tranches`, env.operator, { cap: '50000000000' })).json().id as string;
  };
  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const res = await env.post(`/v1/tranches/${id}/${decision}`, env.approver);
    return res.statusCode === 200 ? res.json().status : res.json().type.replace('urn:rd-v2:problem:', '');
  };

  it('is unknown, not refused, when the reply is lost: it cannot be rejected, and approving again records it without a second write', async () => {
    const id = await pendingTranche();
    env.script.submitted = [];
    env.script.interrupt = { method: 'sendToHook', after: true };

    expect(await decide(id, 'approve')).toBe('approval-outcome-unknown');
    expect(await decide(id, 'reject')).toBe('approval-sent');
    expect(await decide(id, 'approve')).toBe('APPROVED');

    expect(env.script.submitted).toEqual(['sendToHook']);
  });

  it('cannot be rejected while it is pending on the ledger or the node does not answer', async () => {
    const id = await pendingTranche();
    env.script.queue = 'sendToHook';
    expect(await decide(id, 'approve')).toBe('approval-outcome-unknown');
    expect(await decide(id, 'reject')).toBe('approval-sent');
    env.script.down = true;
    expect(await decide(id, 'reject')).toBe('approval-outcome-unknown');
    env.script.down = false;
    env.script.queue = undefined;
    env.ledger.flush();

    expect(await decide(id, 'approve')).toBe('APPROVED');
  });

  it('can be rejected once the hook refused it, or approved again once the cause is gone', async () => {
    const [rejected, approved] = [await pendingTranche(), await pendingTranche()];
    env.script.refuse = /approve-tranche$/;
    for (const id of [rejected, approved]) expect(await decide(id, 'approve')).toBe('tranche-not-approved');

    expect(await decide(rejected, 'reject')).toBe('REJECTED');
    await env.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now()');
    expect(await decide(approved, 'approve')).toBe('APPROVED');
  });
});

describe('a bank backend discovers a deployed Series (AC-02.6)', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let bank: Awaited<ReturnType<typeof startStack>>;
  let viewer: Session;
  let bankIpfs: ReturnType<typeof scriptedIpfs>;
  beforeAll(async () => {
    env = await biStack();
    bankIpfs = scriptedIpfs(env.swarm);
    // One ledger and one private swarm: what BI registers and pins, the bank's nodes see.
    bank = await startStack(
      'bank',
      { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, env.ledger), ipfs: bankIpfs },
      { assetRegistryAddress: env.registry, registryPollMs: 20 },
    );
    viewer = await bank.signIn('bank.viewer');
  });
  afterAll(async () => {
    await bank.stop();
    await env.stack.stop();
  });

  it('lists it from the registry with its terms version, module version, trading cutoff and Maturity, and shows its verified terms', async () => {
    const series = await env.approvedSeries(1);
    const active = await env.until(await env.deploy(series.id), (i) => i.status === 'ACTIVE');

    let found;
    for (let i = 0; i < 300 && found?.status !== 'ACTIVE'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      found = (await bank.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: viewer.cookies })).json().items?.find((i: { seriesCode: string }) => i.seriesCode === 'SRBI-001');
    }
    const terms = (await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${active.instanceId}/terms`, cookies: viewer.cookies })).json();

    expect(found).toMatchObject({
      instanceId: active.instanceId,
      seriesCode: 'SRBI-001',
      status: 'ACTIVE',
      termsVersion: '1',
      termsManifestCid: series.inForce.termsManifestCid,
      moduleVersion: 'cashflow-module/1.0.0',
      tradingCutoff: '2027-07-07T17:00:00.000Z',
      maturityDate: '2027-07-08T17:00:00.000Z',
      freezeWindow: null,
    });
    expect(terms).toMatchObject({ seriesCode: 'SRBI-001', termsVersion: '1', bdtCid: series.inForce.bdtCid, verified: true, problems: [] });
    // §2.5: the manifest references the Business Calendar and the version the terms were approved under.
    expect(terms.manifest).toMatchObject({ businessCalendar: 'IDJA', businessCalendarVersion: 1 });
    // §2.10: the bank's own IPFS node pins the terms it holds, so it can verify them without BI's node (AC-N02.1).
    for (let i = 0; i < 300 && !bankIpfs.pinned.has(series.inForce.bdtCid); i++) await new Promise((r) => setTimeout(r, 10));
    expect([...bankIpfs.pinned]).toEqual(expect.arrayContaining([series.inForce.termsManifestCid, series.inForce.bdtCid]));
    expect(terms.manifest).toMatchObject({ extensionTerms: { tokenSymbol: 'SRBIT1', ledgerScale: 4 } });
  });
});

describe('an SBN Series deploys with the Cashflow Module after the BI Approver and the Issuer Representative (AC-02.2)', () => {
  let env: Awaited<ReturnType<typeof sbnStack>>;
  let bank: Awaited<ReturnType<typeof startStack>>;
  let instanceId: string;
  beforeAll(async () => {
    env = await sbnStack();
    bank = await startStack(
      'bank',
      { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, env.ledger), ipfs: scriptedIpfs(env.swarm) },
      { assetRegistryAddress: env.registry, registryPollMs: 20 },
    );
  });
  afterAll(async () => {
    await bank.stop();
    await env.stack.stop();
  });

  it('has no Asset Instance while only the BI Approver has approved', async () => {
    expect((await env.post(`/v1/series/${env.seriesId}/approve`, env.approver)).json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL' });

    const res = await env.post('/v1/asset-instances', env.operator, { seriesId: env.seriesId });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:series-not-approved' });
  });

  it('deploys through the saga once the Issuer Representative approves, the Cashflow Module installed in its hook', async () => {
    const series = (await env.post(`/v1/series/${env.seriesId}/issuer-approve`, env.issuer)).json();
    expect(series).toMatchObject({ status: 'APPROVED', seriesCode: 'SBN-SIM-001' });

    const active = await env.until(await env.deploy(env.seriesId), (i) => i.status === 'ACTIVE' || i.failure !== null);

    expect(active).toMatchObject({ status: 'ACTIVE', failure: null, seriesCode: 'SBN-SIM-001' });
    instanceId = active.instanceId;
    const hook = env.ledger.hooks.get(active.hook)!;
    expect(hook).toMatchObject({ kind: 'dfabi', active: true });
    expect(hook.keys.notary).toBe(await env.paladin.resolveSigningIdentity(`sbn-sim-001.${active.id}.notary`));
    // Denomination Rp1.000.000 at ledger scale 4.
    expect(hook.denomination).toBe('10000000000');
    expect(env.ledger.moduleOf(hook, 'CashflowModule')).toMatchObject({ hook: active.hook });
    expect(active.steps.find((s: { step: string }) => s.step === 'install-modules').verification).toEqual({ modules: { CashflowModule: active.module } });
    expect(await env.paladin.registryEntry(env.registry, active.instanceId)).toMatchObject({
      status: 'ACTIVE',
      registration: { seriesCode: 'SBN-SIM-001', moduleVersion: 'cashflow-module/1.0.0', termsManifestCid: series.inForce.termsManifestCid },
      // Trading stops at the end of the final coupon's Record Date (11 January WIB); Maturity at the start of 15 January WIB.
      metadata: { tradingCutoff: Date.parse('2029-01-11T17:00:00Z') / 1000, maturityDate: Date.parse('2029-01-14T17:00:00Z') / 1000, freezeWindowStart: 0, freezeWindowEnd: 0 },
    });
  });

  it("gives a bank the SBN presets from the Terms Manifest and BDT document: Denomination Rp1.000.000, ACT/ACT ICMA, semi-annual", async () => {
    const viewer = await bank.signIn('bank.viewer');
    let terms;
    for (let i = 0; i < 300 && terms?.statusCode !== 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      terms = await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${instanceId}/terms`, cookies: viewer.cookies });
    }
    const { bdt, manifest, verified, problems } = terms!.json();

    expect({ verified, problems }).toEqual({ verified: true, problems: [] });
    expect(bdt).toContain('<SpecifiedDenomination><Value>1000000</Value>');
    expect(bdt).toContain('<DayCountFraction>ICMA_ACT/ACT</DayCountFraction>');
    expect(bdt).toContain('<InterestPaymentFrequency>SEMIANNUALLY</InterestPaymentFrequency>');
    expect(bdt).toContain('<InterestType>FIXED</InterestType>');
    expect(manifest).toMatchObject({
      seriesCode: 'SBN-SIM-001',
      extensionTerms: { couponRounding: 'whole-rupiah-per-beneficiary-half-down', recordDateOffsetBusinessDays: 2, ledgerScale: 4, tokenSymbol: 'SBNSIM1' },
      configuration: { contractModule: 'cashflow-module/1.0.0', preset: 'SBN' },
    });
  });

  it('takes its first Tranche through the existing Tranche flow onto the Cashflow Module', async () => {
    const created = await env.post(`/v1/series/${env.seriesId}/tranches`, env.operator, { cap: '5000000000' });
    expect(created.json()).toMatchObject({ trancheReference: 'SBN-SIM-001-T1', status: 'PENDING_APPROVAL' });

    expect((await env.post(`/v1/tranches/${created.json().id}/approve`, env.approver)).json()).toMatchObject({ status: 'APPROVED' });

    const { hook } = (await env.stack.app.inject({ method: 'GET', url: '/v1/asset-instances', cookies: env.operator.cookies })).json().items.find(
      (i: { seriesCode: string }) => i.seriesCode === 'SBN-SIM-001',
    );
    // Rp5.000.000.000 at ledger scale 4.
    expect([...env.ledger.moduleOf(env.ledger.hooks.get(hook)!, 'CashflowModule')!.tranches]).toEqual([[keccakText('SBN-SIM-001-T1'), { cap: 50000000000000n, used: 0n, issued: 0n }]]);
  });
});
