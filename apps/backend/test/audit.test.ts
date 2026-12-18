import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack } from './stack.ts';

describe('audit log on a bank stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bank');
  });
  afterAll(() => stack.stop());

  it('records authentication, role changes, approvals and refusals for the Viewer/Auditor to read', async () => {
    await stack.signIn('bank.operator', 'wrong-password').catch(() => {});
    const operator = await stack.signIn('bank.operator');
    const approver = await stack.signIn('bank.approver');
    const admin = await stack.signIn('bank.user-admin');
    const created = await stack.app.inject({
      method: 'POST',
      url: '/v1/users',
      ...admin,
      payload: { username: 'tari', displayName: 'Tari', password: 'a-long-enough-password', roles: ['bank.operator'] },
    });
    await stack.app.inject({ method: 'PUT', url: `/v1/users/${created.json().id}/roles`, ...admin, payload: { roles: ['bank.viewer'] } });
    const instruction = await stack.app.inject({
      method: 'POST',
      url: '/v1/instructions',
      ...operator,
      payload: { operation: 'rd.transfer', payload: { to: 'mandiri.rd.settlement', amount: '1000' } },
    });
    await stack.app.inject({ method: 'POST', url: `/v1/instructions/${instruction.json().id}/approve`, ...approver });
    await stack.app.inject({ method: 'GET', url: '/v1/users', cookies: operator.cookies }); // refused

    const viewer = await stack.signIn('bank.viewer');
    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: viewer.cookies });

    expect(res.statusCode).toBe(200);
    const events = res.json().items.map((e: { action: string; outcome: string }) => `${e.action} ${e.outcome}`);
    expect(events).toEqual(
      expect.arrayContaining([
        'sign-in refused',
        'sign-in allowed',
        'create-user allowed',
        'assign-roles allowed',
        'submit-instruction allowed',
        'approve-instruction allowed',
        'access refused',
      ]),
    );
    expect(res.json().items[0]).toEqual({
      id: expect.any(String),
      at: expect.any(String),
      actorId: null,
      action: 'sign-in',
      outcome: 'refused',
      target: 'bank.operator',
      correlationId: expect.any(String),
    });
  });

  it('never records an instruction payload', async () => {
    const viewer = await stack.signIn('bank.viewer');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: viewer.cookies });

    expect(res.body).not.toContain('mandiri.rd.settlement');
  });

  it('records a refused sign-in of an unknown username without the typed text', async () => {
    await stack.signIn('typed-a-password-here', 'x').catch(() => {});
    const viewer = await stack.signIn('bank.viewer');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: viewer.cookies });

    expect(res.body).not.toContain('typed-a-password-here');
    expect(res.json().items).toContainEqual(expect.objectContaining({ action: 'sign-in', outcome: 'refused', target: null }));
  });

  it('is not readable by a Bank Operator', async () => {
    const operator = await stack.signIn('bank.operator');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events', cookies: operator.cookies });

    expect(res.statusCode).toBe(403);
  });
});

describe('audit log on the BI stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(() => stack.stop());

  it('is readable by the BI Supervisor', async () => {
    const supervisor = await stack.signIn('bi.supervisor');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events', cookies: supervisor.cookies });

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toContainEqual(expect.objectContaining({ action: 'sign-in', outcome: 'allowed', target: 'bi.supervisor' }));
  });

  it('audits every read by the BI Supervisor', async () => {
    const supervisor = await stack.signIn('bi.supervisor');
    await stack.app.inject({ method: 'GET', url: '/v1/instructions', cookies: supervisor.cookies });

    const res = await stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: supervisor.cookies });

    expect(res.json().items).toContainEqual(
      expect.objectContaining({ actorId: supervisor.user.id, action: 'supervisor-read', outcome: 'allowed', target: 'GET /v1/instructions' }),
    );
  });
});
