// The public contracts every S4 backend is configured with (spec §4.4, §5.6, §9.6), deployed once per devnet chain by
// `pnpm s4:up` from BI's node with BI's Signing Identities: the AssetRegistry, the SettlementDeadlineGuard, the
// RestrictedAtomFactory and the LeaseGuard whose keeper is BI's lease Signing Identity. Prints them as `NAME=address` lines.
//
//   node apps/backend/s4/ledger-contracts.ts <BI's Paladin RPC URL>
//
// Needs `forge build` in contracts/ (the guard is read from contracts/out).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { rdSigningIdentities } from '../src/deployments.ts';
import { leaseKeeper } from '../src/startup-barrier.ts';

const require = createRequire(import.meta.url);
// CommonJS: see src/paladin.ts.
const sdk = require('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;
const bi = new sdk.default({ url: process.argv[2]!, onError: () => {} });
const run = `s4/${Date.now().toString(36)}`;

const artifact = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as { abi: never; bytecode: string | { object: string } };

async function deploy(name: string, path: string, from: string, data: Record<string, unknown>) {
  const { abi, bytecode } = artifact(path);
  const id = await bi.ptx.sendTransaction({
    idempotencyKey: `${run}/${name}`,
    type: sdk.TransactionType.PUBLIC,
    abi,
    bytecode: typeof bytecode === 'string' ? bytecode : bytecode.object,
    function: '',
    from,
    data,
  });
  const receipt = (await bi.pollForReceipt(id, 120_000)) as { success?: boolean; contractAddress?: string; failureMessage?: string } | undefined;
  if (!receipt?.success || !receipt.contractAddress) throw new Error(`${name}: ${receipt?.failureMessage ?? 'no receipt'}`);
  return receipt.contractAddress;
}

const address = (identity: string) => bi.ptx.resolveVerifier(identity, sdk.Algorithms.ECDSA_SECP256K1, sdk.Verifiers.ETH_ADDRESS);

const registry = await deploy('AssetRegistry', '../contracts/AssetRegistry.json', rdSigningIdentities.registrar, {
  registrar_: await address(rdSigningIdentities.registrar),
});
const guard = await deploy('SettlementDeadlineGuard', '../../../contracts/out/SettlementDeadlineGuard.sol/SettlementDeadlineGuard.json', rdSigningIdentities.deployment, {
  registry_: registry,
});
const factory = await deploy('RestrictedAtomFactory', '../contracts/RestrictedAtomFactory.json', rdSigningIdentities.deployment, { guard_: guard });
const lease = await deploy('LeaseGuard', '../contracts/LeaseGuard.json', leaseKeeper, { keeper_: await address(leaseKeeper) });

console.log(`ASSET_REGISTRY_ADDRESS=${registry}`);
console.log(`SETTLEMENT_GUARD_ADDRESS=${guard}`);
console.log(`ATOM_FACTORY_ADDRESS=${factory}`);
console.log(`LEASE_GUARD_ADDRESS=${lease}`);
