import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import cookie from '@fastify/cookie';
import { hash, verify } from '@node-rs/argon2';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { Problem, problemResponse } from './problem.ts';
import { roleNames, type BusinessRole } from './roles.ts';

/** Who may call a route: anyone, any signed-in User, or Users holding one of the listed Business Roles. */
export type Access = 'public' | 'signed-in' | readonly BusinessRole[];

export interface SessionUser {
  id: string;
  username: string;
  displayName: string;
  roles: BusinessRole[];
  csrfToken: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
    /** A module the route belongs to; refused unless this Organization's configuration switches it on (spec §3.1). */
    module?: string;
  }
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const sessionHours = 8;
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Argon2id with the library's default parameters (m=19 MiB, t=2, p=1). */
export const hashPassword = (password: string) => hash(password);

// Verified against when the username is unknown, so a wrong username costs the same time as a wrong password.
const unknownUserHash = await hashPassword(randomBytes(16).toString('hex'));

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

function sameToken(given: unknown, expected: string) {
  return typeof given === 'string' && given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function loadSession(pool: pg.Pool, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const { rows } = await pool.query<SessionUser>(
    `SELECT u.id, u.username, u.display_name AS "displayName", s.csrf_token AS "csrfToken",
            coalesce(array_agg(r.role ORDER BY r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
       FROM user_session s
       JOIN app_user u ON u.id = s.user_id
       LEFT JOIN user_role r ON r.user_id = u.id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.revoked_at IS NULL
      GROUP BY u.id, s.csrf_token`,
    [tokenHash(token)],
  );
  return rows[0] ?? null;
}

const sessionSchema = {
  type: 'object',
  required: ['user', 'csrfToken'],
  properties: {
    user: {
      type: 'object',
      required: ['id', 'username', 'displayName', 'roles', 'roleNames'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        username: { type: 'string' },
        displayName: { type: 'string' },
        roles: { type: 'array', items: { type: 'string' } },
        roleNames: { type: 'array', items: { type: 'string' } },
      },
    },
    csrfToken: { type: 'string', description: 'Send as the x-csrf-token header on every write' },
  },
} as const;

const toSessionBody = ({ csrfToken, ...user }: SessionUser) => ({ user: { ...user, roleNames: user.roles.map((r) => roleNames[r]) }, csrfToken });

/**
 * Local accounts, server-side sessions and backend RBAC (spec §3.4, §6.5). Every /v1 route must declare its access;
 * a route without one fails at startup, so nothing is reachable by default.
 */
export async function registerAuth(app: FastifyInstance, pool: pg.Pool, modules: readonly string[]) {
  await app.register(cookie);
  app.decorateRequest('user', null);

  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/v1/') && route.config?.access === undefined) {
      throw new Error(`Route ${route.method} ${route.url} declares no access`);
    }
  });

  app.addHook('onRequest', async (request) => {
    const { access, module } = request.routeOptions.config;
    if (access === undefined || access === 'public') return; // undefined: no route matched, the 404 handler answers
    const user = await loadSession(pool, request.cookies.sid);
    if (!user) throw new Problem(401, 'unauthenticated', 'Sign-in required');
    request.user = user;
    if (module && !modules.includes(module)) throw new Problem(403, 'module-disabled', 'Module not enabled for this Organization');
    if (!safeMethods.has(request.method) && !sameToken(request.headers['x-csrf-token'], user.csrfToken)) {
      await audit(pool, request, 'csrf-check', 'refused', request.routeOptions.url ?? null);
      throw new Problem(403, 'csrf', 'Missing or invalid CSRF token');
    }
    if (Array.isArray(access) && !access.some((role) => user.roles.includes(role))) {
      await audit(pool, request, 'access', 'refused', `${request.method} ${request.routeOptions.url}`);
      throw new Problem(403, 'forbidden', 'Not allowed for your Business Roles');
    }
    // BI Supervisor access is audited (spec §6.5).
    if (Array.isArray(access) && request.method === 'GET' && user.roles.includes('bi.supervisor')) {
      await audit(pool, request, 'supervisor-read', 'allowed', `GET ${request.routeOptions.url}`);
    }
  });

  app.post<{ Body: { username: string; password: string } }>(
    '/v1/session',
    {
      config: { access: 'public' },
      schema: {
        summary: 'Sign in with a local account of this Organization',
        body: {
          type: 'object',
          required: ['username', 'password'],
          additionalProperties: false,
          properties: { username: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 1024 } },
        },
        response: { 200: sessionSchema, 401: problemResponse },
      },
    },
    async (request, reply) => {
      const { username, password } = request.body;
      const { rows } = await pool.query<{ id: string; password_hash: string }>(
        'SELECT id, password_hash FROM app_user WHERE username = $1 AND revoked_at IS NULL',
        [username],
      );
      const found = rows[0];
      const valid = await verify(found?.password_hash ?? unknownUserHash, password);
      if (!found || !valid) {
        // An unknown username is not recorded: it may be a password typed into the wrong field.
        await audit(pool, request, 'sign-in', 'refused', found ? username : null, null);
        throw new Problem(401, 'sign-in-failed', 'Wrong username or password');
      }

      const token = randomBytes(32).toString('base64url');
      await pool.query(
        `INSERT INTO user_session (token_hash, user_id, csrf_token, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
        [tokenHash(token), found.id, randomBytes(32).toString('base64url'), sessionHours],
      );
      const user = await loadSession(pool, token);
      if (!user) throw new Error('session not found after sign-in');
      await audit(pool, request, 'sign-in', 'allowed', username, user.id);
      reply.setCookie('sid', token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/', maxAge: sessionHours * 3600 });
      return toSessionBody(user);
    },
  );

  app.get(
    '/v1/session',
    { config: { access: 'signed-in' }, schema: { summary: 'The signed-in User', response: { 200: sessionSchema, 401: problemResponse } } },
    async (request) => toSessionBody(request.user!),
  );

  app.delete(
    '/v1/session',
    { config: { access: 'signed-in' }, schema: { summary: 'Sign out', response: { 204: { type: 'null', description: 'Signed out' }, 401: problemResponse, 403: problemResponse } } },
    async (request, reply) => {
      await pool.query('DELETE FROM user_session WHERE token_hash = $1', [tokenHash(request.cookies.sid!)]);
      await audit(pool, request, 'sign-out', 'allowed', request.user!.username);
      reply.clearCookie('sid', { path: '/' });
      return reply.code(204).send();
    },
  );
}
