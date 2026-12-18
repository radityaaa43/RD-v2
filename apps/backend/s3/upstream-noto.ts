// T35 (spec §11.3): Noto and its ERC-1967 proxy compiled from upstream source the way upstream builds them. Sources: Paladin
// v1.0.1-rc.2 vendored in contracts/vendor/paladin-v1.0.1-rc.2, OpenZeppelin 5.4.0 from the lockfile (upstream's
// solidity/package-lock.json). Settings: upstream solidity/hardhat.config.ts, with the solc version the deployed bytecode's
// metadata names. Source unit names follow hardhat's, so the metadata hash matches too.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const solc = require('solc') as { version(): string; compile(input: string, callbacks: object): string };

export const UPSTREAM_SOURCE = {
  repository: 'https://github.com/LFDT-Paladin/paladin',
  tag: 'v1.0.1-rc.2',
  commit: '979a6692cbf36a56673bac0761dc6a9ea32166c0',
};
export const COMPILER_SETTINGS = {
  evmVersion: 'shanghai',
  optimizer: { enabled: true, runs: 200 },
  viaIR: true,
};
const NOTO = 'contracts/domains/noto/Noto.sol';
const PROXY = '@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol';

export type CompiledContract = {
  sourceUnit: string;
  sourceHashes: Record<string, string>;
  creationBytecode: string;
  runtimeBytecode: string;
  /** Byte ranges of immutables in the runtime bytecode, filled in at deployment. */
  immutables: { start: number; length: number }[];
};

/** Reads a source by its hardhat source unit name. */
function source(unit: string): string {
  const url = unit.startsWith('contracts/')
    ? new URL(`../../../contracts/vendor/paladin-v1.0.1-rc.2/${unit.slice('contracts/'.length)}`, import.meta.url)
    : require.resolve(unit);
  return readFileSync(url, 'utf8');
}

let compiled: { solcVersion: string; noto: CompiledContract; proxy: CompiledContract } | undefined;

/** Compiles Noto and ERC1967Proxy once per run with solc-js. */
export function compileUpstreamNoto() {
  if (compiled) return compiled;
  const input = {
    language: 'Solidity',
    sources: { [NOTO]: { content: source(NOTO) }, [PROXY]: { content: source(PROXY) } },
    settings: {
      ...COMPILER_SETTINGS,
      outputSelection: {
        '*': { '*': ['metadata', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] },
      },
    },
  };
  type Output = {
    errors?: { severity: string; formattedMessage: string }[];
    contracts: Record<string, Record<string, {
      metadata: string;
      evm: {
        bytecode: { object: string };
        deployedBytecode: { object: string; immutableReferences: Record<string, { start: number; length: number }[]> };
      };
    }>>;
  };
  const output = JSON.parse(
    solc.compile(JSON.stringify(input), { import: (unit: string) => ({ contents: source(unit) }) }),
  ) as Output;
  const errors = output.errors?.filter((e) => e.severity === 'error') ?? [];
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));

  const contract = (unit: string, name: string): CompiledContract => {
    const c = output.contracts[unit]![name]!;
    const metadata = JSON.parse(c.metadata) as { sources: Record<string, { keccak256: string }> };
    return {
      sourceUnit: `${unit}:${name}`,
      sourceHashes: Object.fromEntries(Object.entries(metadata.sources).map(([u, s]) => [u, s.keccak256])),
      creationBytecode: `0x${c.evm.bytecode.object}`,
      runtimeBytecode: `0x${c.evm.deployedBytecode.object}`,
      immutables: Object.values(c.evm.deployedBytecode.immutableReferences).flat(),
    };
  };
  compiled = { solcVersion: solc.version(), noto: contract(NOTO, 'Noto'), proxy: contract(PROXY, 'ERC1967Proxy') };
  return compiled;
}

/** Runtime bytecode with every immutable zeroed, so code deployed at any address compares with its compiled form. */
export function withoutImmutables(code: string, immutables: CompiledContract['immutables']): string {
  const bytes = Buffer.from(code.slice(2), 'hex');
  for (const { start, length } of immutables) bytes.fill(0, start, start + length);
  return `0x${bytes.toString('hex')}`;
}

export const sha256 = (data: string | Buffer) => `sha256:${createHash('sha256').update(data).digest('hex')}`;
