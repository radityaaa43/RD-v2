import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionName, flowName, incidentKindName, incidentStep, requestsRecovery } from './recovery-console.ts';

const user = (roles: string[]) => ({ id: 'u1', roles });
const idle = { pending: false, running: false };

test('only an Operator asks to recover, only a stale attempt, and never twice', () => {
  assert.equal(requestsRecovery({ stale: true }, user(['bank.operator']), idle), true);
  assert.equal(requestsRecovery({ stale: true }, user(['bi.operator']), idle), true);
  assert.equal(requestsRecovery({ stale: false }, user(['bank.operator']), idle), false);
  assert.equal(requestsRecovery({ stale: true }, user(['bank.approver']), idle), false);
  assert.equal(requestsRecovery({ stale: true }, user(['bank.viewer']), idle), false);
  assert.equal(requestsRecovery({ stale: true }, user(['bank.operator']), { pending: true, running: false }), false);
  assert.equal(requestsRecovery({ stale: true }, user(['bank.operator']), { pending: false, running: true }), false);
});

test('an incident goes opened, investigated, resolved; an Operator asks for the next step once', () => {
  const operator = user(['bi.operator']);
  assert.equal(incidentStep({ status: 'OPEN' }, operator, false), 'INVESTIGATING');
  assert.equal(incidentStep({ status: 'INVESTIGATING' }, operator, false), 'RESOLVED');
  assert.equal(incidentStep({ status: 'RESOLVED' }, operator, false), undefined);
  assert.equal(incidentStep({ status: 'OPEN' }, operator, true), undefined);
  assert.equal(incidentStep({ status: 'OPEN' }, user(['bi.approver']), false), undefined);
});

test('names the action and the incident as people read them', () => {
  assert.equal(actionName({ kind: 'cancel-atom' }), 'Cancel the atom');
  assert.equal(actionName({ kind: 'await-party', reason: "another Organization's lock waits for its owner" }), "Waits: another Organization's lock waits for its owner");
  assert.equal(incidentKindName('settlement-attempt-escalated'), 'Settlement Attempt escalated');
  assert.equal(incidentKindName('inbox-handler-exhausted'), 'Inbox handler exhausted');
});

test("names a Settlement Attempt's flow and the recovery action, and never shows an unknown code", () => {
  assert.equal(flowName('dfabi.secondary-dvp'), 'Secondary Settlement (DvP)');
  assert.equal(flowName('test.flow'), 'Other settlement flow');
  assert.equal(actionName({ kind: 'new-kind' }), 'Another recovery action');
});
