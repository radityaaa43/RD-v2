// S3 (spec §11.2): an SBN Series deployed through BI's backend on the devnet's real Paladin nodes and private IPFS swarm
// (#98, spec §4.1, §5.1): approved by a BI Approver and the Issuer Representative (AC-02.2), from a new Product the
// existing Fixed Coupon Module covers (AC-N01.1 at S3), with the module bound to its hook in the Series' Pente group.
// A Coupon Event is then registered in that group and the T31 subset is run on the real private EVM: an invalid
// Entitlement commitment and a duplicate payment registration are refused. Bank BRI's backend discovers the Series and
// reads its SBN presets from the Terms Manifest and the BDT document. Each run deploys its own registry and guard.
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { entitlementBatchCommitment } from '../src/commitments.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployLeaseGuard, leaseForTheRun, deployAssetRegistry, fixture, fn, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const minutes = (n: number) => n * 60_000;

const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
// The final coupon on Monday 15 January 2029 has its Record Date two business days before, on Thursday 11 January.
const sbnTerms = { name: `SBN ${run}`, tokenSymbol: 'SBNS3', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };
const tradingCutoff = '2029-01-11T17:00:00.000Z';

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

type Instance = { id: string; instanceId: string; status: string; failure: string | null; group: string; module: string; hook: string; termsManifestCid: string; steps: { step: string; verification: Record<string, unknown> }[] };

describe('SBN Series with the Fixed Coupon Module on the devnet', () => {
  const biPaladin = paladinAdapter(bi.paladinUrl);
  let registry: string;
  let biStack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  let issuer: Session;
  let active: Instance;

  beforeAll(async () => {
    registry = await deployAssetRegistry('bi', `${run}/sbn-registry`, rdSigningIdentities.registrar);
    const { abi, bytecode } = fixture('SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard');
    const client = paladinOf('bi');
    const guardTx = await client.ptx.sendTransaction({ type: TransactionType.PUBLIC, abi, bytecode, function: '', from: `${run}.guard-deployer`, data: { registry_: registry } } as never);
    const guard = ((await client.pollForReceipt(guardTx, minutes(2))) as { contractAddress: string }).contractAddress;
    biStack = await startStack(
      'bi',
      { paladin: biPaladin, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl) },
      { assetRegistryAddress: registry, settlementGuardAddress: guard, registryPollMs: 2000, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/sbn-series/lease-guard`, leaseForTheRun) },
    );
    await biStack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    operator = await biStack.signIn('bi.operator');
    approver = await biStack.signIn('bi.approver');
    issuer = await biStack.signIn('bi.issuer-rep');
  }, minutes(4));
  afterAll(() => biStack?.stop());

  const post = (url: string, session: Session, payload?: object) => biStack.app.inject({ method: 'POST', url, ...session, payload });
  const instance = async (id: string): Promise<Instance> => (await biStack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
  const group = () => ({ id: active.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId as string, address: active.group });

  test('deploys after the BI Approver and the Issuer Representative, the Fixed Coupon Module bound to its hook (AC-02.2, AC-N01.1)', async () => {
    const product = (await post('/v1/products', operator, { name: `SBN Ritel ${run}`, preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0' })).json();
    const { id: seriesId } = (await post('/v1/series', operator, { productId: product.id, terms: sbnTerms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    expect((await post(`/v1/series/${seriesId}/approve`, approver)).json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL' });
    expect((await post('/v1/asset-instances', operator, { seriesId })).statusCode).toBe(409);
    expect((await post(`/v1/series/${seriesId}/issuer-approve`, issuer)).json()).toMatchObject({ status: 'APPROVED' });
    const { id } = (await post('/v1/asset-instances', operator, { seriesId })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    await post(`/v1/asset-instances/${id}/approve`, approver);

    active = await until(() => instance(id), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(15));

    expect(active).toMatchObject({ status: 'ACTIVE', failure: null });
    expect(active.steps.find((s) => s.step === 'deploy-core-hook')!.verification).toMatchObject({ moduleVersion: 'fixed-coupon-module/1.0.0', moduleCodehashVerified: true });
    expect(await biPaladin.hookActive(group(), active.hook, 'dfabi')).toBe(true);
    expect(await biPaladin.registryEntry(registry, active.instanceId)).toMatchObject({
      status: 'ACTIVE',
      registration: { moduleVersion: 'fixed-coupon-module/1.0.0', termsManifestCid: active.termsManifestCid },
      metadata: { tradingCutoff: Date.parse(tradingCutoff) / 1000 },
    });
  }, minutes(20));

  test('registers a Coupon Event in the Series group as bi.coupon.servicer; refuses bi.policy.admin, an invalid commitment and a duplicate payment registration (T31)', async () => {
    const eventId = keccakText(`${run}/C1`);
    const salt = keccakText(`${run}/salt`);
    const entitlements = [
      { entitlementId: keccakText(`${run}/C1/bri`), beneficiary: '0x00000000000000000000000000000000000000b1', amount: '3750000000' },
      { entitlementId: keccakText(`${run}/C1/bca`), beneficiary: '0x00000000000000000000000000000000000000b3', amount: '1250000000' },
    ].sort((a, b) => (BigInt(a.entitlementId) < BigInt(b.entitlementId) ? -1 : 1));
    const commitment = entitlementBatchCommitment(1337, { eventId, entitlements, salt });
    const couponEvent = { eventId, checkpoint: '4242', termsReference: keccakText(active.termsManifestCid), batchVersion: 1, commitment, salt };
    const send = (key: string, method: 'registerCouponEvent' | 'recordEntitlementPayment', args: unknown[]) =>
      biPaladin.sendToHook(`${run}/${key}`, group(), active.hook, dfabiSigningIdentities.couponServicer, method, args);

    // bi.policy.admin has no coupon authority: only bi.coupon.servicer registers and records.
    await expect(
      biPaladin.sendToHook(`${run}/register-as-policy-admin`, group(), active.hook, dfabiSigningIdentities.policyAdmin, 'registerCouponEvent', [couponEvent, entitlements]),
    ).rejects.toThrow();
    const tampered = entitlements.map((e, i) => (i === 0 ? { ...e, amount: '3750010000' } : e));
    await expect(send('register-tampered', 'registerCouponEvent', [couponEvent, tampered])).rejects.toThrow();
    await send('register', 'registerCouponEvent', [couponEvent, entitlements]);
    await send('pay', 'recordEntitlementPayment', [eventId, entitlements[0]!.entitlementId]);
    await expect(send('pay-again', 'recordEntitlementPayment', [eventId, entitlements[0]!.entitlementId])).rejects.toThrow();

    const { abi } = fixture('FixedCouponModule.sol', 'FixedCouponModule');
    const call = async (name: string, input: unknown[]) =>
      Object.values((await paladinOf('bi').pgroup.call({ domain: 'pente', group: group().id, from: 'rd-v2.query', to: active.module, function: fn(abi, name), input } as never)) as Record<string, unknown>)[0];
    const recorded = (await call('couponEvent', [eventId])) as Record<string, string>;
    expect(recorded).toMatchObject({ checkpoint: '4242', termsReference: couponEvent.termsReference, batchVersion: '1', commitment });
    expect(await call('paid', [eventId, entitlements[0]!.entitlementId])).toBe(true);
    expect(await call('paid', [eventId, entitlements[1]!.entitlementId])).toBe(false);
  }, minutes(10));

  test("Bank BRI's backend discovers the SBN Series and reads its presets from the Terms Manifest and the BDT document", async () => {
    const bri = nodeOf('bri');
    const bank = await startStack('bank', { paladin: paladinAdapter(bri.paladinUrl), ipfs: ipfsAdapter(bri.ipfsUrl) }, { assetRegistryAddress: registry, registryPollMs: 2000 });
    try {
      const viewer = await bank.signIn('bank.viewer');
      const page = await until(
        async () => (await bank.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: viewer.cookies })).json(),
        (p) => p.items?.some((i: { status: string }) => i.status === 'ACTIVE'),
        minutes(3),
      );
      const terms = (await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${active.instanceId}/terms`, cookies: viewer.cookies })).json();

      expect(page.items[0]).toMatchObject({ moduleVersion: 'fixed-coupon-module/1.0.0', tradingCutoff });
      expect(terms).toMatchObject({ verified: true, problems: [], manifest: { extensionTerms: { recordDateOffsetBusinessDays: 2, ledgerScale: 4 } } });
      expect(terms.bdt).toContain('<SpecifiedDenomination><Value>1000000</Value>');
      expect(terms.bdt).toContain('<DayCountFraction>ICMA_ACT/ACT</DayCountFraction>');
      expect(terms.bdt).toContain('<InterestPaymentFrequency>SEMIANNUALLY</InterestPaymentFrequency>');
      saveEvidence('sbn-series', { registry, instance: { id: active.id, instanceId: active.instanceId, group: active.group, module: active.module, hook: active.hook }, bankView: page.items });
    } finally {
      await bank.stop();
    }
  }, minutes(5));
});
