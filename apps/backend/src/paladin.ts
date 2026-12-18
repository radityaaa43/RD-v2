// The Paladin adapter (spec §3.3, ADR-0015): the only code that imports the Paladin SDK. It speaks to this Organization's own
// node and answers in domain terms, so SDK shapes never leave this file. Tests use test/scripted-paladin.ts in its place.
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { Algorithms, Verifiers } from '@lfdecentralizedtrust/paladin-sdk';

// The SDK is CommonJS exporting its client as `exports.default`. Node and Vitest disagree on what a default import of it
// gives; require gives the same everywhere.
const { default: PaladinClient } = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;

export type NodeHealth = { ok: true; node: string; blockHeight: number } | { ok: false; problem: string };

export interface PaladinAdapter {
  /** Whether the node answers, its transport name and the last base-ledger block it has confirmed. */
  health(): Promise<NodeHealth>;
  /** The ledger (Ethereum) address of a Signing Identity held in the node's key manager; the key never leaves the node. */
  resolveSigningIdentity(signingIdentity: string): Promise<string>;
}

export function paladinAdapter(url: string): PaladinAdapter {
  // Errors are handled here; the SDK's own handler would log every failed call a second time.
  const client = new PaladinClient({ url, onError: () => {} });

  return {
    async health() {
      try {
        const [node, blockHeight] = await Promise.all([client.transport.nodeName(), client.bidx.getConfirmedBlockHeight()]);
        // The node sends the height as a JSON string, although the SDK types it as a number.
        return { ok: true, node, blockHeight: Number(blockHeight) };
      } catch (err) {
        return { ok: false, problem: problemOf(err) };
      }
    },

    async resolveSigningIdentity(signingIdentity) {
      try {
        return await client.ptx.resolveVerifier(signingIdentity, Algorithms.ECDSA_SECP256K1, Verifiers.ETH_ADDRESS);
      } catch (err) {
        // eslint-disable-next-line preserve-caught-error -- the cause is an SDK error, a shape that stays inside the adapter
        throw new Error(`Paladin could not resolve Signing Identity ${signingIdentity}: ${problemOf(err)}`);
      }
    },
  };
}

/** The node's JSON-RPC error message, or the transport failure; never the SDK's error object, which carries request details. */
function problemOf(err: unknown): string {
  const rpc = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message;
  return rpc ?? (err instanceof Error ? err.message : String(err));
}
