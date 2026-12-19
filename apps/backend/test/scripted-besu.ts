import { keccak256 } from 'ethers';
import type { BesuAdapter } from '../src/besu.ts';
import type { ScriptedLedger } from './scripted-paladin.ts';

/** keccak256 of empty code: what eth_getCode hashes to at an address without code. */
const noCode = keccak256('0x');

/** Stands in for this Organization's Besu node in S1 tests: reads the scripted ledger's proxies. Set `down` to take it away. */
export function scriptedBesu(ledger: ScriptedLedger, script: { down?: boolean; chainId?: number } = {}): BesuAdapter {
  const codeHash = (address: string) => ledger.code.get(address) ?? noCode;
  return {
    async inspectProxy(proxy, fromBlock) {
      if (script.down) throw new Error('Besu node down (scripted)');
      const found = ledger.proxies.get(proxy.toLowerCase());
      if (!found) throw new Error(`no proxy at ${proxy}`);
      return {
        block: ledger.block,
        upgrades: found.upgrades.filter((u) => u.blockNumber >= fromBlock),
        implementation: found.implementation,
        codeHash: codeHash(found.implementation),
      };
    },
    async codeHash(address) {
      if (script.down) throw new Error('Besu node down (scripted)');
      return codeHash(address);
    },
    async chainId() {
      return script.chainId ?? 1337;
    },
    async block(at) {
      if (script.down) throw new Error('Besu node down (scripted)');
      const number = at === 'latest' ? ledger.block : at;
      return { number, hash: `0x${number.toString(16).padStart(64, 'b')}`, timestamp: ledger.timestampOf(number) };
    },
  };
}
