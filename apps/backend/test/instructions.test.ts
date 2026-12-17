import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth.ts';
import { startStack, type Session } from './stack.ts';

const transfer = { operation: 'rd.transfer', payload: { to: 'bank-b.rd.settlement', amount: '250000000' } };

describe('maker-checker on a bank stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  beforeAll(async () => {
    stack = await startStack('bank');
    operator = await stack.signIn('bank.operator');
    approver = await stack.signIn('bank.approver');
  });
  afterAll(() => stack.stop());

  const submit = (body: object, session = operator) =>
    stack.app.inject({ method: 'POST', url: '/v1/instructions', ...session, payload: body });
  const decide = (id: string, decision: 'approve' | 'reject', session = approver) =>
    stack.app.inject({ method: 'POST', url: `/v1/instructions/${id}/${decision}`, ...session });

  it('lists the Organization Wallets from configuration', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/wallets', cookies: operator.cookies });

    expect(res.json()).toEqual([
      { id: 'bank-a.rd.settlement', function: 'rd.settlement' },
      { id: 'bank-a.dfabi.holding', function: 'dfabi.holding' },
    ]);
  });

  it('records a maker submission as pending, with no Signing Identity yet', async () => {
    const res = await submit(transfer);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      id: expect.any(String),
      ...transfer,
      status: 'pending',
      makerId: operator.user.id,
      checkerId: null,
      from: null,
      method: null,
      createdAt: expect.any(String),
      decidedAt: null,
    });
  });

  it('lets a checker approve, and the backend resolves `from` through the operation and Wallet', async () => {
    const { id } = (await submit(transfer)).json();

    const res = await decide(id, 'approve');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'approved',
      checkerId: approver.user.id,
      from: 'bank-a.rd.settlement',
      method: 'transfer',
      decidedAt: expect.any(String),
    });
  });

  it('binds an approval to one instruction: a decided instruction cannot be decided again', async () => {
    const { id } = (await submit(transfer)).json();
    await decide(id, 'approve');

    const again = await decide(id, 'reject');

    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ type: 'urn:rd-v2:problem:instruction-decided' });
  });

  it('lets a checker reject', async () => {
    const { id } = (await submit(transfer)).json();

    const res = await decide(id, 'reject');

    expect(res.json()).toMatchObject({ status: 'rejected', from: null });
  });

  it.each([
    ['a Signing Identity next to the instruction', { ...transfer, from: 'bank-a.dfabi.holding' }],
    ['a Signing Identity inside the payload', { ...transfer, payload: { ...transfer.payload, signingIdentity: 'x' } }],
    ['an unknown operation', { operation: 'rd.mint', payload: transfer.payload }],
    ['a payload that is not the operation’s', { operation: 'rd.transfer', payload: { to: 'bank-b.rd.settlement' } }],
  ])('refuses %s', async (_, body) => {
    const res = await submit(body);

    expect(res.statusCode).toBe(400);
  });

  it('refuses submission to a checker and approval to a maker', async () => {
    const { id } = (await submit(transfer)).json();

    expect((await submit(transfer, approver)).statusCode).toBe(403);
    expect((await decide(id, 'approve', operator)).statusCode).toBe(403);
  });

  it('never lets a User approve its own submission, even holding both roles', async () => {
    // Segregation of duties forbids this role pair through the API; the rule must hold on its own.
    const { rows } = await stack.pool.query<{ id: string }>(
      `INSERT INTO app_user (username, display_name, password_hash) VALUES ('both', 'Both', $1) RETURNING id`,
      [await hashPassword('a-long-enough-password')],
    );
    await stack.pool.query(`INSERT INTO user_role VALUES ($1, 'bank.operator'), ($1, 'bank.approver')`, [rows[0]!.id]);
    const both = await stack.signIn('both', 'a-long-enough-password');
    const { id } = (await submit(transfer, both)).json();

    const res = await decide(id, 'approve', both);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:own-instruction' });
  });

  it('refuses approval of an instruction whose maker has been revoked', async () => {
    const admin = await stack.signIn('bank.user-admin');
    const created = await stack.app.inject({
      method: 'POST',
      url: '/v1/users',
      ...admin,
      payload: { username: 'leaver', displayName: 'Leaver', password: 'a-long-enough-password', roles: ['bank.operator'] },
    });
    const leaver = await stack.signIn('leaver', 'a-long-enough-password');
    const { id } = (await submit(transfer, leaver)).json();
    await stack.app.inject({ method: 'POST', url: `/v1/users/${created.json().id}/revoke`, ...admin });

    const res = await decide(id, 'approve');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:maker-revoked' });
  });

  it('lets the Viewer/Auditor read instructions in cursor pages, and nothing more', async () => {
    const viewer = await stack.signIn('bank.viewer');

    const list = await stack.app.inject({ method: 'GET', url: '/v1/instructions?limit=1', cookies: viewer.cookies });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().nextCursor).toEqual(expect.any(String));

    const one = await stack.app.inject({ method: 'GET', url: `/v1/instructions/${list.json().items[0].id}`, cookies: viewer.cookies });
    expect(one.statusCode).toBe(200);
    expect((await submit(transfer, viewer)).statusCode).toBe(403);
  });
});
