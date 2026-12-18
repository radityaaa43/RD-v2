// Reads from this Organization's own Besu node that Paladin does not serve: an ERC-1967 proxy's implementation slot and
// a contract's runtime bytecode, which the deployment saga checks against the approved baseline (spec §3.6, §5.1 step 8).
import { keccak256 } from 'ethers';

/** The ERC-1967 implementation slot: keccak256('eip1967.proxy.implementation') - 1. */
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export interface BesuAdapter {
  /** The implementation behind an ERC-1967 proxy, read from its storage slot, not from an event. */
  implementationOf(proxy: string): Promise<string>;
  /** keccak256 of the runtime bytecode at an address. */
  codeHash(address: string): Promise<string>;
}

export function besuAdapter(url: string): BesuAdapter {
  async function rpc(method: string, params: unknown[]): Promise<string> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { result?: string; error?: { message: string } };
    if (body.error || typeof body.result !== 'string') throw new Error(`Besu ${method}: ${body.error?.message ?? `http-${res.status}`}`);
    return body.result;
  }
  return {
    implementationOf: async (proxy) => `0x${(await rpc('eth_getStorageAt', [proxy, implementationSlot, 'latest'])).slice(-40)}`,
    codeHash: async (address) => keccak256(await rpc('eth_getCode', [address, 'latest'])),
  };
}
