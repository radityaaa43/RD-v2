import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { hashPassword } from './auth.ts';
import type { Role } from './config.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { breaksSegregation, businessRoles, roleNames, userAdmins, type BusinessRole } from './roles.ts';

/** Ensures one User per Business Role of this Organization, named after the role (spec AC-01.1). Idempotent. */
export async function seedUsers(pool: pg.Pool, role: Role, password: string) {
  for (const businessRole of businessRoles[role]) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO app_user (username, display_name, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (username) DO NOTHING RETURNING id`,
      [businessRole, roleNames[businessRole], await hashPassword(password)],
    );
    if (rows[0]) await pool.query('INSERT INTO user_role (user_id, role) VALUES ($1, $2)', [rows[0].id, businessRole]);
  }
}

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  roles: BusinessRole[];
  revoked: boolean;
  created_at: Date;
  created_at_key: string;
}

const selectUsers = `
  SELECT u.id, u.username, u.display_name AS "displayName", u.revoked_at IS NOT NULL AS revoked,
         u.created_at, u.created_at::text AS created_at_key,
         coalesce(array_agg(r.role ORDER BY r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
    FROM app_user u LEFT JOIN user_role r ON r.user_id = u.id`;

const toUser = (r: UserRow) => ({
  id: r.id,
  username: r.username,
  displayName: r.displayName,
  roles: r.roles,
  revoked: r.revoked,
  createdAt: r.created_at.toISOString(),
});

/** Users and their Business Roles, managed by the User Administrator (spec §6.5, AC-01.2). */
export async function userRoutes(app: FastifyInstance, { pool, role }: { pool: pg.Pool; role: Role }) {
  const rolesSchema = { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: businessRoles[role] } };
  const userSchema = {
    type: 'object',
    required: ['id', 'username', 'displayName', 'roles', 'revoked', 'createdAt'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      username: { type: 'string' },
      displayName: { type: 'string' },
      roles: { type: 'array', items: { type: 'string' } },
      revoked: { type: 'boolean' },
      createdAt: { type: 'string', format: 'date-time' },
    },
  };
  const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

  const findUser = async (db: pg.Pool | pg.PoolClient, id: string) => {
    const { rows } = await db.query<UserRow>(`${selectUsers} WHERE u.id = $1 GROUP BY u.id`, [id]);
    if (!rows[0]) throw new Problem(404, 'user-not-found', 'User not found');
    return rows[0];
  };

  const checkSegregation = async (request: Parameters<typeof audit>[1], roles: BusinessRole[], target: string) => {
    if (!breaksSegregation(roles)) return;
    await audit(pool, request, 'assign-roles', 'refused', target);
    throw new Problem(409, 'segregation-of-duties', 'These Business Roles break segregation of duties');
  };

  const refuseSelf = async (request: Parameters<typeof audit>[1], id: string, action: string) => {
    if (id !== request.user!.id) return;
    await audit(pool, request, action, 'refused', request.user!.username);
    throw new Problem(403, 'self-administration', 'A User Administrator cannot administer itself');
  };

  /**
   * User Administrators come only from seeding: one cannot create, re-role or revoke another, so it cannot have a
   * second administrator grant it transaction authority (spec §6.5).
   */
  const protectAdministrators = async (request: Parameters<typeof audit>[1], roles: readonly BusinessRole[], action: string, target: string) => {
    if (!roles.some((r) => (userAdmins as readonly string[]).includes(r))) return;
    await audit(pool, request, action, 'refused', target);
    throw new Problem(403, 'administrator-protected', 'User Administrators are not administered through the API');
  };

  /** Runs `work` in a transaction; role changes and revocation also end every session of the User. */
  const inTransaction = async <T>(work: (client: pg.PoolClient) => Promise<T>) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/users',
    {
      config: { access: userAdmins },
      schema: { summary: 'List Users', querystring: pageQuerySchema, response: { 200: pageSchema(userSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<UserRow>(
          `${selectUsers}
            WHERE $1::timestamptz IS NULL OR (u.created_at, u.id) > ($1::timestamptz, $2::uuid)
            GROUP BY u.id ORDER BY u.created_at, u.id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toUser, (r) => [r.created_at_key, r.id]);
    },
  );

  app.post<{ Body: { username: string; displayName: string; password: string; roles: BusinessRole[] } }>(
    '/v1/users',
    {
      config: { access: userAdmins },
      schema: {
        summary: 'Create a User with Business Roles',
        body: {
          type: 'object',
          required: ['username', 'displayName', 'password', 'roles'],
          additionalProperties: false,
          properties: {
            username: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{1,62}$' },
            displayName: { type: 'string', minLength: 1, maxLength: 200 },
            password: { type: 'string', minLength: 12, maxLength: 1024 },
            roles: rolesSchema,
          },
        },
        response: { 201: userSchema, ...errors },
      },
    },
    async (request, reply) => {
      const { username, displayName, password, roles } = request.body;
      await protectAdministrators(request, roles, 'create-user', username);
      await checkSegregation(request, roles, username);
      const passwordHash = await hashPassword(password);
      const user = await inTransaction(async (client) => {
        const { rows } = await client
          .query<{ id: string }>('INSERT INTO app_user (username, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id', [
            username,
            displayName,
            passwordHash,
          ])
          .catch((err: { code?: string }) => {
            if (err.code === '23505') throw new Problem(409, 'username-taken', 'Username already taken');
            throw err;
          });
        const id = rows[0]!.id;
        await client.query('INSERT INTO user_role (user_id, role) SELECT $1, unnest($2::text[])', [id, roles]);
        await audit(client, request, 'create-user', 'allowed', `${username}: ${roles.join(', ')}`);
        return findUser(client, id);
      });
      return reply.code(201).send(toUser(user));
    },
  );

  app.put<{ Params: { id: string }; Body: { roles: BusinessRole[] } }>(
    '/v1/users/:id/roles',
    {
      config: { access: userAdmins },
      schema: {
        summary: "Replace a User's Business Roles; ends the User's sessions",
        params: idParams,
        body: { type: 'object', required: ['roles'], additionalProperties: false, properties: { roles: rolesSchema } },
        response: { 200: userSchema, ...errors },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { roles } = request.body;
      await refuseSelf(request, id, 'assign-roles');
      const target = await findUser(pool, id);
      await protectAdministrators(request, [...target.roles, ...roles], 'assign-roles', target.username);
      await checkSegregation(request, roles, target.username);
      return toUser(
        await inTransaction(async (client) => {
          await client.query('DELETE FROM user_role WHERE user_id = $1', [id]);
          await client.query('INSERT INTO user_role (user_id, role) SELECT $1, unnest($2::text[])', [id, roles]);
          await client.query('DELETE FROM user_session WHERE user_id = $1', [id]);
          await audit(client, request, 'assign-roles', 'allowed', `${target.username}: ${roles.join(', ')}`);
          return findUser(client, id);
        }),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/users/:id/revoke',
    {
      config: { access: userAdmins },
      schema: { summary: 'Revoke a User; ends its sessions', params: idParams, response: { 200: userSchema, ...errors } },
    },
    async (request) => {
      const { id } = request.params;
      await refuseSelf(request, id, 'revoke-user');
      const target = await findUser(pool, id);
      await protectAdministrators(request, target.roles, 'revoke-user', target.username);
      return toUser(
        await inTransaction(async (client) => {
          await client.query('UPDATE app_user SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1', [id]);
          await client.query('DELETE FROM user_session WHERE user_id = $1', [id]);
          await audit(client, request, 'revoke-user', 'allowed', target.username);
          return findUser(client, id);
        }),
      );
    },
  );
}
