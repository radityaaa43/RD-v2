// Run by `pnpm test` with Node's own test runner: no test framework in the frontend.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatRupiah } from './format.ts';

test('formats raw ledger units (scale 4) as rupiah with Indonesian grouping, exactly', () => {
  // Worked examples from spec §2.7: Rp1 = 10,000 raw; Rp97,123,450.00 = 971,234,500,000 raw.
  assert.equal(formatRupiah('10000'), 'Rp 1');
  assert.equal(formatRupiah('971234500000'), 'Rp 97.123.450');
  assert.equal(formatRupiah('0'), 'Rp 0');
  assert.equal(formatRupiah('2500'), 'Rp 0,25');
  assert.equal(formatRupiah('1'), 'Rp 0,0001');
  assert.equal(formatRupiah('-2500000000'), '−Rp 250.000');
  // Beyond Number's safe range (Rp 10 T = 1e17 raw) stays exact.
  assert.equal(formatRupiah('100000000000000001'), 'Rp 10.000.000.000.000,0001');
});
