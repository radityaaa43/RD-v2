// Per-atom Signing Identities (spec §8.6) and the check every party runs before it delegates a lock to an atom (§5.0:
// "A party never delegates before verifying the atom"; T15).
import { readFileSync } from 'node:fs';
import { AbiCoder, getBytes, keccak256 } from 'ethers';
import type { BesuAdapter } from './besu.ts';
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
  /** This party's per-atom Signing Identity address, which must both execute and cancel; only cancel when `executors` names who executes. */
  identity: string;
  /** The configured RestrictedAtomFactory (ATOM_FACTORY_ADDRESS), which must have deployed the atom. */
  factory: string | undefined;
  /** The transaction the creator says deployed the atom: the factory's `AtomDeployed` event in it must name the atom. */
  deployment: string;
  /** When given, the exact executor and canceller sets (ledger addresses), in any order: a secondary DvP's are seller, buyer and BI, and seller and buyer only (AC-09.2). */
  executors?: string[];
  cancellers?: string[];
  /**
   * What the guard must check and the trade commitment the atom must bind (spec §4.5): the atom's commitment is recomputed
   * from its operations, and its deadline may be no later than agreed. `guard` is the configured settlement guard's address,
   * the atom's first operation.
   */
  settlement: AtomSettlement & { guard: string | undefined };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const restrictedAtom = JSON.parse(readFileSync(new URL('../contracts/RestrictedAtom.json', import.meta.url), 'utf8')) as {
  deployedBytecode: string;
  immutableReferences: Record<string, { start: number; length: number }[]>;
};

/** keccak256 of the runtime code `RestrictedAtomFactory` deploys for an atom binding `commitment`: forge's, its one immutable filled in. */
export function restrictedAtomCodeHash(commitment: string): string {
  const code = getBytes(restrictedAtom.deployedBytecode);
  for (const { start } of Object.values(restrictedAtom.immutableReferences).flat()) code.set(getBytes(commitment), start);
  return keccak256(code);
}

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
 * Checks an atom against what this party agreed, from its own nodes only: the configured factory deployed it, so its code
 * is RestrictedAtom's and its getters can be believed; the prepared outputs addressed to this party must be states its
 * node holds, owned by it, for the agreed amount, and bound to the atom's legs; its own legs and releases must be the
 * calls it prepared; its first operation is the configured settlement guard. Returns the problems found; an empty list
 * means the party may delegate.
 */
export async function verifyAtom(paladin: PaladinAdapter, besu: BesuAdapter | undefined, address: string, expected: AtomExpectation): Promise<string[]> {
  const problems: string[] = [];
  if (!expected.factory) problems.push('no RestrictedAtomFactory is configured');
  else if (!(await paladin.atomsDeployed(expected.factory, expected.deployment)).some((a) => same(a, address))) {
    problems.push('the atom factory did not deploy this address in the named transaction');
  }
  const atom = await paladin.atom(address);
  if (!besu) problems.push('no Besu node to read the atom code');
  else if ((await besu.codeHash(address)) !== restrictedAtomCodeHash(atom.commitment)) problems.push('the code at this address is not RestrictedAtom');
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
  if (!expected.executors && !atom.executors.some((e) => same(e, expected.identity))) problems.push('this party cannot execute the atom');
  if (!atom.cancellers.some((c) => same(c, expected.identity))) problems.push('this party cannot cancel the atom');
  const sameSet = (a: string[], b: string[]) => a.length === b.length && b.every((x) => a.some((y) => same(x, y)));
  if (expected.executors && !sameSet(atom.executors, expected.executors)) problems.push('the executors are not exactly the agreed parties');
  if (expected.cancellers && !sameSet(atom.cancellers, expected.cancellers)) problems.push('the cancellers are not exactly the settlement parties');
  const agreed = expected.settlement;
  const { guard } = atom;
  if (guard.kind !== agreed.kind || !same(guard.seriesInstance, agreed.seriesInstance) || !same(guard.rdInstance, agreed.rdInstance)) {
    problems.push('the guard checks another kind of settlement or other Asset Instances');
  }
  if (guard.deadline > agreed.deadline) problems.push('the atom deadline is later than agreed');
  if (!agreed.guard) problems.push('no settlement guard is configured');
  else if (!same(guard.address, agreed.guard)) problems.push('the first operation is not the settlement guard');
  if (problems.length === 0 && !same(atomCommitment(agreed.tradeCommitment, atom), atom.commitment)) problems.push('the atom does not bind the agreed commitment');
  return problems;
}
