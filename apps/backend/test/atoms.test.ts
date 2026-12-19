// S1: the check every party runs before it delegates a lock to an atom (spec §5.0: "A party never delegates before
// verifying the atom"). The atom must be one the configured RestrictedAtomFactory deployed, in the transaction the creator
// names, with RestrictedAtom's runtime code, and it must call the configured settlement guard first; matching getters
// alone prove nothing.
import { describe, expect, it } from 'vitest';
import { verifyAtom, type AtomExpectation } from '../src/atoms.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedFactory, scriptedGuard, scriptedPaladin, ScriptedLedger } from './scripted-paladin.ts';

const ledger = new ScriptedLedger();
const paladin = scriptedPaladin({ node: 'bri', blockHeight: 1 }, ledger);
const besu = scriptedBesu(ledger);
const identity = ledger.addressOf('bri', 'bri.atom.t-1');
const settlement = { kind: 'SECONDARY' as const, seriesInstance: `0x${'11'.repeat(32)}`, rdInstance: `0x${'22'.repeat(32)}`, deadline: 2_000_000_000, tradeCommitment: `0x${'33'.repeat(32)}` };
const created = await paladin.createAtom('atoms-test/atom', scriptedFactory, 'bri.atom.t-1', settlement, [], [identity], [identity]);
const expectation = (over: Partial<AtomExpectation> = {}): AtomExpectation => ({
  receive: [],
  give: [],
  identity,
  factory: scriptedFactory,
  deployment: created.receipt.transactionHash,
  settlement: { ...settlement, guard: scriptedGuard },
  ...over,
});

describe('verifyAtom', () => {
  it('passes an atom the configured factory deployed in the named transaction, calling the configured guard first', async () => {
    expect(await verifyAtom(paladin, besu, created.atom, expectation())).toEqual([]);
  });

  it('refuses a look-alike contract whose getters match a real atom: no factory deployment, not RestrictedAtom code', async () => {
    const lookAlike = '0x000000000000000000000000000000000000bad1';
    ledger.atoms.set(lookAlike, structuredClone(ledger.atoms.get(created.atom)!));
    ledger.atomSettlements.set(lookAlike, { ...ledger.atomSettlements.get(created.atom)! });
    ledger.code.set(lookAlike, `0x${'ee'.repeat(32)}`);

    const problems = await verifyAtom(paladin, besu, lookAlike, expectation());

    expect(problems).toContain('the atom factory did not deploy this address in the named transaction');
    expect(problems).toContain('the code at this address is not RestrictedAtom');
  });

  it('refuses an atom from another factory', async () => {
    expect(await verifyAtom(paladin, besu, created.atom, expectation({ factory: '0x00000000000000000000000000000000000000fb' }))).toContain(
      'the atom factory did not deploy this address in the named transaction',
    );
  });

  it('always checks the settlement guard and needs the factory and a Besu node: a party missing any does not delegate', async () => {
    expect(await verifyAtom(paladin, besu, created.atom, expectation({ settlement: { ...settlement, guard: undefined } }))).toContain('no settlement guard is configured');
    expect(await verifyAtom(paladin, besu, created.atom, expectation({ settlement: { ...settlement, guard: '0x00000000000000000000000000000000000000a2' } }))).toContain(
      'the first operation is not the settlement guard',
    );
    expect(await verifyAtom(paladin, besu, created.atom, expectation({ factory: undefined }))).toContain('no RestrictedAtomFactory is configured');
    expect(await verifyAtom(paladin, undefined, created.atom, expectation())).toContain('no Besu node to read the atom code');
  });
});
