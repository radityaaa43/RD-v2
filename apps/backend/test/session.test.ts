import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedPassword, startStack } from './stack.ts';

describe('sign-in with a local account', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bank');
  });
  afterAll(() => stack.stop());

  it('signs a seeded User in with a secure, HTTP-only, same-site session cookie', async () => {
    const res = await stack.app.inject({
      method: 'POST',
      url: '/v1/session',
      payload: { username: 'bank.operator', password: seedPassword },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      user: {
        id: expect.any(String),
        username: 'bank.operator',
        displayName: 'Bank Operator',
        roles: ['bank.operator'],
        roleNames: ['Bank Operator'],
      },
      csrfToken: expect.any(String),
    });
    const sid = res.cookies.find((c) => c.name === 'sid');
    expect(sid).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
  });

  it('seeds one User for every bank Business Role', async () => {
    for (const role of ['bank.operator', 'bank.approver', 'bank.viewer', 'bank.user-admin']) {
      const session = await stack.signIn(role);
      expect(session.user.roles).toEqual([role]);
    }
  });

  it('stores passwords only as Argon2id hashes', async () => {
    // Storage format cannot be observed through the API.
    const { rows } = await stack.pool.query<{ password_hash: string }>('SELECT password_hash FROM app_user');

    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.password_hash).toMatch(/^\$argon2id\$/);
  });

  it.each([
    ['a wrong password', { username: 'bank.operator', password: 'not-the-password' }],
    ['an unknown User', { username: 'nobody', password: seedPassword }],
  ])('refuses %s with the same Problem Details 401', async (_, payload) => {
    const res = await stack.app.inject({ method: 'POST', url: '/v1/session', payload });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:sign-in-failed', title: 'Wrong username or password' });
    expect(res.cookies).toEqual([]);
  });

  it('returns the current session to a signed-in User and 401 without one', async () => {
    const session = await stack.signIn('bank.viewer');

    const current = await stack.app.inject({ method: 'GET', url: '/v1/session', cookies: session.cookies });
    expect(current.json()).toEqual({ user: session.user, csrfToken: session.headers['x-csrf-token'] });

    const anonymous = await stack.app.inject({ method: 'GET', url: '/v1/session' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ type: 'urn:rd-v2:problem:unauthenticated' });
  });

  it('refuses a write without the CSRF token of the session', async () => {
    const session = await stack.signIn('bank.viewer');

    const res = await stack.app.inject({ method: 'DELETE', url: '/v1/session', cookies: session.cookies });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:csrf' });
  });

  it('signs out: the session cookie stops working', async () => {
    const session = await stack.signIn('bank.viewer');

    const out = await stack.app.inject({ method: 'DELETE', url: '/v1/session', ...session });
    expect(out.statusCode).toBe(204);

    const after = await stack.app.inject({ method: 'GET', url: '/v1/session', cookies: session.cookies });
    expect(after.statusCode).toBe(401);
  });
});
