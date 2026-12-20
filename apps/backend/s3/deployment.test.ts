// S3 (spec §11.2): the RD Asset Instance deployment saga (spec §5.1) through BI's backend against the devnet's real
// Paladin nodes and private IPFS swarm: AC-02.4, AC-02.5 activation, AC-02.6 discovery by a bank backend, T11-A, T11-B.
// S3 tests may call the SDK and node RPC directly. Each run deploys its own AssetRegistry, so runs never meet.
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { id as keccakText, Interface, randomBytes, hexlify } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { assertGroupOpenForDeployment, instanceNotary } from '../src/deployments.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { besuAdapter } from '../src/besu.ts';
import { documentCid, ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter, type PaladinAdapter } from '../src/paladin.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployContracts, type LedgerContracts, nodeOf, paladinOf, runId as run } from './devnet.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 2,
  mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
  businessCalendar: 'IDJA-2026-v1',
};

/** Wraps the real adapter so a test can interrupt one call: before it reaches the node, or after (the reply is lost). */
function interruptible(adapter: PaladinAdapter) {
  const plan: { method?: keyof PaladinAdapter; after?: boolean; lost?: unknown } = {};
  const wrapped = Object.fromEntries(
    Object.entries(adapter).map(([name, fn]: [string, (...args: unknown[]) => Promise<unknown>]) => [
      name,
      async (...args: unknown[]) => {
        if (plan.method !== name) return fn(...args);
        plan.method = undefined;
        if (!plan.after) throw new Error(`${name} interrupted (S3)`);
        plan.lost = await fn(...args);
        throw new Error(`${name} reply lost (S3)`);
      },
    ]),
  ) as unknown as PaladinAdapter;
  return { adapter: wrapped, plan };
}

type Stack = Awaited<ReturnType<typeof startStack>>;

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('RD Asset Instance deployment on the devnet', () => {
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const { adapter, plan } = interruptible(biPaladin);
  let registry: string;
  let contracts: LedgerContracts;
  let biStack: Stack;
  let operator: Session;
  let approver: Session;

  beforeAll(async () => {
    contracts = await deployContracts('deployment');
    registry = contracts.assetRegistryAddress;
    biStack = await startStack(
      'bi',
      { paladin: adapter, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl) },
      { ...contracts, registryPollMs: 2000, notoBaseline: await approvedNotoBaseline() },
    );
    operator = await biStack.signIn('bi.operator');
    approver = await biStack.signIn('bi.approver');
  }, minutes(3));
  afterAll(() => biStack?.stop());

  const instance = async (id: string) =>
    (await biStack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
  const approve = async () => {
    const { id } = (await biStack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    const approval = await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    expect(approval.json()).toMatchObject({ status: 'APPROVED' });
    return id as string;
  };
  let deployed: {
    id: string;
    instanceId: string;
    termsManifestCid: string;
    group: string;
    hook: string;
    noto: string;
    steps: { step: string; transactionId: string | null; verification: Record<string, unknown> }[];
  };
  const groupOf = (d: typeof deployed) => ({ id: d.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId as string, address: d.group });

  test('an abandoned deployment stays inactive and unregistered (AC-02.4)', async () => {
    plan.method = 'deployCoreHook';
    const id = await approve();
    const stopped = await until(() => instance(id), (i) => i.failure !== null);
    expect(stopped.failure).toMatch(/^deploy-core-hook/);

    const abandoned = await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/abandon`, ...operator });

    expect(abandoned.json()).toMatchObject({ status: 'ABANDONED', hook: null, noto: null });
    expect((await biPaladin.registryEntry(registry, stopped.instanceId)).status).toBe('NONE');
  }, minutes(5));

  test('deploys and activates RD; an interrupted Noto deployment resumes from its last step without a second Noto (AC-02.4)', async () => {
    plan.method = 'deployNoto';
    plan.after = true;
    const id = await approve();
    const stopped = await until(() => instance(id), (i) => i.failure !== null);
    expect(stopped.failure).toMatch(/^deploy-noto/);
    plan.after = false;
    const lostNoto = plan.lost as { transactionId: string; contractAddress: string };

    await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/deploy`, ...operator });
    deployed = await until(() => instance(id), (i) => i.status === 'ACTIVE' || (i.failure !== null && !i.failure.startsWith('deploy-noto')), minutes(10));

    expect(deployed).toMatchObject({ status: 'ACTIVE', failure: null, noto: lostNoto.contractAddress });
    expect(deployed.steps.find((s) => s.step === 'deploy-noto')!.transactionId).toBe(lostNoto.transactionId);
    expect(deployed.steps.slice(0, stopped.steps.length)).toEqual(stopped.steps);
    expect(deployed.steps.map((s) => s.step)).toHaveLength(14);
  }, minutes(15));

  test('activation and the registry DEPLOYED → ACTIVE change happened in one transition; the CID is the pinned manifest (AC-02.5)', async () => {
    const entry = await biPaladin.registryEntry(registry, deployed.instanceId);
    const activation = deployed.steps.find((s) => s.step === 'activate')!;

    expect(entry).toMatchObject({
      status: 'ACTIVE',
      registration: { seriesCode: 'RD', termsManifestCid: deployed.termsManifestCid, noto: expect.any(String), group: expect.any(String) },
    });
    expect(entry.registration.group.toLowerCase()).toBe(deployed.group.toLowerCase());
    expect(activation.verification).toEqual({ registryStatus: 'ACTIVE', hookActive: true });
    expect(await biPaladin.hookActive(groupOf(deployed), deployed.hook)).toBe(true);
    const manifest = await ipfsAdapter(bi.ipfsUrl).cat(deployed.termsManifestCid);
    expect(documentCid(manifest)).toBe(deployed.termsManifestCid);
  });

  test('a hook refuses activation until its modules are installed and bi.policy.admin has initialized policy', async () => {
    const key = `${run}/uninitialized`;
    const notary = instanceNotary('RD', keccakText(key).slice(2, 34));
    const group = await biPaladin.createHookGroup(`${key}/group`, notary);
    const hook = (
      await biPaladin.deployCoreHook(`${key}/hook`, group, {
        deployer: rdSigningIdentities.deployment,
        notary,
        minter: rdSigningIdentities.minter,
        conversionRegistrar: rdSigningIdentities.conversionRegistrar,
        policyAdmin: rdSigningIdentities.policyAdmin,
        redemptionDelegate: rdSigningIdentities.redemption,
        couponServicer: rdSigningIdentities.couponServicer,
        operator: rdSigningIdentities.operator,
        approver: rdSigningIdentities.approver,
        keyRecovery: rdSigningIdentities.keyRecovery,
        recovery: rdSigningIdentities.recovery,
        registry,
        leaseGuard: contracts.leaseGuardAddress,
        mandateGuard: contracts.mandateGuardAddress,
        awardPayments: contracts.awardPaymentsAddress,
        instanceId: keccakText(key),
      })
    ).contractAddress!;
    const noto = (
      await biPaladin.deployNoto(`${key}/noto`, { deployer: rdSigningIdentities.deployment, notary, name: 'S3', symbol: 'S3', group, hook })
    ).contractAddress!;
    await biPaladin.sendToHook(`${key}/bind`, group, hook, rdSigningIdentities.deployment, 'bindNoto', [noto]);

    const refused = biPaladin.sendToHook(`${key}/activate`, group, hook, rdSigningIdentities.deployment, 'activate', []);

    await expect(refused).rejects.toThrow(new RegExp(`NotReady|${keccakText('NotReady()').slice(2, 10)}`));
    expect(await biPaladin.hookActive(group, hook)).toBe(false);
  }, minutes(10));

  test('the deployment gate refuses any deployment into the activated hook group through the backend (T11-B)', async () => {
    const res = await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${deployed.id}/deploy`, ...operator });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:group-activated' });
    await expect(assertGroupOpenForDeployment(biStack.pool, biPaladin, groupOf(deployed))).rejects.toMatchObject({
      type: 'urn:rd-v2:problem:group-activated',
    });
  });

  test('every unauthorized deployment path tried against the activated group is refused or has no accepted effect (T11-A)', async () => {
    // Worst case: the intruder on a bank node knows the group id, its address and every contract address.
    const bank = paladinOf('bri');
    const intruder = `${run}.intruder`;
    const group = groupOf(deployed);
    const rogue = '0x60006000f3'; // returns empty code

    // 1. Deploy into the group through the bank node's privacy-group API: the node holds no record of the group.
    await expect(
      bank.pgroup.sendTransaction({ domain: 'pente', group: group.id, from: intruder, bytecode: rogue, function: { type: 'constructor', inputs: [] } }),
    ).rejects.toThrow();

    /** Refused: the node will not submit it because its gas estimate reverts (PD012216, or PD012221 with revert data it
     *  has no error ABI for), or the ledger reverts it. */
    const expectRefused = async (send: () => Promise<string>) => {
      const sent = await send().catch((err: unknown) => err as Error);
      if (sent instanceof Error) return expect(sent.message).toMatch(/PD012216|PD012221/);
      expect(await bank.pollForReceipt(sent, minutes(2))).toMatchObject({ success: false });
    };

    // 2. A public Pente transition with no endorsements, carrying the registry activation as its external call.
    const transition = new Interface([
      'function transition(bytes32 txId, (bytes32[] inputs, bytes32[] reads, bytes32[] outputs, bytes32[] info) states, (address contractAddress, bytes encodedCall)[] externalCalls, bytes[] signatures)',
    ]);
    const activateCall = new Interface(['function activate(bytes32 instanceId)']).encodeFunctionData('activate', [deployed.instanceId]);
    await expectRefused(() =>
      bank.ptx.sendTransaction({
        type: TransactionType.PUBLIC,
        abi: transition.fragments.map((f) => JSON.parse(f.format('json'))),
        function: 'transition',
        from: intruder,
        to: group.address,
        data: {
          txId: hexlify(randomBytes(32)),
          states: { inputs: [], reads: [], outputs: [], info: [] },
          externalCalls: [{ contractAddress: registry, encodedCall: activateCall }],
          signatures: [],
        },
      }),
    );

    // 3. The registry's activation called directly from the bank node: only the bound group may make it.
    await expectRefused(() =>
      bank.ptx.sendTransaction({
        type: TransactionType.PUBLIC,
        abi: [JSON.parse(new Interface(['function activate(bytes32 instanceId)']).getFunction('activate')!.format('json'))],
        function: 'activate',
        from: intruder,
        to: registry,
        data: { instanceId: deployed.instanceId },
      }),
    );

    // No accepted effect: the instance, its hook and its group are as the saga left them.
    expect((await biPaladin.registryEntry(registry, deployed.instanceId)).status).toBe('ACTIVE');
    expect(await biPaladin.hookActive(group, deployed.hook)).toBe(true);
    // Not run: the raw ptx_sendTransaction route from a bank node (Gate A B5, B9, B10). It left a non-member node in a
    // permanent sequencer loop on the shared network (#18) and would take the shared devnet down for every agent.
  }, minutes(6));

  test("a bank backend discovers the instance from AssetRegistry events, with no address entered, and fetches its Terms Manifest by CID (AC-02.6 at S3)", async () => {
    const bank = await startStack(
      'bank',
      { paladin: paladinAdapter(bri.paladinUrl), ipfs: ipfsAdapter(bri.ipfsUrl) },
      { ...contracts, registryPollMs: 2000 },
    );
    try {
      const viewer = await bank.signIn('bank.viewer');
      const page = await until(
        async () => (await bank.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: viewer.cookies })).json(),
        (p) => p.items?.some((i: { status: string }) => i.status === 'ACTIVE'),
        minutes(2),
      );

      expect(page.items).toEqual([
        expect.objectContaining({ instanceId: deployed.instanceId, seriesCode: 'RD', status: 'ACTIVE', termsManifestCid: deployed.termsManifestCid }),
      ]);
      expect(page.items[0].noto.toLowerCase()).toBe(deployed.noto.toLowerCase());
      const manifest = await bank.app.inject({ method: 'GET', url: `/v1/terms-manifests/${deployed.termsManifestCid}`, cookies: viewer.cookies });
      expect(manifest.json()).toMatchObject({ product: 'RD', rdAttributes: { tokenName: 'Rupiah Digital', currency: 'IDR' } });
    } finally {
      await bank.stop();
    }
  }, minutes(4));
});
