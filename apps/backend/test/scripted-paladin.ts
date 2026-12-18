import { createHash } from 'node:crypto';
import type { NodeHealth, PaladinAdapter } from '../src/paladin.ts';

/** What a scripted node answers. Tests change it between calls: set `down` to take the node away. */
export interface PaladinScript {
  node: string;
  blockHeight: number;
  down?: boolean;
}

/**
 * Stands in for the Paladin adapter in S1 tests (spec §11.2): same interface, answers read from the script on every call.
 * Like a node whose key manager derives keys on demand, it resolves any Signing Identity to a stable address of its own.
 */
export function scriptedPaladin(script: PaladinScript): PaladinAdapter {
  return {
    async health(): Promise<NodeHealth> {
      return script.down ? { ok: false, problem: 'node down (scripted)' } : { ok: true, node: script.node, blockHeight: script.blockHeight };
    },
    async resolveSigningIdentity(signingIdentity) {
      if (script.down) throw new Error(`Paladin could not resolve Signing Identity ${signingIdentity}: node down (scripted)`);
      return `0x${createHash('sha256').update(`${script.node}/${signingIdentity}`).digest('hex').slice(0, 40)}`;
    },
  };
}
