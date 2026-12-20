// Paladin reports a revert it has no error ABI for as a raw selector (PD012221); the adapter names the settlement guard's,
// the core hooks' and the atom's own errors so a trade's failure text says why (#96 gap, #97).
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { id } from 'ethers';
import { isLedgerRevert, namedReverts, paladinAdapter } from '../src/paladin.ts';

describe('named reverts', () => {
  it('names the settlement guard errors Paladin could not decode', () => {
    expect(namedReverts('PD012221: No error ABI available to decode 0x33d29c8c')).toBe('PD012221: No error ABI available to decode 0x33d29c8c (TradingCutoffPassed)');
    expect(namedReverts('PD012221: No error ABI available to decode 0x41875f2a')).toContain('(InsideFreezeWindow)');
    expect(namedReverts('reverted: 0x70f65caa')).toContain('(DeadlinePassed)');
  });

  it('names an error that carries arguments, as the node gives it in full', () => {
    const wallet = '9d23197291675293f92b31a5f1e2b22b673224bf';
    const given = `transaction reverted: Optional[0xbfc6c337${wallet.padStart(64, '0')}]`;
    const named = namedReverts(given);
    expect(named.toLowerCase()).toMatch(new RegExp(`^transaction reverted: optional\\[0xbfc6c337 \\([a-z]+\\(0x${wallet}\\)\\)\\]$`));
    expect(namedReverts(named)).toBe(named);
    const belowHolding = `${id('BelowMinimum(uint8)').slice(0, 10)}${'3'.padStart(64, '0')}`;
    expect(namedReverts(belowHolding)).toContain('(BelowMinimum(3))');
    // Something else of the same length stays as it is.
    expect(namedReverts(`0xdeadbeef${'3'.padStart(64, '0')}`)).toBe(`0xdeadbeef${'3'.padStart(64, '0')}`);
  });

  it('names a DFABI core hook error and leaves an unknown selector as it is', () => {
    expect(namedReverts('No error ABI available to decode 0x0b5f6bf0')).toContain('(MarketClosed)');
    expect(namedReverts('No error ABI available to decode 0xdeadbeef')).not.toContain('(');
    expect(namedReverts('reverted: MarketClosed')).toBe('reverted: MarketClosed');
    // A reverted receipt's text passes the adapter's error wrapping too: naming twice adds nothing.
    expect(namedReverts(namedReverts('decode 0x41875f2a'))).toBe('decode 0x41875f2a (InsideFreezeWindow)');
  });
});

describe('named reverts from the node', () => {
  it('names the selector in an error the node returns when it refuses a write (v1.0.1-rc.2 fails the send itself)', async () => {
    const node = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { id } = JSON.parse(body) as { id: number };
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'PD012221: No error ABI available to decode 0x41875f2a' } }));
      });
    });
    await new Promise<void>((r) => node.listen(0, '127.0.0.1', r));
    try {
      const paladin = paladinAdapter(`http://127.0.0.1:${(node.address() as AddressInfo).port}`);
      await expect(paladin.transaction('dfabi.secondary-dvp/k/execute')).rejects.toThrow('0x41875f2a (InsideFreezeWindow)');
    } finally {
      node.close();
    }
  });

  it('one detector tells a ledger revert from a node that did not answer (PO1)', () => {
    expect(isLedgerRevert(new Error('dfabi-policy/1: reverted: 0x9f201845 (LeaseLapsed)'))).toBe(true);
    expect(isLedgerRevert(new Error('reverted: InsideFreezeWindow'))).toBe(true);
    expect(isLedgerRevert(new Error('dfabi-policy/1: no receipt within 30s'))).toBe(false);
    expect(isLedgerRevert('reverted: x')).toBe(false);
  });
});
