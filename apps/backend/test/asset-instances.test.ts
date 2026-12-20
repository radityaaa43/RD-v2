import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { assertGroupOpenForDeployment } from '../src/deployments.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedBesu } from './scripted-besu.ts';
import type { NotoBaseline } from '../src/config.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';
import { hookContracts } from './issuance-stacks.ts';

/** The ledger writes the saga submitted; BI's lease renewals (spec §9.6) go on alongside them. */
const sagaWrites = (script: PaladinScript) => script.submitted!.filter((m) => m !== 'renewLease');

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 2,
  mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
  businessCalendar: 'IDJA-2026-v1',
};

type Stack = Awaited<ReturnType<typeof startStack>>;

/**
 * A BI stack whose Paladin, Besu and IPFS nodes are scripted, on a ledger where the registry is already deployed. The
 * approved Noto baseline is the ledger's implementation unless `baseline` overrides part of it.
 */
async function biStack(ledger = new ScriptedLedger(), swarm = new Map<string, Uint8Array>(), baseline: Partial<NotoBaseline> = {}) {
  const script: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  const paladin = scriptedPaladin(script, ledger);
  const registry = deployScriptedRegistry(script, ledger, 'bi.asset.registrar');
  const stack = await startStack(
    'bi',
    { paladin, besu: scriptedBesu(ledger), ipfs: scriptedIpfs(swarm) },
    { assetRegistryAddress: registry, registryPollMs: 20, notoBaseline: { ...ledger.baseline, ...baseline }, ...hookContracts },
  );
  return { stack, script, paladin, registry, ledger, swarm };
}

describe('RD Asset Instance under maker-checker', () => {
  let stack: Stack;
  let operator: Session;
  let approver: Session;
  beforeAll(async () => {
    ({ stack } = await biStack());
    operator = await stack.signIn('bi.operator');
    approver = await stack.signIn('bi.approver');
  });
  afterAll(() => stack.stop());

  const post = (url: string, session: Session, payload?: object) => stack.app.inject({ method: 'POST', url, ...session, payload });

  it('is created by a BI Operator as a DRAFT holding the RD attribute schema', async () => {
    const res = await post('/v1/asset-instances', operator, { terms: rdTerms });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ seriesCode: 'RD', status: 'DRAFT', terms: rdTerms, makerId: operator.user.id, checkerId: null });
  });

  it.each([
    ['a currency other than IDR', { ...rdTerms, currency: 'USD' }],
    ['a missing Business Calendar reference', { ...rdTerms, businessCalendar: undefined }],
    ['a fractional ledger scale', { ...rdTerms, ledgerScale: 1.5 }],
    ['a field outside the schema', { ...rdTerms, initialSupply: '1000' }],
  ])('refuses terms with %s', async (_, terms) => {
    expect((await post('/v1/asset-instances', operator, { terms })).statusCode).toBe(400);
  });

  it('moves DRAFT to PENDING_APPROVAL on submission, and only its maker submits', async () => {
    const { id } = (await post('/v1/asset-instances', operator, { terms: rdTerms })).json();

    expect((await post(`/v1/asset-instances/${id}/submit`, approver)).statusCode).toBe(403);
    const res = await post(`/v1/asset-instances/${id}/submit`, operator);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'PENDING_APPROVAL' });
  });

  it('needs a BI Approver other than the maker', async () => {
    const { id } = (await post('/v1/asset-instances', operator, { terms: rdTerms })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);

    expect((await post(`/v1/asset-instances/${id}/approve`, operator)).statusCode).toBe(403);
  });

  it('lets a BI Approver reject a submission back to its maker as a draft, starting no deployment', async () => {
    const { id } = (await post('/v1/asset-instances', operator, { terms: rdTerms })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);

    expect((await post(`/v1/asset-instances/${id}/reject`, operator)).statusCode).toBe(403);
    const res = await post(`/v1/asset-instances/${id}/reject`, approver);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'DRAFT', checkerId: null });
    expect((await post(`/v1/asset-instances/${id}/reject`, approver)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:wrong-status' });
  });
});

/** Polls the instance until `done` holds. */
async function until(stack: Stack, session: Session, id: string, done: (instance: { status: string; failure: string | null }) => boolean) {
  for (let i = 0; i < 200; i++) {
    const instance = (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: session.cookies })).json();
    if (done(instance)) return instance;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`instance ${id} never reached the expected state`);
}

describe('RD Asset Instance deployment saga', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let operator: Session;
  let approver: Session;
  beforeAll(async () => {
    env = await biStack();
    operator = await env.stack.signIn('bi.operator');
    approver = await env.stack.signIn('bi.approver');
  });
  afterAll(() => env.stack.stop());

  const post = (url: string, session: Session) => env.stack.app.inject({ method: 'POST', url, ...session });
  /** Creates, submits and approves an RD Asset Instance; approval starts the saga. */
  const approve = async () => {
    const { id } = (await env.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    const res = await post(`/v1/asset-instances/${id}/approve`, approver);
    expect(res.json()).toMatchObject({ status: 'APPROVED', checkerId: approver.user.id });
    return id as string;
  };

  it('deploys nothing when the Terms Manifest cannot be pinned with a verified CID', async () => {
    env.script.submitted = [];
    // An IPFS node that answers with other bytes than those pinned: the CID check fails before any ledger write.
    const lying = await startStack(
      'bi',
      {
        paladin: scriptedPaladin(env.script, env.ledger),
        besu: scriptedBesu(env.ledger),
        ipfs: { add: async () => 'bafkreicqig7r64j56ichqq2t5axwusstley4wzhr6s2kllvp7s3sbemlei', cat: async () => new Uint8Array() },
      },
      { assetRegistryAddress: env.registry, notoBaseline: env.ledger.baseline, ...hookContracts },
    );
    try {
      const op = await lying.signIn('bi.operator');
      const ap = await lying.signIn('bi.approver');
      const { id } = (await lying.app.inject({ method: 'POST', url: '/v1/asset-instances', ...op, payload: { terms: rdTerms } })).json();
      await lying.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...op });
      await lying.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...ap });

      const stopped = await until(lying, op, id, (i) => i.failure !== null);

      expect(stopped).toMatchObject({ status: 'DEPLOYING', termsManifestCid: null, steps: [] });
      expect(stopped.failure).toMatch(/^pin-terms-manifest/);
      expect(sagaWrites(env.script)).toEqual([]);
    } finally {
      await lying.stop();
    }
  });

  it('runs DEPLOYING through DEPLOYED to ACTIVE, recording every step', async () => {
    const id = await approve();

    const active = await until(env.stack, operator, id, (i) => i.status === 'ACTIVE');

    expect(active.steps.map((s: { step: string }) => s.step)).toEqual([
      'pin-terms-manifest',
      'resolve-signing-identities',
      'create-hook-group',
      'deploy-core-hook',
      'deploy-policy-module',
      'deploy-obligation-module',
      'deploy-servicing-module',
      'install-modules',
      'deploy-noto',
      'verify-noto',
      'bind-noto',
      'initialize-policy',
      'register-instance',
      'activate',
    ]);
    for (const step of active.steps.filter((s: { step: string }) => !['pin-terms-manifest', 'resolve-signing-identities', 'verify-noto'].includes(s.step))) {
      expect(step).toMatchObject({
        deploymentReference: `asset-instance/${id}/${step.step}`,
        transactionId: expect.any(String),
        receipt: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), blockNumber: expect.any(Number) },
        verification: expect.any(Object),
      });
    }
    expect(active).toMatchObject({ group: expect.any(String), hook: expect.any(String), noto: expect.any(String), failure: null, stoppedAt: null });
    expect(active.steps.map((s: { name: string }) => s.name)).toEqual([
      'Pin the Terms Manifest',
      'Resolve Signing Identities',
      'Create the hook group',
      'Deploy the core hook',
      'Deploy the policy module',
      'Deploy the obligation module',
      'Deploy the servicing module',
      'Install the modules in the hook',
      'Deploy Noto',
      'Verify Noto',
      'Bind Noto to the hook',
      'Initialize policy',
      'Register in AssetRegistry',
      'Activate',
    ]);
    expect(sagaWrites(env.script)).toEqual([
      'createHookGroup',
      'deployCoreHook',
      'deployModule',
      'deployModule',
      'deployModule',
      'sendToHook',
      'deployNoto',
      'sendToHook',
      'sendToHook',
      'registerInstance',
      'sendToHook',
    ]);
  });

  it('binds the pinned Terms Manifest on the registry, and completing deployment does not change its CID', async () => {
    const { items } = (await env.stack.app.inject({ method: 'GET', url: '/v1/asset-instances', cookies: operator.cookies })).json();
    const active = items.find((i: { status: string }) => i.status === 'ACTIVE');
    const pinned = (await env.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${active.id}`, cookies: operator.cookies })).json()
      .steps[0];

    const entry = await env.paladin.registryEntry(env.registry, active.instanceId);

    expect(pinned.deploymentReference).toBe(active.termsManifestCid);
    expect(entry).toMatchObject({ status: 'ACTIVE', registration: { seriesCode: 'RD', termsManifestCid: active.termsManifestCid } });
    const manifest = JSON.parse(new TextDecoder().decode(env.swarm.get(active.termsManifestCid)));
    expect(manifest).toEqual({
      manifestVersion: '1',
      product: 'RD',
      seriesCode: 'RD',
      termsVersion: '1',
      rdAttributes: {
        tokenName: 'Rupiah Digital',
        symbol: 'RD',
        currency: 'IDR',
        ledgerScale: 2,
        mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
      },
      businessCalendar: 'IDJA-2026-v1',
    });
  });
});

describe('an interrupted or abandoned deployment (AC-02.4)', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let operator: Session;
  let approver: Session;
  beforeEach(async () => {
    env = await biStack();
    operator = await env.stack.signIn('bi.operator');
    approver = await env.stack.signIn('bi.approver');
  });
  afterEach(() => env.stack.stop());

  const post = (url: string, session: Session) => env.stack.app.inject({ method: 'POST', url, ...session });
  const approve = async () => {
    const { id } = (await env.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    const approval = await post(`/v1/asset-instances/${id}/approve`, approver);
    if (approval.statusCode !== 200) expect(approval.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:series-has-live-instance' });
    return id as string;
  };
  const stopped = (id: string) => until(env.stack, operator, id, (i) => i.failure !== null);
  const active = (id: string) => until(env.stack, operator, id, (i) => i.status === 'ACTIVE');

  it('resumes from its last step without repeating the steps already done', async () => {
    env.script.interrupt = { method: 'deployNoto' };
    const id = await approve();
    const before = await stopped(id);
    expect(before.failure).toMatch(/^deploy-noto/);
    expect(before.stoppedAt).toBe('Deploy Noto');
    expect(before.steps.map((s: { step: string }) => s.step)).toEqual([
      'pin-terms-manifest',
      'resolve-signing-identities',
      'create-hook-group',
      'deploy-core-hook',
      'deploy-policy-module',
      'deploy-obligation-module',
      'deploy-servicing-module',
      'install-modules',
    ]);

    expect((await post(`/v1/asset-instances/${id}/deploy`, operator)).statusCode).toBe(202);
    const after = await active(id);

    expect(after.steps.slice(0, before.steps.length)).toEqual(before.steps);
    expect(env.script.submitted!.filter((m) => m === 'createHookGroup' || m === 'deployCoreHook')).toEqual(['createHookGroup', 'deployCoreHook']);
  });

  it('finds a write whose reply was lost by its idempotency key, so the resumed run sends no second Noto', async () => {
    env.script.interrupt = { method: 'deployNoto', after: true };
    const id = await approve();
    await stopped(id);

    await post(`/v1/asset-instances/${id}/deploy`, operator);
    await active(id);

    expect(env.script.submitted!.filter((m) => m === 'deployNoto')).toEqual(['deployNoto']);
    expect(env.ledger.notos.size).toBe(1);
  });

  it('sends a step the ledger refused again under a new key, which its step record names', async () => {
    env.script.refuse = /\/(bind-noto|register-instance)$/;
    const id = await approve();
    for (const step of ['bind-noto', 'register-instance']) {
      expect((await until(env.stack, operator, id, (i) => !!i.failure?.startsWith(step))).failure).toMatch(/Scripted/);
      await env.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now()');
      await post(`/v1/asset-instances/${id}/deploy`, operator);
    }

    const { steps } = await active(id);

    const referenceOf = (step: string) => steps.find((s: { step: string }) => s.step === step).deploymentReference;
    expect(referenceOf('bind-noto')).toBe(`asset-instance/${id}/bind-noto/retry-1`);
    expect(referenceOf('register-instance')).toBe(`asset-instance/${id}/register-instance/retry-1`);
    expect(referenceOf('activate')).toBe(`asset-instance/${id}/activate`);
  });

  it('cannot be abandoned while a registration sent again after a refusal is still pending on the ledger', async () => {
    env.script.refuse = /\/register-instance$/;
    const id = await approve();
    await stopped(id);
    await env.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now()');
    env.script.queue = 'registerInstance';
    await post(`/v1/asset-instances/${id}/deploy`, operator);
    await until(env.stack, operator, id, (i) => i.failure !== null && !i.failure.includes('Scripted'));

    expect((await post(`/v1/asset-instances/${id}/abandon`, operator)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:not-abandonable' });
  });

  it('resumes on its own when the backend restarts', async () => {
    env.script.interrupt = { method: 'registerInstance' };
    const id = await approve();
    await stopped(id);

    // A second backend on the same database stands in for the restarted one.
    const restarted = await buildApp({
      config: { ...env.stack.config },
      pool: env.stack.pool,
      paladin: scriptedPaladin(env.script, env.ledger),
      besu: scriptedBesu(env.ledger),
      ipfs: scriptedIpfs(env.swarm),
    });
    await restarted.ready();
    try {
      await active(id);
    } finally {
      await restarted.close();
    }
  });

  it('never yields two active Asset Instances: concurrent runs and a second approval are refused', async () => {
    env.script.interrupt = { method: 'deployNoto' };
    const first = await approve();
    await stopped(first);

    const resumes = await Promise.all([1, 2, 3].map(() => post(`/v1/asset-instances/${first}/deploy`, operator)));
    await active(first);
    const second = await approve();

    // A request that arrives once the instance is ACTIVE meets the deployment gate instead.
    for (const r of resumes) expect([202, 409]).toContain(r.statusCode);
    expect(sagaWrites(env.script)).toEqual([
      'createHookGroup',
      'deployCoreHook',
      'deployModule',
      'deployModule',
      'deployModule',
      'sendToHook',
      'deployNoto',
      'sendToHook',
      'sendToHook',
      'registerInstance',
      'sendToHook',
    ]);
    const { items } = (await env.stack.app.inject({ method: 'GET', url: '/v1/asset-instances', cookies: operator.cookies })).json();
    expect(items.find((i: { id: string }) => i.id === second).status).toBe('PENDING_APPROVAL');
    expect(items.map((i: { status: string }) => i.status).sort()).toEqual(['ACTIVE', 'PENDING_APPROVAL']);
    expect(env.ledger.hooks.size).toBe(1);
  });

  it('stays inactive and unregistered once abandoned, and lets a new instance take its place', async () => {
    env.script.interrupt = { method: 'sendToHook' };
    const abandoned = await approve();
    const { instanceId } = await stopped(abandoned);

    const res = await post(`/v1/asset-instances/${abandoned}/abandon`, operator);
    expect(res.json()).toMatchObject({ status: 'ABANDONED' });
    expect((await post(`/v1/asset-instances/${abandoned}/deploy`, operator)).statusCode).toBe(409);
    expect((await env.paladin.registryEntry(env.registry, instanceId)).status).toBe('NONE');

    const replacement = await approve();
    await active(replacement);
    expect((await env.paladin.registryEntry(env.registry, instanceId)).status).toBe('NONE');
  });

  it('cannot be abandoned while its registration is still pending on the ledger', async () => {
    env.script.queue = 'registerInstance';
    const id = await approve();
    await stopped(id);

    const res = await post(`/v1/asset-instances/${id}/abandon`, operator);
    env.script.queue = undefined;

    expect(res.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:not-abandonable' });
  });

  it('cannot be abandoned once the registry holds it, even when the registration reply was lost', async () => {
    env.script.interrupt = { method: 'registerInstance', after: true };
    const id = await approve();
    await stopped(id);

    const res = await post(`/v1/asset-instances/${id}/abandon`, operator);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:not-abandonable' });
  });
});

describe('Noto verification against the approved baseline (spec §5.1 step 8)', () => {
  it.each([
    ['implementation address', { implementation: '0x000000000000000000000000000000000000dead' }],
    ['implementation bytecode hash', { codeHash: `0x${'ab'.repeat(32)}` }],
  ])('stops before binding Noto when its %s is not the approved one', async (_, baseline) => {
    const env = await biStack(new ScriptedLedger(), new Map(), baseline);
    try {
      const operator = await env.stack.signIn('bi.operator');
      const approver = await env.stack.signIn('bi.approver');
      const { id } = (await env.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
      await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
      await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });

      const stopped = await until(env.stack, operator, id, (i) => i.failure !== null);

      expect(stopped.failure).toMatch(/^verify-noto: Noto implementation is not the approved baseline/);
      expect(env.script.submitted!.filter((m) => m === 'sendToHook')).toHaveLength(1); // the modules, installed before Noto exists
    } finally {
      await env.stack.stop();
    }
  });
});

describe('the deployment gate (T11-B)', () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let operator: Session;
  let instance: { id: string; group: string; hook: string };
  beforeAll(async () => {
    env = await biStack();
    operator = await env.stack.signIn('bi.operator');
    const approver = await env.stack.signIn('bi.approver');
    const { id } = (await env.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    instance = await until(env.stack, operator, id, (i) => i.status === 'ACTIVE');
  });
  afterAll(() => env.stack.stop());

  it('refuses, and audits, a deployment request for an activated Asset Instance', async () => {
    const before = sagaWrites(env.script).length;

    const res = await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${instance.id}/deploy`, ...operator });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:group-activated' });
    expect(sagaWrites(env.script).length).toBe(before);
    const { rows } = await env.stack.pool.query(`SELECT outcome FROM audit_event WHERE action = 'deploy-asset-instance'`);
    expect(rows).toEqual([{ outcome: 'refused' }]);
  });

  it('refuses any deployment into the activated hook group', async () => {
    const step = (
      await env.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${instance.id}`, cookies: operator.cookies })
    ).json().steps.find((s: { step: string }) => s.step === 'create-hook-group');

    await expect(
      assertGroupOpenForDeployment(env.stack.pool, env.paladin, { id: step.verification.groupId, address: instance.group }),
    ).rejects.toMatchObject({ type: 'urn:rd-v2:problem:group-activated' });
  });
});

describe("a bank backend's registry listener (AC-02.6)", () => {
  let env: Awaited<ReturnType<typeof biStack>>;
  let bank: Stack;
  let viewer: Session;
  let bankSwarm: Map<string, Uint8Array>;
  beforeAll(async () => {
    env = await biStack();
    bankSwarm = env.swarm; // one private swarm: what BI pins, the bank's node fetches
    bank = await startStack(
      'bank',
      { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, env.ledger), ipfs: scriptedIpfs(bankSwarm) },
      { assetRegistryAddress: env.registry, registryPollMs: 20 },
    );
    viewer = await bank.signIn('bank.viewer');
  });
  afterAll(async () => {
    await bank.stop();
    await env.stack.stop();
  });

  const registryPage = async () => (await bank.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: viewer.cookies })).json();
  const discovered = async (status: string) => {
    for (let i = 0; i < 200; i++) {
      const found = (await registryPage()).items?.find((r: { status: string }) => r.status === status);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`the bank never saw an instance ${status}`);
  };

  it('discovers the new Asset Instance from registry events, then follows it to ACTIVE by reconciliation', async () => {
    // Hold the saga before activation, so the bank first sees the instance DEPLOYED.
    env.script.interrupt = { method: 'sendToHook', skip: 3 };
    const operator = await env.stack.signIn('bi.operator');
    const approver = await env.stack.signIn('bi.approver');
    const { id } = (await env.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const deployed = await until(env.stack, operator, id, (i) => i.failure !== null);
    expect(deployed.status).toBe('DEPLOYED');

    expect(await discovered('DEPLOYED')).toMatchObject({
      instanceId: deployed.instanceId,
      seriesCode: 'RD',
      termsManifestCid: deployed.termsManifestCid,
      noto: deployed.noto,
      group: deployed.group,
      hook: deployed.hook,
    });

    await env.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/deploy`, ...operator });
    expect(await discovered('ACTIVE')).toMatchObject({ instanceId: deployed.instanceId });
    expect((await registryPage()).items).toHaveLength(1);
  });

  it("fetches the Terms Manifest by CID from the bank's own IPFS node, verified against the CID", async () => {
    const { termsManifestCid } = await discovered('ACTIVE');

    const res = await bank.app.inject({ method: 'GET', url: `/v1/terms-manifests/${termsManifestCid}`, cookies: viewer.cookies });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ product: 'RD', rdAttributes: { tokenName: 'Rupiah Digital', currency: 'IDR', ledgerScale: 2 } });
  });

  it('refuses a Terms Manifest whose bytes do not match its CID', async () => {
    const { termsManifestCid } = await discovered('ACTIVE');
    const genuine = bankSwarm.get(termsManifestCid)!;
    bankSwarm.set(termsManifestCid, new TextEncoder().encode('{"product":"RD","rdAttributes":{"ledgerScale":0}}'));
    try {
      const res = await bank.app.inject({ method: 'GET', url: `/v1/terms-manifests/${termsManifestCid}`, cookies: viewer.cookies });

      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:terms-manifest-unverified' });
    } finally {
      bankSwarm.set(termsManifestCid, genuine);
    }
  });
});
