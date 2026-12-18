// Per-atom Signing Identities (spec §8.6) and the check every party runs before it delegates a lock to an atom (§5.0:
// "A party never delegates before verifying the atom"; T15).
import type { PaladinAdapter, PreparedLock } from './paladin.ts';

/**
 * The Signing Identity through which an Organization takes part in one atom: unique to that atom, never reused, never a
 * Wallet. Its key is created on demand in the Organization's own key manager; the factory refuses an address used before.
 */
export const atomSigningIdentity = (organizationId: string, atomRef: string) => `${organizationId}.atom.${atomRef}`;

export interface AtomExpectation {
  /** What this party receives: outputs on `noto` addressed to `owner` (a ledger address), totalling `amount`. */
  receive: { noto: string; owner: string; amount: string }[];
  /** The legs this party prepared: the atom must spend and release each exactly as Noto prepared it. */
  give: PreparedLock[];
  /** This party's per-atom Signing Identity address, which must both execute and cancel. */
  identity: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Checks an atom against what this party agreed, from its own node only: the prepared outputs addressed to it must be
 * states its node holds, owned by it, for the agreed amount, and bound to the atom's legs; its own legs and releases
 * must be the calls it prepared. Returns the problems found; an empty list means the party may delegate.
 */
export async function verifyAtom(paladin: PaladinAdapter, address: string, expected: AtomExpectation): Promise<string[]> {
  const atom = await paladin.atom(address);
  const problems: string[] = [];
  if (atom.status !== 'PENDING') problems.push(`the atom is ${atom.status}`);
  for (const leg of expected.give) {
    if (!atom.legs.some((l) => same(l.noto, leg.noto) && same(l.call, leg.spendCall))) problems.push(`no leg spends lock ${leg.lockId} as prepared`);
    if (!atom.releases.some((r) => same(r.noto, leg.noto) && same(r.call, leg.cancelCall))) problems.push(`no release returns lock ${leg.lockId}`);
  }
  for (const { noto, owner, amount } of expected.receive) {
    const outputs = atom.legs.filter((l) => same(l.noto, noto)).flatMap((l) => l.outputs);
    const states = await paladin.notoStates(noto, outputs);
    const total = states.filter((s) => same(s.owner, owner)).reduce((sum, s) => sum + BigInt(s.amount), 0n);
    if (total !== BigInt(amount)) problems.push(`the atom pays ${total} of ${noto} to ${owner}, not ${amount}`);
  }
  if (!atom.executors.some((e) => same(e, expected.identity))) problems.push('this party cannot execute the atom');
  if (!atom.cancellers.some((c) => same(c, expected.identity))) problems.push('this party cannot cancel the atom');
  return problems;
}
