import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instanceActions } from './asset-instance-actions.ts';

const maker = { id: 'maker', roles: ['bi.operator'] };
const otherOperator = { id: 'operator-2', roles: ['bi.operator'] };
const approver = { id: 'approver', roles: ['bi.approver'] };
const supervisor = { id: 'supervisor', roles: ['bi.supervisor'] };
const instance = (status: string, failure: string | null = null) => ({ status, makerId: maker.id, failure });

test('only its maker submits a draft', () => {
  assert.deepEqual(instanceActions(instance('DRAFT'), maker), ['submit']);
  assert.deepEqual(instanceActions(instance('DRAFT'), otherOperator), []);
  assert.deepEqual(instanceActions(instance('DRAFT'), approver), []);
});

test('a BI Approver approves or rejects a submission, never its maker, even holding both roles', () => {
  assert.deepEqual(instanceActions(instance('PENDING_APPROVAL'), approver), ['approve', 'reject']);
  assert.deepEqual(instanceActions(instance('PENDING_APPROVAL'), { id: maker.id, roles: ['bi.operator', 'bi.approver'] }), []);
  assert.deepEqual(instanceActions(instance('PENDING_APPROVAL'), maker), []);
});

test('a BI Operator resumes or abandons a stopped deployment; a registered one only resumes', () => {
  assert.deepEqual(instanceActions(instance('DEPLOYING', 'deploy-noto: timeout'), otherOperator), ['resume', 'abandon']);
  assert.deepEqual(instanceActions(instance('APPROVED', 'pin-terms-manifest: timeout'), maker), ['resume', 'abandon']);
  assert.deepEqual(instanceActions(instance('DEPLOYED', 'activate: timeout'), maker), ['resume']);
  assert.deepEqual(instanceActions(instance('DEPLOYING'), maker), []); // still running
  assert.deepEqual(instanceActions(instance('DEPLOYING', 'deploy-noto: timeout'), approver), []);
});

test('offers nothing on an active or abandoned instance, or to a reader', () => {
  for (const status of ['ACTIVE', 'ABANDONED']) assert.deepEqual(instanceActions(instance(status, 'x: y'), maker), []);
  assert.deepEqual(instanceActions(instance('PENDING_APPROVAL'), supervisor), []);
});
