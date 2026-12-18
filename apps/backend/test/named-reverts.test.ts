// Paladin reports a revert it has no error ABI for as a raw selector (PD012221); the adapter names the settlement guard's,
// the core hooks' and the atom's own errors so a trade's failure text says why (#96 gap, #97).
import { describe, expect, it } from 'vitest';
import { namedReverts } from '../src/paladin.ts';

describe('named reverts', () => {
  it('names the settlement guard errors Paladin could not decode', () => {
    expect(namedReverts('PD012221: No error ABI available to decode 0x33d29c8c')).toBe('PD012221: No error ABI available to decode 0x33d29c8c (TradingCutoffPassed)');
    expect(namedReverts('PD012221: No error ABI available to decode 0x41875f2a')).toContain('(InsideFreezeWindow)');
    expect(namedReverts('reverted: 0x70f65caa')).toContain('(DeadlinePassed)');
  });

  it('names a DFABI core hook error and leaves an unknown selector as it is', () => {
    expect(namedReverts('No error ABI available to decode 0x0b5f6bf0')).toContain('(MarketClosed)');
    expect(namedReverts('No error ABI available to decode 0xdeadbeef')).not.toContain('(');
    expect(namedReverts('reverted: MarketClosed')).toBe('reverted: MarketClosed');
  });
});
