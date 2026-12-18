// Per-atom Signing Identities (spec §8.6) and the check every party runs before it delegates a lock to an atom (§5.0:
// "A party never delegates before verifying the atom"; T15).
import { AbiCoder, keccak256 } from 'ethers';
import type { Atom, AtomSettlement, PaladinAdapter, PreparedLock } from './paladin.ts';

/**
 * The Signing Identity through which an Organization takes part in one atom: unique to that atom, never reused, never a
 * Wallet. Its key is created on demand in the Organization's own key manager; the factory refuses an address used before.
 */
export const atomSigningIdentity = (organizationId: string, atomRef: string) => `${organizationId}.atom.${atomRef}`;

export interface AtomExpectation {
  /** What this party receives: outputs on `noto` addressed to `owner` (a ledger address), totalling `amount`. */
  receive: { noto: string; owner: string; amount: string }[];
  /** The legs this party prepared: the atom must spend and release each exactly as Noto prepared it. */
  give: Pick<PreparedLock, 'noto' | 'lockId' | 'spendCall' | 'cancelCall'>[];
  /** This party's per-atom Signing Identity address, which must both execute and cancel. */
  identity: string;
  /**
   * What the guard must check and the trade commitment the atom must bind (spec §4.5): the atom's commitment is recomputed
   * from its operations, and its deadline may be no later than agreed. `guard`, when known, is the settlement guard's address.
   */
  settlement?: AtomSettlement & { guard?: string };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * `RestrictedAtomFactory.commitmentOf`: the trade commitment bound to the atom's operations (guard call first), releases and
 * authority sets, as the factory derived the atom's `commitment` at creation.
 */
export function atomCommitment(tradeCommitment: string, atom: Omit<Atom, 'address' | 'status' | 'commitment'>): string {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'tuple(address,bytes)[]', 'tuple(address,bytes32,bytes)[]', 'address[]', 'address[]'],
      [
        tradeCommitment,
        [[atom.guard.address, atom.guard.call], ...atom.legs.map((l) => [l.noto, l.call])],
        atom.releases.map((r) => [r.noto, r.lockId, r.call]),
        atom.executors,
        atom.cancellers,
      ],
    ),
  );
}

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
  const agreed = expected.settlement;
  if (agreed) {
    const { guard } = atom;
    if (guard.kind !== agreed.kind || !same(guard.seriesInstance, agreed.seriesInstance) || !same(guard.rdInstance, agreed.rdInstance)) {
      problems.push('the guard checks another kind of settlement or other Asset Instances');
    }
    if (guard.deadline > agreed.deadline) problems.push('the atom deadline is later than agreed');
    if (agreed.guard && !same(guard.address, agreed.guard)) problems.push('the first operation is not the settlement guard');
    if (problems.length === 0 && !same(atomCommitment(agreed.tradeCommitment, atom), atom.commitment)) problems.push('the atom does not bind the agreed commitment');
  }
  return problems;
}
