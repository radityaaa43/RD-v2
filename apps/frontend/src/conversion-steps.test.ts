// Run by `pnpm test` with Node's own test runner: no test framework in the frontend.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextStep } from './conversion-steps.ts';

const base = { status: 'MINT_PENDING', overdueAt: null, attempt: { status: 'PENDING' }, actions: [], failure: null };

test('BI sees an UNKNOWN mint as waiting on the ledger, never as failed', () => {
  assert.equal(nextStep({ ...base, attempt: { status: 'UNKNOWN' } }, 'bi'), 'Waiting for the ledger to show the mint');
});

test('BI is offered the void once compensation is allowed, and the reversal once the void is confirmed', () => {
  assert.equal(nextStep({ ...base, overdueAt: '2026-12-18T05:00:00Z', actions: ['request-void'] }, 'bi'), 'Overdue: a BI Operator may request a void');
  assert.equal(nextStep({ ...base, status: 'VOIDED', actions: ['request-reversal'] }, 'bi'), 'Void confirmed on the ledger: a BI Operator may request the reversal');
});

test('a bank sees what BI is doing and that it has nothing to do until the outcome', () => {
  assert.equal(nextStep({ ...base, status: 'ISSUANCE_REQUESTED', attempt: null }, 'bank'), 'Waiting for BI');
  assert.equal(nextStep({ ...base, status: 'ISSUANCE_REQUESTED', attempt: null, overdueAt: '2026-12-18T05:00:00Z' }, 'bank'), 'Overdue: BI is investigating; nothing to do');
  assert.equal(nextStep({ ...base, status: 'VOIDED', attempt: null }, 'bank'), 'BI voided it; the debit will be reversed');
  assert.equal(nextStep({ ...base, status: 'COMPENSATED', attempt: null }, 'bank'), 'Debit reversed; you may request RD issuance again');
  assert.equal(nextStep({ ...base, status: 'ISSUED', attempt: null }, 'bank'), '—');
});

const redemption = { ...base, conversionType: 'REDEMPTION' as const, status: 'DELEGATED' };

test('a bank may cancel its RD Redemption while the burn-lock is with BI, and sees its cancel waiting on BI', () => {
  assert.equal(nextStep({ ...redemption, actions: ['cancel'] }, 'bank'), 'With BI for the burn; you may still cancel');
  assert.equal(nextStep(redemption, 'bank'), 'Cancel requested; BI returns the RD unless the burn is final');
});

test('after the final burn a failed Giro credit is retried, never shown as failed', () => {
  assert.equal(nextStep({ ...redemption, status: 'CREDIT_PENDING', failure: 'Mock RTGS unreachable' }, 'bi'), 'Burn final; the Giro credit is retried until it succeeds');
  assert.equal(nextStep({ ...redemption, status: 'CREDIT_PENDING' }, 'bank'), 'Burn final; crediting the Giro Account');
});

test('a refused redemption locked nothing; a cancelled one returned the RD', () => {
  assert.equal(nextStep({ ...redemption, status: 'REJECTED' }, 'bank'), 'Refused before anything was locked; you may request RD redemption again');
  assert.equal(nextStep({ ...redemption, status: 'CANCELLED' }, 'bank'), 'RD returned to your Wallet');
});
