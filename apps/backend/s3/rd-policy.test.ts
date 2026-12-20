// S3 (spec §11.2): RD policy administration on the devnet (#83, FR-13, AC-13.1, T31 subset). BI's saga deploys RD with
// the §6.2 defaults; the BI Policy Administrator changes policy through `bi.policy.admin` on BI's real Paladin node, and
// the hook enforces it on a real Noto mint through the notary.
import { id as keccakText, ZeroHash } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { instanceNotary } from '../src/deployments.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { besuAdapter } from '../src/besu.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter, rdKinds, type HookGroup } from '../src/paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from '../test/peer-stack.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployContracts, leaseForTheRun, nodeOf, paladinOf, rdModuleView, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const minutes = (n: number) => n * 60_000;
/** A revert of the hook, by name or by its selector, as the node reports it. */
const reverted = (error: string, ...types: string[]) => new RegExp(`${error}|${keccakText(`${error}(${types.join()})`).slice(2, 10)}`);

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('RD policy administration on the devnet', () => {
  const paladin = paladinAdapter(bi.paladinUrl);
  let stack: Awaited<ReturnType<typeof startStack>>;
  let admin: Session;
  let approver: Session;
  let group: HookGroup;
  let hook: string;
  let noto: string;
  let notary: string;
  let registry: string;
  let instanceId: string;

  /** A view of the policy module's private state, read on BI's node. */
  const view = (name: string) => rdModuleView(group.id, hook, 'RdPolicy', name);
  const change = (payload: object) => approvedRdPolicyChange(stack.app, admin, approver, payload, minutes(2));

  beforeAll(async () => {
    const contracts = await deployContracts('rd-policy', leaseForTheRun);
    registry = contracts.assetRegistryAddress;
    stack = await startStack(
      'bi',
      // BI's peer directory: the banks of the approved Organization configuration.
      { paladin, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl), peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))) },
      { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000, notoBaseline: await approvedNotoBaseline() },
    );
    const operator = await stack.signIn('bi.operator');
    approver = await stack.signIn('bi.approver');
    admin = await stack.signIn('bi.policy-admin');
    const { id } = (await stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const instance = await until(
      async () => (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    hook = instance.hook;
    instanceId = instance.instanceId;
    noto = instance.noto;
    notary = instanceNotary('RD', instance.id);
    const groupStep = instance.steps.find((s: { step: string }) => s.step === 'create-hook-group');
    group = { id: groupStep.verification.groupId, address: instance.group };
  }, minutes(15));
  afterAll(async () => {
    await stack?.stop();
  });

  test('the deployment initializes the §6.2 defaults on the hook: only the circulation cap, Rp10 triliun', async () => {
    expect(await view('policyVersion')).toBe('1');
    expect((await stack.app.inject({ method: 'GET', url: '/v1/rd/policy', cookies: admin.cookies })).json()).toMatchObject({
      policyVersion: 1,
      limits: { totalCirculation: '100000000000000000', perIssuance: '0' },
      marketOpen: true,
      paused: false,
    });
  }, minutes(2));

  test('the BI Policy Administrator changes policy without redeploy; the hook enforces it on the next mint (AC-13.1)', async () => {
    const limits = { totalCirculation: '100000000000000000', perIssuance: '1000000000', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' };
    const set = await change({ change: 'limits', limits });
    expect(set).toMatchObject({ version: 2 });
    expect(await view('policyVersion')).toBe('2');
    for (const org of ['bri', 'mandiri']) expect(await change({ change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true })).not.toBeNull();

    // A funded reference for more than the per-issuance limit: the hook refuses its mint, prospectively.
    const wallet = await paladin.resolveSigningIdentity('bri.rd.settlement@bri');
    const key = keccakText(`${run}/rd-policy/over-limit`);
    await paladin.sendToHook(`${run}/rd-policy/register`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      key,
      rdKinds.ISSUANCE,
      wallet,
      '2000000000',
      keccakText(`${run}/rd-policy/rtgs`),
      ZeroHash, // of no event
    ]);
    await expect(paladin.mintNoto(`${run}/rd-policy/mint-over`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', '2000000000', key)).rejects.toThrow(
      reverted('AboveMaximum', 'uint8'),
    );

    // Paused, the hook refuses a mint within the limit as a new operation, and any new Conversion Reference.
    const within = keccakText(`${run}/rd-policy/within-limit`);
    await paladin.sendToHook(`${run}/rd-policy/register-within`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      within,
      rdKinds.ISSUANCE,
      wallet,
      '1000000000',
      keccakText(`${run}/rd-policy/rtgs-within`),
      ZeroHash, // of no event
    ]);
    expect(await change({ change: 'pause', paused: true })).not.toBeNull();
    await expect(
      paladin.sendToHook(`${run}/rd-policy/register-paused`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
        keccakText(`${run}/rd-policy/paused`),
        rdKinds.ISSUANCE,
        wallet,
        '1000000000',
        keccakText(`${run}/rd-policy/rtgs-paused`),
        ZeroHash, // of no event
      ]),
    ).rejects.toThrow(reverted('TokenPaused'));
    await expect(paladin.mintNoto(`${run}/rd-policy/mint-paused`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', '1000000000', within)).rejects.toThrow(
      reverted('TokenPaused'),
    );
    expect(await change({ change: 'pause', paused: false })).not.toBeNull();
    // The pause is lifted, but a key whose transaction reverted stays bound to that revert: only a new key mints.
    for (const refused of [
      () => paladin.mintNoto(`${run}/rd-policy/mint-paused`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', '1000000000', within),
      () =>
        paladin.sendToHook(`${run}/rd-policy/register-paused`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
          keccakText(`${run}/rd-policy/paused`),
          rdKinds.ISSUANCE,
          wallet,
          '1000000000',
          keccakText(`${run}/rd-policy/rtgs-paused`),
          ZeroHash, // of no event
        ]),
    ]) {
      await expect(refused()).rejects.toThrow(reverted('TokenPaused'));
    }
    expect(await paladin.transaction(`${run}/rd-policy/mint-paused`)).toMatchObject({ status: 'failed' });
    const minted = await paladin.mintNoto(`${run}/rd-policy/mint-within`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', '1000000000', within);

    const history = (await stack.app.inject({ method: 'GET', url: '/v1/rd/policy/versions', cookies: admin.cookies })).json().items;
    expect(history.map((v: { version: number }) => v.version)).toEqual([6, 5, 4, 3, 2, 1]);
    saveEvidence('83-rd-policy', { runId: run, hook, noto, history, mint: minted });
  }, minutes(10));

  test('a Wallet freeze, like a suspension, blocks a new mint to Bank BRI only; Bank Mandiri still receives RD on its own node, Bank BCA sees none of it', async () => {
    const mint = async (bank: string, label: string) => {
      const owner = `${bank}.rd.settlement@${bank}`;
      const key = keccakText(`${run}/rd-policy/${label}`);
      await paladin.sendToHook(`${run}/rd-policy/register-${label}`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
        key,
        rdKinds.ISSUANCE,
        await paladin.resolveSigningIdentity(owner),
        '500000000',
        keccakText(`${run}/rd-policy/rtgs-${label}`),
        ZeroHash, // of no event
      ]);
      return paladin.mintNoto(`${run}/rd-policy/mint-${label}`, noto, rdSigningIdentities.minter, owner, '500000000', key);
    };
    const frozen = await change({ change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true });
    expect(frozen).toMatchObject({ version: 7, policy: { frozenWallets: [{ organizationId: 'bri', wallet: 'bri.rd.settlement' }] } });

    await expect(mint('bri', 'frozen-bri')).rejects.toThrow(reverted('WalletFrozen', 'address'));
    const minted = await mint('mandiri', 'open-mandiri');
    const mandiri = paladinAdapter(nodeOf('mandiri').paladinUrl);
    const balance = await until(() => mandiri.notoBalance(noto, 'mandiri.rd.settlement'), (b) => b === '500000000', minutes(2));
    expect(balance).toBe('500000000');
    // The minted states are on Bank Mandiri's node; Bank BCA, not a party, holds none of them.
    const receipt = (await paladinOf('bi').ptx.getStateReceipt(minted.transactionId)) as { confirmed?: { id: string }[] };
    const states = (receipt.confirmed ?? []).map((s) => s.id);
    expect(await mandiri.notoStates(noto, states)).toContainEqual(expect.objectContaining({ amount: '500000000', confirmed: true }));
    expect(await paladinAdapter(nodeOf('bca').paladinUrl).notoStates(noto, states)).toEqual([]);

    expect(await change({ change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: false })).toMatchObject({ version: 8 });

    // Suspended, the same Wallet starts no RD Issuance either.
    expect(await change({ change: 'suspension', organizationId: 'bri', wallet: 'bri.rd.settlement', suspended: true })).toMatchObject({ version: 9 });
    await expect(mint('bri', 'suspended-bri')).rejects.toThrow(reverted('WalletSuspended', 'address'));
    expect(await change({ change: 'suspension', organizationId: 'bri', wallet: 'bri.rd.settlement', suspended: false })).toMatchObject({ version: 10 });
  }, minutes(10));

  test('a public write refused at its gas estimate leaves its idempotency key unused', async () => {
    const key = `${run}/rd-policy/registry-not-matured`;
    const refused = () => paladin.setRegistryStatus(key, registry, rdSigningIdentities.registrar, instanceId, 'MATURED');
    const failure = await refused().then(
      () => null,
      (err: Error) => err.message,
    );
    const known = await paladin.transaction(key);
    saveEvidence('refused-public-write', { runId: run, failure, known });
    expect(failure).toMatch(reverted('InvalidStatus'));
    expect(known).toBeNull();
  }, minutes(5));

  test('every other BI Signing Identity is refused a policy change on the hook (T31 subset)', async () => {
    const others = [notary, rdSigningIdentities.minter, rdSigningIdentities.conversionRegistrar, rdSigningIdentities.deployment, rdSigningIdentities.registrar];
    for (const from of others) {
      await expect(paladin.sendToHook(`${run}/rd-policy/unauthorized/${from}`, group, hook, from, 'setPaused', [9, ZeroHash, true])).rejects.toThrow(reverted('Unauthorized'));
    }
    expect(await view('paused')).toBe('false');
  }, minutes(10));
});
