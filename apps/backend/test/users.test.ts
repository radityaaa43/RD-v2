import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, type Session } from './stack.ts';

const password = 'a-long-enough-password';

describe('User administration on a bank stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let admin: Session;
  beforeAll(async () => {
    stack = await startStack('bank');
    admin = await stack.signIn('bank.user-admin');
  });
  afterAll(() => stack.stop());

  const createUser = (username: string, roles: string[], session = admin) =>
    stack.app.inject({
      method: 'POST',
      url: '/v1/users',
      ...session,
      payload: { username, displayName: username, password, roles },
    });

  it('lets the User Administrator create a User who can then sign in with the assigned roles', async () => {
    const res = await createUser('dewi', ['bank.operator']);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      id: expect.any(String),
      username: 'dewi',
      displayName: 'dewi',
      roles: ['bank.operator'],
      revoked: false,
      createdAt: expect.any(String),
    });
    expect((await stack.signIn('dewi', password)).user.roles).toEqual(['bank.operator']);
  });

  it('lists Users in cursor pages', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/users?limit=2', cookies: admin.cookies });

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(2);
    expect(res.json().nextCursor).toEqual(expect.any(String));
  });

  it('refuses user administration to a Bank Operator', async () => {
    const operator = await stack.signIn('bank.operator');

    const res = await createUser('intruder', ['bank.approver'], operator);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:forbidden' });
  });

  it('refuses a Business Role of another Organization role', async () => {
    const res = await createUser('budi', ['bi.operator']);

    expect(res.statusCode).toBe(400);
  });

  it.each([
    ['maker and checker', ['bank.operator', 'bank.approver']],
    ['audit and maker', ['bank.viewer', 'bank.operator']],
    ['audit and checker', ['bank.viewer', 'bank.approver']],
  ])('refuses roles that combine %s', async (_, roles) => {
    const res = await createUser(`sod-${roles.join('-')}`, roles);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:segregation-of-duties' });
  });

  it('refuses a User Administrator changing its own roles', async () => {
    const res = await stack.app.inject({
      method: 'PUT',
      url: `/v1/users/${admin.user.id}/roles`,
      ...admin,
      payload: { roles: ['bank.approver'] },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:self-administration' });
  });

  it('refuses a duplicate username', async () => {
    const res = await createUser('bank.approver', ['bank.approver']);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:username-taken' });
  });

  it('invalidates every session of a User whose roles change', async () => {
    const created = (await createUser('sari', ['bank.operator'])).json();
    const first = await stack.signIn('sari', password);
    const second = await stack.signIn('sari', password);

    const res = await stack.app.inject({
      method: 'PUT',
      url: `/v1/users/${created.id}/roles`,
      ...admin,
      payload: { roles: ['bank.viewer'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().roles).toEqual(['bank.viewer']);

    for (const session of [first, second]) {
      const after = await stack.app.inject({ method: 'GET', url: '/v1/session', cookies: session.cookies });
      expect(after.statusCode).toBe(401);
    }
    expect((await stack.signIn('sari', password)).user.roles).toEqual(['bank.viewer']);
  });

  it('revokes a User: its sessions stop working and it cannot sign in again', async () => {
    const created = (await createUser('rudi', ['bank.approver'])).json();
    const session = await stack.signIn('rudi', password);

    const res = await stack.app.inject({ method: 'POST', url: `/v1/users/${created.id}/revoke`, ...admin });
    expect(res.statusCode).toBe(200);
    expect(res.json().revoked).toBe(true);

    expect((await stack.app.inject({ method: 'GET', url: '/v1/session', cookies: session.cookies })).statusCode).toBe(401);
    await expect(stack.signIn('rudi', password)).rejects.toThrow('401');
  });

  it('refuses creating a second User Administrator, who could grant the first one transaction authority', async () => {
    const res = await createUser('admin2', ['bank.user-admin']);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:administrator-protected' });
  });

  it('refuses a User Administrator changing or revoking another User Administrator', async () => {
    // A second administrator can only come from seeding; it must not be able to reach the first.
    const { rows } = await stack.pool.query<{ id: string }>(
      `INSERT INTO app_user (username, display_name, password_hash)
       SELECT 'admin3', 'Admin 3', password_hash FROM app_user WHERE username = 'bank.user-admin' RETURNING id`,
    );
    await stack.pool.query(`INSERT INTO user_role VALUES ($1, 'bank.user-admin')`, [rows[0]!.id]);
    const other = await stack.signIn('admin3');

    const roles = await stack.app.inject({
      method: 'PUT',
      url: `/v1/users/${admin.user.id}/roles`,
      ...other,
      payload: { roles: ['bank.operator'] },
    });
    const revoke = await stack.app.inject({ method: 'POST', url: `/v1/users/${admin.user.id}/revoke`, ...other });

    expect(roles.statusCode).toBe(403);
    expect(roles.json()).toMatchObject({ type: 'urn:rd-v2:problem:administrator-protected' });
    expect(revoke.statusCode).toBe(403);
  });

  it('refuses a User Administrator revoking itself', async () => {
    const res = await stack.app.inject({ method: 'POST', url: `/v1/users/${admin.user.id}/revoke`, ...admin });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:self-administration' });
  });
});

describe('User administration on the BI stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(() => stack.stop());

  it('lets the BI User Administrator create BI Users', async () => {
    const admin = await stack.signIn('bi.user-admin');

    const res = await stack.app.inject({
      method: 'POST',
      url: '/v1/users',
      ...admin,
      payload: { username: 'ayu', displayName: 'Ayu', password, roles: ['bi.approver'] },
    });

    expect(res.statusCode).toBe(201);
  });
});
