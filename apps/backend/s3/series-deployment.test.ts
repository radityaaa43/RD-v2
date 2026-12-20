// S3 (spec §11.2): SRBI Series deployed as dynamic Asset Instances (#91, spec §2.2, §4.2, §5.1) through BI's backend
// against the devnet's real Paladin nodes and private IPFS swarm: the bond steps, an interrupted deployment resumed
// (AC-02.4), a second Series from the same Product with no code change (AC-N01.1 at S3), the first Tranche approved on
// the hook, and two bank backends (Bank BRI and Bank Mandiri nodes) discovering both Series with their terms (AC-02.6). Each run deploys its own AssetRegistry
// and settlement guard, so runs never meet.
import { readFileSync } from 'node:fs';
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { instanceNotary } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter, type PaladinAdapter } from '../src/paladin.ts';
import { startStack, type Session } from '../test/stack.ts';
import { type Abi, approvedNotoBaseline, deployContracts, fn, type LedgerContracts, leaseForTheRun, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';
import { deployInstance, rdTerms } from './settlement-fixture.ts';

const bi = nodeOf('bi');
const minutes = (n: number) => n * 60_000;

// 8 July 2027 is a holiday, so the business day before the 9 July Maturity is 7 July.
const calendar = {
  identifier: 'IDJA',
  version: 1,
  effectiveDate: '2026-01-01',
  timezone: 'Asia/Jakarta',
  businessDays: [1, 2, 3, 4, 5],
  cutOffWarning: '23:59',
  holidays: [{ date: '2027-07-08', name: 'S3 holiday' }],
};
const metadata = { tradingCutoff: Date.parse('2027-07-07T17:00:00Z') / 1000, maturityDate: Date.parse('2027-07-08T17:00:00Z') / 1000, freezeWindowStart: 0, freezeWindowEnd: 0, suspended: false };

/** Wraps the real adapter so the next call of one method loses its reply after reaching the node. */
function interruptible(adapter: PaladinAdapter) {
  const plan: { method?: keyof PaladinAdapter } = {};
  const wrapped = Object.fromEntries(
    Object.entries(adapter).map(([name, call]: [string, (...args: unknown[]) => Promise<unknown>]) => [
      name,
      async (...args: unknown[]) => {
        if (plan.method !== name) return call(...args);
        plan.method = undefined;
        await call(...args);
        throw new Error(`${name} reply lost (S3)`);
      },
    ]),
  ) as unknown as PaladinAdapter;
  return { adapter: wrapped, plan };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

type Instance = { id: string; instanceId: string; seriesCode: string; status: string; failure: string | null; group: string; module: string; hook: string; noto: string; termsManifestCid: string; steps: { step: string; verification: Record<string, unknown> }[] };

describe('SRBI Series deployment on the devnet', () => {
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const { adapter, plan } = interruptible(biPaladin);
  let contracts: LedgerContracts;
  let registry: string;
  let biStack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  let product: { id: string };
  const deployed: Instance[] = [];

  beforeAll(async () => {
    contracts = await deployContracts('series-deployment', leaseForTheRun);
    registry = contracts.assetRegistryAddress;
    biStack = await startStack(
      'bi',
      { paladin: adapter, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl) },
      { ...contracts, registryPollMs: 2000, notoBaseline: await approvedNotoBaseline() },
    );
    await biStack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    operator = await biStack.signIn('bi.operator');
    approver = await biStack.signIn('bi.approver');
    await deployInstance(biStack.app, operator, approver, { terms: rdTerms }); // a Series is paid in RD, so RD comes first
    product = (await post('/v1/products', operator, { name: `SRBI ${run}`, preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).json();
    await post(`/v1/products/${product.id}/approve`, approver);
  }, minutes(15));
  afterAll(() => biStack?.stop());

  const post = (url: string, session: Session, payload?: object) => biStack.app.inject({ method: 'POST', url, ...session, payload });
  const instance = async (id: string): Promise<Instance> => (await biStack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
  const deploySeries = async (n: number) => {
    const terms = { name: `SRBI ${run} ${n}`, tokenSymbol: `SRBIS${n}`, issueDate: '2027-01-08', maturityDate: '2027-07-09' };
    const { id: seriesId } = (await post('/v1/series', operator, { productId: product.id, terms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    expect((await post(`/v1/series/${seriesId}/approve`, approver)).json()).toMatchObject({ status: 'APPROVED' });
    const { id } = (await post('/v1/asset-instances', operator, { seriesId })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    expect((await post(`/v1/asset-instances/${id}/approve`, approver)).json()).toMatchObject({ status: 'APPROVED' });
    return { id: id as string, seriesId: seriesId as string };
  };
  const groupOf = (i: Instance) => ({ id: i.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId as string, address: i.group });

  test('deploys an approved Series with the bond steps; a lost module deployment reply resumes without a second module (AC-02.4)', async () => {
    plan.method = 'deployModule';
    const { id, seriesId } = await deploySeries(1);
    const stopped = await until(() => instance(id), (i) => i.failure !== null);
    expect(stopped.failure).toMatch(/^deploy-module/);

    await post(`/v1/asset-instances/${id}/deploy`, operator);
    const active = await until(() => instance(id), (i) => i.status === 'ACTIVE' || (i.failure !== null && !i.failure.startsWith('deploy-module')), minutes(15));
    const second = (await post('/v1/asset-instances', operator, { seriesId })).json();
    await post(`/v1/asset-instances/${second.id}/submit`, operator);
    const refused = await post(`/v1/asset-instances/${second.id}/approve`, approver);

    expect(active).toMatchObject({ status: 'ACTIVE', failure: null, seriesCode: 'SRBI-001' });
    expect(active.steps).toHaveLength(13);
    expect(active.steps.find((s) => s.step === 'install-modules')!.verification).toEqual({ modules: { CashflowModule: active.module } });
    expect(await biPaladin.hookActive(groupOf(active), active.hook, 'dfabi')).toBe(true);
    expect(await biPaladin.registryEntry(registry, active.instanceId)).toMatchObject({
      status: 'ACTIVE',
      registration: { seriesCode: 'SRBI-001', termsVersion: '1', termsManifestCid: active.termsManifestCid, moduleVersion: 'cashflow-module/1.0.0' },
      metadata,
    });
    expect(refused.json()).toMatchObject({ type: 'urn:rd-v2:problem:series-has-live-instance' });
    deployed.push(active);
  }, minutes(25));

  test('a second SRBI Series deploys from the same Product with no code change, sharing nothing (AC-N01.1 at S3)', async () => {
    const { id } = await deploySeries(2);
    const active = await until(() => instance(id), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(15));

    expect(active).toMatchObject({ status: 'ACTIVE', seriesCode: 'SRBI-002' });
    // Contracts in a private EVM take addresses from their deployer and nonce, so the module and hook of two groups may
    // share an address: the group, its notary and the Noto are what keep the instances apart.
    for (const field of ['instanceId', 'group', 'noto', 'termsManifestCid'] as const) expect(active[field]).not.toBe(deployed[0]![field]);
    expect(groupOf(active).id).not.toBe(groupOf(deployed[0]!).id);
    const notaries = deployed.concat(active).map((i) => (i.steps.find((s) => s.step === 'resolve-signing-identities')!.verification.addresses as Record<string, string>)[instanceNotary(i.seriesCode, i.id)]);
    expect(new Set(notaries).size).toBe(2);
    deployed.push(active);
  }, minutes(20));

  test("the first Tranche's cap is fixed on the Series' hook once a BI Approver approves it", async () => {
    const [first] = deployed;
    const { seriesId } = (await instance(first!.id)) as unknown as { seriesId: string };
    const tranche = (await post(`/v1/series/${seriesId}/tranches`, operator, { cap: '50000000000' })).json();
    expect(tranche).toMatchObject({ trancheReference: 'SRBI-001-T1', status: 'PENDING_APPROVAL' });

    const approved = await post(`/v1/tranches/${tranche.id}/approve`, approver);

    expect(approved.json()).toMatchObject({ status: 'APPROVED' });
    const { abi } = JSON.parse(readFileSync(new URL('../contracts/CashflowModule.json', import.meta.url), 'utf8')) as { abi: Abi };
    const onLedger = (await paladinOf('bi').pgroup.call({
      domain: 'pente',
      group: groupOf(first!).id,
      from: 'rd-v2.query',
      to: first!.module,
      function: fn(abi, 'tranche'),
      input: [keccakText('SRBI-001-T1')],
    } as never)) as Record<string, { cap: string }>;
    expect(BigInt(Object.values(onLedger)[0]!.cap)).toBe(500000000000000n);
    expect((await post(`/v1/tranches/${tranche.id}/approve`, approver)).statusCode).toBe(409);
  }, minutes(5));

  test.each(['bri', 'mandiri'])("the %s bank backend discovers both Series from AssetRegistry and shows their verified terms (AC-02.6)", async (org) => {
    const node = nodeOf(org);
    const bank = await startStack('bank', { paladin: paladinAdapter(node.paladinUrl), ipfs: ipfsAdapter(node.ipfsUrl) }, { ...contracts, registryPollMs: 2000 });
    try {
      const viewer = await bank.signIn('bank.viewer');
      const page = await until(
        async () => (await bank.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: viewer.cookies })).json(),
        (p) => p.items?.filter((i: { status: string }) => i.status === 'ACTIVE').length === 3,
        minutes(3),
      );
      const terms = await Promise.all(
        deployed.map(async (d) => (await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${d.instanceId}/terms`, cookies: viewer.cookies })).json()),
      );

      expect(page.items.map((i: { seriesCode: string }) => i.seriesCode).sort()).toEqual(['RD', 'SRBI-001', 'SRBI-002']);
      for (const item of page.items.filter((i: { seriesCode: string }) => i.seriesCode !== 'RD')) {
        expect(item).toMatchObject({ moduleVersion: 'cashflow-module/1.0.0', tradingCutoff: '2027-07-07T17:00:00.000Z', maturityDate: '2027-07-08T17:00:00.000Z', freezeWindow: null });
      }
      for (const t of terms) expect(t).toMatchObject({ verified: true, problems: [] });
      saveEvidence(`series-deployment-${org}`, { registry, instances: deployed.map(({ id, instanceId, seriesCode, group, module, hook, noto, termsManifestCid }) => ({ id, instanceId, seriesCode, group, module, hook, noto, termsManifestCid })), bankView: page.items });
    } finally {
      await bank.stop();
    }
  }, minutes(5));
});
