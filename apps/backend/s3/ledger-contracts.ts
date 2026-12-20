// The public contracts of one devnet chain (spec §4.4 to §4.6, §9.6), deployed from BI's node with BI's Signing Identities:
// the AssetRegistry, the SettlementDeadlineGuard, the RestrictedAtomFactory, admitted with two keys, the LeaseGuard, the
// MandateGuard and AwardPayments. S3 deploys a set per test file, `pnpm s4:up` one per chain. Needs `forge build` in contracts/.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { id as keccakText } from 'ethers';
import { rdSigningIdentities } from '../src/instances.ts';
import { leaseKeeper } from '../src/startup-barrier.ts';

// CommonJS: see src/paladin.ts.
const sdk = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;
type Receipt = { success?: boolean; contractAddress?: string; failureMessage?: string };

/**
 * Deploys them and answers with the addresses, named as a backend's configuration names them. `leaseSeconds` renews the lease
 * once, for a test no BI backend renews it in; BI's backend renews it otherwise. The same `key` never deploys twice.
 */
export async function deployLedgerContracts(bi: InstanceType<typeof sdk.default>, key: string, leaseSeconds = 0) {
  const artifact = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url), 'utf8')) as { abi: never; bytecode: { object: string } };
  const send = async (name: string, step: string, from: string, tx: object) => {
    const id = await bi.ptx.sendTransaction({ idempotencyKey: `${key}/${name}/${step}`, type: sdk.TransactionType.PUBLIC, abi: artifact(name).abi, from, ...tx } as never);
    const receipt = (await bi.pollForReceipt(id, 120_000)) as Receipt | undefined;
    if (!receipt?.success) throw new Error(`${name} ${step}: ${receipt?.failureMessage ?? 'no receipt'}`);
    return receipt;
  };
  const deploy = async (name: string, data: object = {}) =>
    (await send(name, 'deploy', rdSigningIdentities.deployment, { bytecode: artifact(name).bytecode.object, function: '', data })).contractAddress!;
  const address = (identity: string) => bi.ptx.resolveVerifier(identity, sdk.Algorithms.ECDSA_SECP256K1, sdk.Verifiers.ETH_ADDRESS);

  const registry = await deploy('AssetRegistry', {
    registrar_: await address(rdSigningIdentities.registrar),
    approver_: await address(rdSigningIdentities.approver),
    keyRecovery_: await address(rdSigningIdentities.keyRecovery),
    leaseKeeper_: await address(leaseKeeper),
  });
  const guard = await deploy('SettlementDeadlineGuard', { registry_: registry });
  const factory = await deploy('RestrictedAtomFactory', { guard_: guard });
  await send('AssetRegistry', 'propose-factory', rdSigningIdentities.registrar, {
    function: 'proposeSettlementFactory',
    to: registry,
    data: { factory, instructionCommitment: keccakText(`${key}/factory`) },
  });
  await send('AssetRegistry', 'confirm-factory', rdSigningIdentities.approver, { function: 'confirmSettlementFactory', to: registry, data: { factory } });
  const lease = await deploy('LeaseGuard', { registry_: registry });
  if (leaseSeconds > 0) await send('LeaseGuard', 'renew', leaseKeeper, { function: 'renew', to: lease, data: { validFor: leaseSeconds } });
  return {
    assetRegistryAddress: registry,
    settlementGuardAddress: guard,
    atomFactoryAddress: factory,
    leaseGuardAddress: lease,
    mandateGuardAddress: await deploy('MandateGuard'),
    awardPaymentsAddress: await deploy('AwardPayments', { registry_: registry }),
  };
}
