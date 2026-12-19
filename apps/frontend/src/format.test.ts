// Run by `pnpm test` with Node's own test runner: no test framework in the frontend.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatNominal, formatRupiah, limitToRaw, nominalFromText, rupiahToRaw } from './format.ts';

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

test('reads a typed rupiah amount as raw ledger units, whole sen only', () => {
  assert.equal(rupiahToRaw('100.000'), '1000000000');
  assert.equal(rupiahToRaw('100000'), '1000000000');
  assert.equal(rupiahToRaw('97.123.450,5'), '971234505000');
  assert.equal(rupiahToRaw('0,01'), '100');
  assert.equal(rupiahToRaw('10.000.000.000.000'), '100000000000000000');
  for (const refused of ['0', '0,00', '1,005', '-5', '1.00', 'abc', '']) assert.equal(rupiahToRaw(refused), null, refused);
});

test('reads a typed Garuda limit: empty is not active, otherwise a whole-sen rupiah amount', () => {
  assert.equal(limitToRaw(''), '0');
  assert.equal(limitToRaw('  '), '0');
  assert.equal(limitToRaw('10.000.000.000.000'), '100000000000000000');
  assert.equal(limitToRaw('0'), null);
  assert.equal(limitToRaw('1,005'), null);
});

test('a Nominal typed with grouping is whole rupiah, or null', () => {
  assert.equal(nominalFromText('1.000.000'), '1000000');
  assert.equal(nominalFromText('2000000000'), '2000000000');
  assert.equal(nominalFromText('1.000,50'), null);
  assert.equal(nominalFromText('0'), null);
  assert.equal(nominalFromText('abc'), null);
});

test('a Nominal in whole rupiah shows in full form', () => {
  assert.equal(formatNominal('1000000000'), 'Rp 1.000.000.000');
});
