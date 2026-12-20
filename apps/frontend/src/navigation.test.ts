import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sidebar } from './navigation.ts';

const bi = { role: 'bi' as const, modules: ['product-series', 'mock-rtgs', 'business-calendar', 'mock-detp'] };
const bank = { role: 'bank' as const, modules: [] };
const labels = (groups: ReturnType<typeof sidebar>) => groups.map((g) => [g.label, g.items.map((i) => i.label)]);

test('a BI Approver gets the BI stack, Approvals included', () => {
  assert.deepEqual(labels(sidebar(bi, ['bi.approver'])), [
    ['Workspace', ['Dashboard', 'Approvals']],
    ['Rupiah Digital', ['Conversions', 'Transfers', 'Supply & backing']],
    ['DFABI', ['Products & series', 'Auctions', 'Asset servicing']],
    ['Operations', ['Settlements', 'Reconciliation', 'Recovery Console']],
  ]);
});

test('a BI Operator approves nothing, so has no Approvals', () => {
  assert.deepEqual(sidebar(bi, ['bi.operator'])[0]!.items.map((i) => i.label), ['Dashboard']);
});

test('the Issuer Representative sees only what it may use; empty groups are left out', () => {
  assert.deepEqual(labels(sidebar(bi, ['bi.issuer-rep'])), [
    ['Workspace', ['Dashboard', 'Approvals']],
    ['DFABI', ['Products & series', 'Asset servicing']],
  ]);
});

test('a BI Policy Administrator reaches Reconciliation for the conversion pause', () => {
  assert.deepEqual(labels(sidebar(bi, ['bi.policy-admin'])), [
    ['Workspace', ['Dashboard']],
    ['Operations', ['Reconciliation']],
  ]);
});

test('a bank gets the bank stack: RD wallet, Conversions, Transfers, Auctions, Secondary market, Asset servicing, Settlements and Recovery Console, no BI-only module', () => {
  assert.deepEqual(labels(sidebar(bank, ['bank.approver'])), [
    ['Workspace', ['Dashboard', 'Approvals']],
    ['Rupiah Digital', ['RD wallet', 'Conversions', 'Transfers']],
    ['DFABI', ['Auctions', 'Secondary market', 'Asset servicing']],
    ['Operations', ['Settlements', 'Recovery Console']],
  ]);
  assert.deepEqual(labels(sidebar(bank, ['bank.user-admin'])), [['Workspace', ['Dashboard']]]);
});

test('a Bank Operator reaches Conversions, where it requests RD Issuance and RD Redemption', () => {
  assert.ok(sidebar(bank, ['bank.operator']).some((g) => g.items.some((i) => i.view === 'conversions')));
});

test('Policies & limits needs the rd-policy module and a role that reads the policy', () => {
  const withPolicy = { role: 'bi' as const, modules: ['rd-policy'] };
  assert.deepEqual(labels(sidebar(withPolicy, ['bi.policy-admin'])), [
    ['Workspace', ['Dashboard']],
    ['Operations', ['Reconciliation']],
    ['Governance', ['Policies & limits']],
  ]);
  assert.deepEqual(labels(sidebar(withPolicy, ['bi.operator'])).at(-1), ['Operations', ['Settlements', 'Reconciliation', 'Recovery Console']]);
  // The BI Approver decides DFABI market status and eligibility changes there (#97).
  assert.deepEqual(labels(sidebar(withPolicy, ['bi.approver'])).at(-1), ['Governance', ['Policies & limits']]);
});

test('a BI module the backend reports disabled is not offered', () => {
  assert.deepEqual(labels(sidebar({ role: 'bi', modules: ['product-series'] }, ['bi.operator'])), [
    ['Workspace', ['Dashboard']],
    ['Rupiah Digital', ['Conversions', 'Transfers']],
    ['DFABI', ['Products & series', 'Asset servicing']],
    ['Operations', ['Settlements', 'Reconciliation', 'Recovery Console']],
  ]);
});

test("BI's Secondary market is the BI Supervisor's: Secondary Settlements as BI's notary node sees them", () => {
  assert.deepEqual(labels(sidebar(bi, ['bi.supervisor'])).find(([g]) => g === 'DFABI'), ['DFABI', ['Products & series', 'Auctions', 'Secondary market', 'Asset servicing']]);
  assert.ok(!sidebar(bi, ['bi.operator']).some((g) => g.items.some((i) => i.view === 'secondary')));
});

test('Supervision is for the BI Supervisor alone: never a BI Operator, a BI Approver or a bank (AC-15.1)', () => {
  assert.deepEqual(labels(sidebar(bi, ['bi.supervisor'])).at(-1), ['Governance', ['Supervision']]);
  for (const roles of [['bi.operator'], ['bi.approver'], ['bi.policy-admin']]) {
    assert.ok(!sidebar(bi, roles).some((g) => g.items.some((i) => i.view === 'supervision')), roles[0]);
  }
  assert.ok(!sidebar(bank, ['bank.viewer']).some((g) => g.items.some((i) => i.view === 'supervision')));
});

test('each Organization has its own Recovery Console, for its business roles; never the User Administrator or the BI Policy Administrator', () => {
  const hasConsole = (org: Parameters<typeof sidebar>[0], roles: string[]) => sidebar(org, roles).some((g) => g.items.some((i) => i.view === 'recovery'));
  for (const roles of [['bi.operator'], ['bi.approver'], ['bi.supervisor']]) assert.ok(hasConsole(bi, roles), roles[0]);
  for (const roles of [['bank.operator'], ['bank.approver'], ['bank.viewer']]) assert.ok(hasConsole(bank, roles), roles[0]);
  for (const roles of [['bi.policy-admin'], ['bi.user-admin']]) assert.ok(!hasConsole(bi, roles), roles[0]);
  assert.ok(!hasConsole(bank, ['bank.user-admin']));
});
