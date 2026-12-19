import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingApprovals } from './approvals.ts';

const bi = { role: 'bi' as const, modules: ['product-series', 'mock-rtgs', 'mock-detp'] };
const bank = { role: 'bank' as const, modules: [] };
const approver = { id: 'approver', roles: ['bi.approver'] };
const issuerRep = { id: 'issuer-rep', roles: ['bi.issuer-rep'] };
const operator = { id: 'operator', roles: ['bi.operator'] };
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });

/** BI with one record of every kind awaiting a decision, and records nobody may decide. */
const biData: Record<string, unknown> = {
  '/v1/instructions?limit=100': page(
    [
      { id: 'i1', operation: 'rd.issuance.void', payload: { conversionId: 'c1' }, status: 'pending', makerId: 'operator', createdAt: '2026-12-18T01:00:00Z' },
      { id: 'i2', operation: 'rd.issuance.void', payload: { conversionId: 'c2' }, status: 'approved', makerId: 'operator', createdAt: '2026-12-18T01:01:00Z' },
    ],
    'next',
  ),
  '/v1/instructions?limit=100&cursor=next': page([
    { id: 'i3', operation: 'rd.conversion-pause.lift', payload: { reason: 'Incident closed' }, status: 'pending', makerId: 'policy-admin', createdAt: '2026-12-18T05:00:00Z' },
    { id: 'i4', operation: 'coupon-event.retry', payload: { couponEventId: 'c1' }, status: 'pending', makerId: 'operator', createdAt: '2026-12-18T09:00:00Z' },
    { id: 'i5', operation: 'rd.policy.change', payload: { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true }, status: 'pending', makerId: 'policy-admin', createdAt: '2026-12-18T10:00:00Z' },
    { id: 'i6', operation: 'mirror.correction', payload: { seriesCode: 'RD', reason: 'Callback failed' }, status: 'pending', makerId: 'operator', createdAt: '2026-12-18T11:00:00Z' },
    { id: 'i7', operation: 'dfabi.pause.lift', payload: { seriesCode: 'SRBI-002', reason: 'Mirror corrected' }, status: 'pending', makerId: 'policy-admin', createdAt: '2026-12-18T11:30:00Z' },
    { id: 'i8', operation: 'settlement-attempt.recover', payload: { attemptId: 'att1' }, status: 'pending', makerId: 'operator', createdAt: '2026-12-18T11:45:00Z' },
  ]),
  '/v1/organizations': [{ id: 'bri', name: 'Bank BRI' }],
  '/v1/settlement-attempts/att1': { id: 'att1', operationType: 'dfabi.primary-award', businessReference: 'SRBI-001-T1/bri' },
  '/v1/series?limit=100': page([
    { id: 's1', seriesCode: 'SRBI-001', status: 'PENDING_APPROVAL', termsVersion: 1, terms: { name: 'SRBI 001' } },
    { id: 's2', seriesCode: 'SBN-SIM-001', status: 'PENDING_ISSUER_APPROVAL', termsVersion: 2, terms: { name: 'SBN Simulasi 001' } },
    { id: 's3', seriesCode: 'SRBI-002', status: 'APPROVED', termsVersion: 1, terms: { name: 'SRBI 002' } },
  ]),
  '/v1/series/s1': { versions: [{ termsVersion: 1, makerId: 'operator', checkerId: null, createdAt: '2026-12-18T02:00:00Z' }] },
  '/v1/series/s2': { versions: [{ termsVersion: 2, makerId: 'operator', checkerId: 'approver', createdAt: '2026-12-18T03:00:00Z' }] },
  '/v1/asset-instances?limit=100': page([
    { id: 'a1', seriesId: null, seriesCode: 'RD', status: 'PENDING_APPROVAL', makerId: 'operator', createdAt: '2026-12-18T00:30:00Z' },
    { id: 'a2', seriesId: 's3', seriesCode: 'SRBI-002', status: 'ACTIVE', makerId: 'operator', createdAt: '2026-12-17T00:00:00Z' },
  ]),
  '/v1/series/s3/tranches?limit=100': page([
    { id: 't1', trancheReference: 'SRBI-002-T1', cap: '5000000000', status: 'PENDING_APPROVAL', makerId: 'operator', createdAt: '2026-12-18T04:00:00Z' },
  ]),
  '/v1/auctions': [
    { id: 'au1', seriesCode: 'SRBI-002', settlementDate: '2026-12-21', status: 'AWARDS_PROPOSED', createdAt: '2026-12-18T06:00:00Z' },
    { id: 'au2', seriesCode: 'SRBI-002', settlementDate: '2026-12-22', status: 'OPEN', createdAt: '2026-12-18T07:00:00Z' },
  ],
  '/v1/auctions/au1/awards': { status: 'PROPOSED', makerId: 'operator', checkerId: null, awards: [] },
  '/v1/mint-authorizations': [
    { id: 'm2', trancheReference: 'SRBI-002-T1', amount: '3000000000', status: 'PENDING_APPROVAL', makerId: 'operator', createdAt: '2026-12-18T08:00:00Z' },
    { id: 'm1', trancheReference: 'SRBI-001-T1', amount: '1000000000', status: 'REJECTED', makerId: 'operator', createdAt: '2026-12-18T07:30:00Z' },
  ],
  '/v1/redemption-events': [
    { id: 'r1', seriesCode: 'SBN-SIM-001', total: '40000000000000', status: 'PENDING_APPROVAL', makerId: 'operator', checkerId: null, createdAt: '2026-12-18T09:30:00Z', decidedAt: null },
    { id: 'r2', seriesCode: 'SBN-SIM-002', total: '20000000000000', status: 'PENDING_ISSUER_APPROVAL', makerId: 'operator', checkerId: 'approver-2', createdAt: '2026-12-18T07:00:00Z', decidedAt: '2026-12-18T09:40:00Z' },
  ],
  '/v1/retirements': [
    { id: 'x1', seriesCode: 'SRBI-003', status: 'PENDING_APPROVAL', makerId: 'operator', checkerId: null, createdAt: '2026-12-18T10:30:00Z', decidedAt: null },
    { id: 'x2', seriesCode: 'SBN-SIM-003', status: 'PENDING_ISSUER_APPROVAL', makerId: 'operator', checkerId: 'approver-2', createdAt: '2026-12-18T08:00:00Z', decidedAt: '2026-12-18T12:00:00Z' },
    { id: 'x0', seriesCode: 'SRBI-000', status: 'RETIRED', makerId: 'operator', checkerId: 'approver-2', createdAt: '2026-12-18T06:00:00Z', decidedAt: '2026-12-18T06:10:00Z' },
  ],
  '/v1/proceeds-sweeps': [
    { id: 'w1', trancheReference: 'SRBI-001-T1', amount: '9825000000000', status: 'PENDING_APPROVAL', makerId: 'operator', createdAt: '2026-12-18T10:00:00Z' },
    { id: 'w0', trancheReference: 'SRBI-000-T1', amount: '9825000000000', status: 'SWEPT', makerId: 'operator', createdAt: '2026-12-18T06:45:00Z' },
  ],
  '/v1/inventory-burns': [
    { id: 'b1', trancheReference: 'SRBI-001-T1', amount: '2000000000', status: 'PENDING_APPROVAL', makerId: 'operator', createdAt: '2026-12-18T09:00:00Z' },
    { id: 'b0', trancheReference: 'SRBI-000-T1', amount: '1000000000', status: 'APPROVED', makerId: 'operator', createdAt: '2026-12-18T06:30:00Z' },
  ],
};

function fakeGet(data: Record<string, unknown>) {
  const asked: string[] = [];
  const get = async <T>(path: string) => {
    asked.push(path);
    if (!(path in data)) throw new Error(`unexpected ${path}`);
    return data[path] as T;
  };
  return { get, asked };
}

test('a BI Approver sees every pending decision across modules, oldest first, each linked to its record', async () => {
  const { get } = fakeGet(biData);
  const queue = await pendingApprovals(get, bi, approver);
  assert.deepEqual(
    queue.map((a) => [a.what, a.view, a.focus]),
    [
      ['Asset Instance deployment', 'supply', 'a1'],
      ['Void of an RD Issuance', 'conversions', undefined],
      ['Series terms', 'products', 's1'],
      ['Tranche', 'products', 's3'],
      ['Lift of the conversion pause', 'reconciliation', undefined],
      ['Awards', 'auctions', 'au1'],
      ['Mint authorization', 'auctions', undefined],
      ['Release of a held Coupon Event', 'asset-servicing', undefined],
      ['Inventory burn', 'auctions', undefined],
      ['Redemption Entitlements', 'asset-servicing', 'r1'],
      ['RD policy change', 'approvals', undefined],
      ['Proceeds Sweep', 'asset-servicing', undefined],
      ['Retirement', 'asset-servicing', 'x1'],
      ['Mirror correction', 'reconciliation', undefined],
      ['Lift of a Series pause', 'reconciliation', undefined],
      ['Recovery of a Settlement Attempt', 'recovery', undefined],
    ],
  );
  // Names, never identifiers (CODING_STANDARDS.md Frontend).
  assert.equal(queue.find((a) => a.what === 'Recovery of a Settlement Attempt')?.subject, 'Primary Award · SRBI-001-T1/bri');
  assert.equal(queue.find((a) => a.what === 'Mirror correction')?.subject, 'RD · Callback failed');
  assert.equal(queue.find((a) => a.what === 'Lift of a Series pause')?.subject, 'SRBI-002 · Mirror corrected');
  assert.equal(queue.find((a) => a.what === 'Proceeds Sweep')?.subject, 'SRBI-001-T1 · Rp 982.500.000');
  assert.equal(queue.find((a) => a.what === 'Redemption Entitlements')?.subject, 'SBN-SIM-001 Redemption · Rp 4.000.000.000');
  assert.equal(queue.find((a) => a.what === 'RD policy change')?.subject, 'Freeze Bank BRI · RD Settlement Wallet');
  assert.equal(queue.find((a) => a.what === 'Inventory burn')?.subject, 'SRBI-001-T1 · unsold Nominal Rp 2.000.000.000');
  assert.equal(queue.find((a) => a.what === 'Mint authorization')?.subject, 'SRBI-002-T1 · Nominal Rp 3.000.000.000');
  assert.equal(queue.find((a) => a.what === 'Tranche')?.subject, 'SRBI-002-T1 · cap Rp 5.000.000.000');
  assert.equal(queue.find((a) => a.what === 'Awards')?.subject, 'SRBI-002 Auction of 21 Dec 2026');
});

test("the Issuer Representative sees only the Issuer's approvals, and reads nothing else", async () => {
  const { get, asked } = fakeGet(biData);
  const queue = await pendingApprovals(get, bi, issuerRep);
  assert.deepEqual(
    queue.map((a) => [a.what, a.subject, a.focus]),
    [
      ["Issuer's approval of Series terms", 'SBN Simulasi 001 · terms version 2', 's2'],
      ["Issuer's approval of Redemption Entitlements", 'SBN-SIM-002 Redemption · Rp 2.000.000.000', 'r2'],
      ["Issuer's approval of a Retirement", 'SBN-SIM-003 Retirement', 'x2'],
    ],
  );
  assert.deepEqual(asked, ['/v1/series?limit=100', '/v1/redemption-events', '/v1/retirements', '/v1/series/s2']);
});

test('nobody is queued their own submission', async () => {
  const { get } = fakeGet({
    ...biData,
    '/v1/series/s1': { versions: [{ termsVersion: 1, makerId: 'approver', checkerId: null, createdAt: '2026-12-18T02:00:00Z' }] },
    '/v1/auctions/au1/awards': { status: 'PROPOSED', makerId: 'approver', checkerId: null, awards: [] },
    '/v1/mint-authorizations': [{ id: 'm2', trancheReference: 'SRBI-002-T1', amount: '3000000000', status: 'PENDING_APPROVAL', makerId: 'approver', createdAt: '2026-12-18T08:00:00Z' }],
    '/v1/inventory-burns': [{ id: 'b1', trancheReference: 'SRBI-001-T1', amount: '2000000000', status: 'PENDING_APPROVAL', makerId: 'approver', createdAt: '2026-12-18T09:00:00Z' }],
    '/v1/proceeds-sweeps': [{ id: 'w1', trancheReference: 'SRBI-001-T1', amount: '9825000000000', status: 'PENDING_APPROVAL', makerId: 'approver', createdAt: '2026-12-18T10:00:00Z' }],
  });
  const queue = await pendingApprovals(get, bi, approver);
  assert.equal(queue.some((a) => a.focus === 's1' || a.focus === 'au1' || a.key === 'mint-authorization/m2' || a.key === 'inventory-burn/b1' || a.key === 'proceeds-sweep/w1'), false);
});

test('a maker approves nothing and reads nothing', async () => {
  const { get, asked } = fakeGet(biData);
  assert.deepEqual(await pendingApprovals(get, bi, operator), []);
  assert.deepEqual(asked, []);
});

test("a Bank Approver sees its bank's pending Instructions with what they ask", async () => {
  const { get } = fakeGet({
    '/v1/instructions?limit=100': page([
      { id: 'b1', operation: 'auction.bid', payload: { auctionId: 'au1', nominal: '1000000000', price: '98.5' }, status: 'pending', makerId: 'bank-operator', createdAt: '2026-12-18T01:00:00Z' },
      { id: 'b2', operation: 'rd.issuance', payload: { amount: '1000000000' }, status: 'pending', makerId: 'bank-operator', createdAt: '2026-12-18T02:00:00Z' },
      { id: 'b3', operation: 'rd.transfer', payload: { recipient: 'mandiri', amount: '2500000' }, status: 'pending', makerId: 'bank-operator', createdAt: '2026-12-18T03:00:00Z' },
      { id: 'b4', operation: 'rd.redemption', payload: { amount: '5000000' }, status: 'pending', makerId: 'bank-operator', createdAt: '2026-12-18T04:00:00Z' },
    ]),
  });
  const queue = await pendingApprovals(get, bank, { id: 'bank-approver', roles: ['bank.approver'] });
  assert.deepEqual(
    queue.map((a) => [a.what, a.subject, a.view]),
    [
      ['Auction bid', 'Nominal Rp 1.000.000.000 at price 98.5%', 'auctions'],
      ['RD Issuance', 'Rp 100.000', 'conversions'],
      ['RD transfer', 'Rp 250', 'transfers'],
      ['RD Redemption', 'Rp 500', 'conversions'],
    ],
  );
});
