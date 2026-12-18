import type { NodeHealth, PaladinAdapter } from '../src/paladin.ts';

/** What a scripted node answers. Tests change it between calls: set `down` to take the node away. */
export interface PaladinScript {
  node: string;
  blockHeight: number;
  down?: boolean;
  /** Signing Identity → ledger address; any other identity fails as the node would. */
  signingIdentities: Record<string, string>;
}

/** Stands in for the Paladin adapter in S1 tests (spec §11.2): same interface, answers read from the script on every call. */
export function scriptedPaladin(script: PaladinScript): PaladinAdapter {
  return {
    async health(): Promise<NodeHealth> {
      return script.down ? { ok: false, problem: 'node down (scripted)' } : { ok: true, node: script.node, blockHeight: script.blockHeight };
    },
    async resolveSigningIdentity(signingIdentity) {
      const address = script.down ? undefined : script.signingIdentities[signingIdentity];
      if (!address) throw new Error(`Paladin could not resolve Signing Identity ${signingIdentity}: scripted`);
      return address;
    },
  };
}
