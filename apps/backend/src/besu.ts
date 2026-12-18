// This Organization's own Besu node, read for what its Paladin node does not serve: the ERC-1967 implementation slot,
// runtime bytecode and a proxy's `Upgraded` events (spec §8.7). Read-only: nothing is ever sent to Besu from here.
import { dataSlice, id as eventTopic, keccak256, toQuantity } from 'ethers';

/** ERC-1967 implementation slot: `bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)`. */
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const upgradedTopic = eventTopic('Upgraded(address)');
/** Besu's default `--rpc-max-logs-range`: logs are read in windows of this many blocks. */
const logWindow = 5000;

/** One proxy, read at one block. Addresses are lowercase. */
export interface ProxyInspection {
  block: number;
  /** The proxy's ERC-1967 `Upgraded` events from `fromBlock` up to `block`, oldest first. */
  upgrades: { implementation: string; blockNumber: number }[];
  /** The address in the proxy's ERC-1967 implementation slot. */
  implementation: string;
  /** keccak256 of that implementation's runtime bytecode. */
  codeHash: string;
}

export interface BesuAdapter {
  inspectProxy(proxy: string, fromBlock: number): Promise<ProxyInspection>;
  /** keccak256 of the runtime bytecode at an address, at the latest block. */
  codeHash(address: string): Promise<string>;
  /** The node's `eth_chainId`. */
  chainId(): Promise<number>;
  /** A block's number, hash and timestamp (seconds); with QBFT a block is final once the node has it. */
  block(at: number | 'latest'): Promise<{ number: number; hash: string; timestamp: number }>;
}

/** Refuses to start a backend whose configured CHAIN_ID is not its own Besu node's chain id: commitments would not verify. */
export async function checkChainId(besu: BesuAdapter, chainId: number) {
  const actual = await besu.chainId();
  if (actual !== chainId) throw new Error(`CHAIN_ID ${chainId} is not the chain id ${actual} of this Organization's Besu node`);
}

export function besuAdapter(url: string): BesuAdapter {
  async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error || body.result === undefined) throw new Error(`Besu ${method}: ${body.error?.message ?? `HTTP ${res.status}`}`);
    return body.result;
  }
  const address = (word: string) => dataSlice(word, 12).toLowerCase();
  const codeHash = async (at: string, block: string) => keccak256(await rpc<string>('eth_getCode', [at, block]));

  return {
    async inspectProxy(proxy, fromBlock) {
      const block = Number(await rpc<string>('eth_blockNumber', []));
      const upgrades: ProxyInspection['upgrades'] = [];
      // ponytail: a proxy's first inspection scans from block 0 in log windows, once; its checkpoint then moves on.
      for (let from = fromBlock; from <= block; from += logWindow) {
        const logs = await rpc<{ topics: string[]; blockNumber: string }[]>('eth_getLogs', [
          { address: proxy, topics: [upgradedTopic], fromBlock: toQuantity(from), toBlock: toQuantity(Math.min(from + logWindow - 1, block)) },
        ]);
        upgrades.push(...logs.map((l) => ({ implementation: address(l.topics[1]!), blockNumber: Number(l.blockNumber) })));
      }
      const implementation = address(await rpc<string>('eth_getStorageAt', [proxy, implementationSlot, toQuantity(block)]));
      return { block, upgrades, implementation, codeHash: await codeHash(implementation, toQuantity(block)) };
    },
    codeHash: (at) => codeHash(at, 'latest'),
    chainId: async () => Number(await rpc<string>('eth_chainId', [])),
    async block(at) {
      const b = await rpc<{ number: string; hash: string; timestamp: string } | null>('eth_getBlockByNumber', [at === 'latest' ? at : toQuantity(at), false]);
      if (!b) throw new Error(`Besu has no block ${at}`);
      return { number: Number(b.number), hash: b.hash, timestamp: Number(b.timestamp) };
    },
  };
}
