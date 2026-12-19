// What a DvP needs on the devnet, deployed for one S3 run: an AssetRegistry, the public settlement guard, a lease guard
// whose lease holds for the run (no BI backend renews it here), the RestrictedAtomFactory, an active RD instance and an active SRBI Series instance (Discount Module), each behind its own
// BI-only hook group, with RD minted to Bank BRI's RD Settlement Wallet and SRBI minted to BI's Custodian Wallet. Until
// the SRBI deployment saga exists (#91) both instances are deployed here with the SDK, the way the sagas do.
import { id as keccakText } from 'ethers';
import { deployLeaseGuard, fixture, leaseForTheRun, type PaladinClient, runId, sdk } from './devnet.ts';
import { defaultRdPolicy } from '../src/rd-policy.ts';

const WAIT_MS = 120_000;
/** Rp1,000,000 at ledger scale 4: the SRBI Denomination here. */
export const DENOMINATION = 10_000_000_000n;
export const SRBI_MINTED = 20n * DENOMINATION;
export const RD_MINTED = 50n * DENOMINATION;

type Receipt = { success?: boolean; failureMessage?: string; contractAddress?: string; transactionHash?: string };
type Future = { waitForReceipt(ms: number, full?: boolean): Promise<Receipt | undefined> };
const done = async (future: Future, what: string) => {
  const receipt = await future.waitForReceipt(WAIT_MS, true);
  if (!receipt?.success) throw new Error(`${what}: ${receipt?.failureMessage ?? 'no receipt'}`);
  return receipt;
};

/** A public contract deployed from a BI Signing Identity. */
async function deployPublic(bi: PaladinClient, from: string, file: string, name: string, data: Record<string, unknown>) {
  const { abi, bytecode } = fixture(file, name);
  const id = await bi.ptx.sendTransaction({ type: sdk.TransactionType.PUBLIC, abi: abi as never, bytecode, function: '', from, data });
  const receipt = (await bi.pollForReceipt(id, WAIT_MS)) as Receipt | undefined;
  if (!receipt?.success) throw new Error(`deploy ${name}: ${receipt?.failureMessage ?? 'no receipt'}`);
  return receipt.contractAddress!;
}

export interface Instance {
  instanceId: string;
  noto: string;
  group: InstanceType<typeof sdk.PentePrivacyGroup>;
  hook: string;
  hookAbi: { type: string; name?: string }[];
}

export async function deploySettlementFixture(bi: PaladinClient, bri: PaladinClient) {
  const resolve = (client: PaladinClient, name: string) => client.getVerifiers(name)[0]!;
  const address = (client: PaladinClient, name: string) => resolve(client, name).address();
  const [deployer, registrar, policyAdmin] = ['bi.deployment', 'bi.asset.registrar', 'bi.policy.admin'];

  const registry = await deployPublic(bi, registrar, 'AssetRegistry.sol', 'AssetRegistry', { registrar_: await address(bi, registrar) });
  const guard = await deployPublic(bi, deployer, 'SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard', { registry_: registry });
  const factory = await deployPublic(bi, deployer, 'RestrictedAtomFactory.sol', 'RestrictedAtomFactory', { guard_: guard });
  const leaseGuard = await deployLeaseGuard(`${runId}/settlement-fixture/lease-guard`, leaseForTheRun);
  const registryAbi = fixture('AssetRegistry.sol', 'AssetRegistry').abi;
  const fn = (abi: { type: string; name?: string }[], name: string) => abi.find((e) => e.type === 'function' && e.name === name)!;

  /** Group, hook (`deployHook` deploys it into the group), Noto, bind, policy, registration and activation. */
  async function instance(
    code: string,
    notaryName: string,
    hookAbi: Instance['hookAbi'],
    deployHook: (group: Instance['group']) => Promise<string>,
    policy: Record<string, unknown> = {},
  ): Promise<Instance> {
    // Group members and the notary are reached across nodes, so they are named with their node.
    const notary = resolve(bi, `${notaryName}@bi`);
    const group = (await new sdk.PenteFactory(bi, 'pente')
      .newPrivacyGroup({ members: [notary], evmVersion: 'shanghai', externalCallsEnabled: true })
      .waitForDeploy(WAIT_MS))!;
    const hook = await deployHook(group);
    const noto = (await new sdk.NotoFactory(bi, 'noto')
      .newNoto(notary, {
        name: `${code} ${runId}`,
        symbol: code,
        notary,
        notaryMode: 'hooks',
        options: { hooks: { privateGroup: group, publicAddress: group.address, privateAddress: hook } },
      })
      .waitForDeploy(WAIT_MS))!;
    const send = (from: string, name: string, data: Record<string, unknown>) =>
      done(group.sendTransaction({ from, to: hook, methodAbi: fn(hookAbi, name), data }), `${code} ${name}`);
    await send(deployer, 'bindNoto', { noto_: noto.address });
    await send(policyAdmin, 'initializePolicy', { policyVersion_: 1, ...policy });
    const instanceId = keccakText(`${runId}/${code}`);
    const registered = await bi.ptx.sendTransaction({
      type: sdk.TransactionType.PUBLIC,
      abi: [fn(registryAbi, 'register')] as never,
      function: 'register',
      from: registrar,
      to: registry,
      data: {
        instanceId,
        registration: { seriesCode: code === 'RD' ? code : `${code}-${runId}`, termsVersion: '1', termsManifestCid: 'bafy-s3', moduleVersion: code, noto: noto.address, group: group.address, hook },
      },
    });
    if (!((await bi.pollForReceipt(registered, WAIT_MS)) as Receipt | undefined)?.success) throw new Error(`register ${code}`);
    await send(deployer, 'activate', {});
    return { instanceId, noto: noto.address, group, hook, hookAbi };
  }

  // RD: its core hook, with the Conversion Reference rule the mint needs.
  const rdHook = fixture('RdCoreHook.sol', 'RdCoreHook');
  const rdIds = ['rd.notary', 'bi.rd.minter', 'bi.rd.conversion.registrar', policyAdmin, 'bi.rd.redemption', 'bi.coupon.servicer', 'bi.recovery', 'bi.rd.treasury'];
  const [rdNotary, rdMinter, rdRegistrar, rdPolicyAdmin, rdRedemption, couponServicer, recovery, rdTreasury] = await Promise.all(rdIds.map((n) => address(bi, n)));
  const rd = await instance('RD', 'rd.notary', rdHook.abi, (group) =>
    group
      .deploy({
        ...rdHook,
        from: deployer,
        inputs: { notary_: rdNotary, minter_: rdMinter, conversionRegistrar_: rdRegistrar, policyAdmin_: rdPolicyAdmin,
          redemptionDelegate_: rdRedemption,
          couponServicer_: couponServicer,
          recovery_: recovery,
          treasury_: rdTreasury,
          registry_: registry, leaseGuard_: leaseGuard, instanceId_: keccakText(`${runId}/RD`), chainId_: 1337 },
      })
      .waitForDeploy(WAIT_MS),
    { limits_: defaultRdPolicy.limits },
  );

  // SRBI: Discount Module and DFABI core hook, bound to each other before the hook is activated.
  const dfabiHook = fixture('DfabiCoreHook.sol', 'DfabiCoreHook');
  const discountModule = fixture('DiscountModule.sol', 'DiscountModule');
  const srbiNotary = 'srbi.notary';
  const srbi = await instance('SRBI', srbiNotary, dfabiHook.abi, async (group) => {
    const module: string = await group.deploy({ ...discountModule, from: deployer }).waitForDeploy(WAIT_MS);
    const c = {
      notary: await address(bi, srbiNotary),
      minter: await address(bi, 'bi.dfabi.minter'),
      custodian: await address(bi, 'bi.custodian'),
      policyAdmin: rdPolicyAdmin,
      couponServicer,
      recovery,
      registry,
      guard,
      leaseGuard,
      instanceId: keccakText(`${runId}/SRBI`),
      module,
      denomination: DENOMINATION.toString(),
    };
    const hook: string = await group.deploy({ ...dfabiHook, from: deployer, inputs: { c } }).waitForDeploy(WAIT_MS);
    await done(group.sendTransaction({ from: deployer, to: module, methodAbi: fn(discountModule.abi, 'bindHook'), data: { hook_: hook } }), 'bindHook');
    return hook;
  });

  const wallets = {
    custodian: await address(bi, 'bi.custodian'),
    treasury: await address(bi, 'bi.rd.treasury'),
    briHolding: await address(bri, 'bri.dfabi.holding'),
    briSettlement: await address(bri, 'bri.rd.settlement'),
  };

  /** A private policy change on the SRBI hook from `bi.policy.admin`, as its next `policyVersion`. */
  const srbiPolicy = async (name: string, data: Record<string, unknown>) => {
    const current = Object.values(await srbi.group.call({ from: policyAdmin, to: srbi.hook, methodAbi: fn(srbi.hookAbi, 'policyVersion'), data: {} }))[0] as string;
    const version = (BigInt(current) + 1n).toString();
    return done(srbi.group.sendTransaction({ from: policyAdmin, to: srbi.hook, methodAbi: fn(srbi.hookAbi, name), data: { version, ...data } }), `SRBI ${name}`);
  };

  // SRBI minted to the custodian against an approved Tranche; the custodian and Bank BRI's holding Wallet eligible.
  const tranche = keccakText(`${runId}/SRBI/T1`);
  await srbiPolicy('approveTranche', { trancheReference: tranche, cap: SRBI_MINTED.toString(), cumulativeCap: SRBI_MINTED.toString() });
  await srbiPolicy('authorizeMint', { trancheReference: tranche, amount: SRBI_MINTED.toString() });
  await srbiPolicy('setEligible', { wallet: wallets.custodian, eligible_: true });
  await srbiPolicy('setEligible', { wallet: wallets.briHolding, eligible_: true });
  await done(
    new sdk.NotoInstance(bi, srbi.noto).mint(resolve(bi, 'bi.dfabi.minter'), { to: resolve(bi, 'bi.custodian'), amount: SRBI_MINTED.toString(), data: tranche }),
    'SRBI mint',
  );

  // RD eligibility (#82, #93): Bank BRI's RD Settlement Wallet locks the RD leg, BI's Treasury Wallet receives it.
  for (const [version, wallet] of [[2, wallets.briSettlement], [3, wallets.treasury]] as const) {
    await done(
      rd.group.sendTransaction({ from: policyAdmin, to: rd.hook, methodAbi: fn(rd.hookAbi, 'setEligible'), data: { version, wallet, eligible_: true } }),
      'RD setEligible',
    );
  }

  // RD minted to Bank BRI's RD Settlement Wallet against a registered Conversion Reference.
  const reference = keccakText(`${runId}/conversion`);
  await done(
    rd.group.sendTransaction({
      from: 'bi.rd.conversion.registrar',
      to: rd.hook,
      methodAbi: fn(rd.hookAbi, 'registerConversionReference'),
      data: { key: reference, conversionType: 0, wallet: wallets.briSettlement, amount: RD_MINTED.toString(), rtgsConfirmation: keccakText(`${runId}/rtgs`) },
    }),
    'registerConversionReference',
  );
  await done(
    new sdk.NotoInstance(bi, rd.noto).mint(resolve(bi, 'bi.rd.minter'), { to: resolve(bi, 'bri.rd.settlement@bri'), amount: RD_MINTED.toString(), data: reference }),
    'RD mint',
  );

  /** A hook's mirror for a Wallet: spendable and locked balance. */
  async function mirror(inst: Instance, wallet: string) {
    const read = async (name: string) =>
      BigInt(Object.values(await inst.group.call({ from: policyAdmin, to: inst.hook, methodAbi: fn(inst.hookAbi, name), data: { wallet } }))[0] as string);
    return { balance: await read('balanceOf'), locked: await read('lockedBalanceOf') };
  }

  return { registry, guard, leaseGuard, factory, rd, srbi, wallets, srbiPolicy, mirror };
}
