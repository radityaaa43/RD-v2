// The public contracts every S4 backend is configured with, deployed once per devnet chain by `pnpm s4:up` from BI's node
// (s3/ledger-contracts.ts). Prints them as `NAME=address` lines, named as the backends' environment names them.
//
//   node apps/backend/s4/ledger-contracts.ts <BI's Paladin RPC URL>
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { deployLedgerContracts } from '../s3/ledger-contracts.ts';

// CommonJS: see src/paladin.ts.
const sdk = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;
const bi = new sdk.default({ url: process.argv[2]!, onError: () => {} });

for (const [name, address] of Object.entries(await deployLedgerContracts(bi, `s4/${Date.now().toString(36)}`))) {
  console.log(`${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}=${address}`);
}
