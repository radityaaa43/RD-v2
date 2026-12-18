import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import { problemResponse, type Problem } from './problem.ts';
import { auditors } from './roles.ts';

/**
 * Records an authentication, role change, approval or refusal in the Organization's audit log (#73).
 * Holds who, what and the outcome; never amounts or instruction payloads.
 */
export async function audit(
  db: pg.Pool | pg.PoolClient,
  /** The request acted on, or for work no request started, its correlation id alone. */
  request: Pick<FastifyRequest, 'id' | 'user'>,
  action: string,
  outcome: 'allowed' | 'refused',
  target: string | null = null,
  actorId: string | null = request.user?.id ?? null,
) {
  await db.query('INSERT INTO audit_event (actor_id, action, outcome, target, correlation_id) VALUES ($1, $2, $3, $4, $5)', [
    actorId,
    action,
    outcome,
    target,
    request.id,
  ]);
}

/** Records a step the backend took on its own, from approved terms or policy: the system acts, no user. */
export const auditSystem = (db: pg.Pool | pg.PoolClient, action: string, outcome: 'allowed' | 'refused', target: string) =>
  audit(db, { id: randomUUID(), user: null }, action, outcome, target, null);

/** Records a refused action in the audit log, then refuses it. */
export async function refuse(db: pg.Pool | pg.PoolClient, request: FastifyRequest, action: string, target: string | null, problem: Problem): Promise<never> {
  await audit(db, request, action, 'refused', target);
  throw problem;
}

interface AuditRow {
  id: string;
  at: Date;
  at_key: string;
  actor_id: string | null;
  action: string;
  outcome: 'allowed' | 'refused';
  target: string | null;
  correlation_id: string;
}

const auditEventSchema = {
  type: 'object',
  required: ['id', 'at', 'actorId', 'action', 'outcome', 'target', 'correlationId'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    at: { type: 'string', format: 'date-time' },
    actorId: { type: ['string', 'null'] },
    action: { type: 'string' },
    outcome: { type: 'string', enum: ['allowed', 'refused'] },
    target: { type: ['string', 'null'] },
    correlationId: { type: 'string' },
  },
} as const;

/** The audit log, read-only, for the Bank Viewer/Auditor and the BI Supervisor (spec §6.5). */
export async function auditRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/audit-events',
    {
      config: { access: auditors },
      schema: {
        summary: 'Read the audit log, oldest first',
        querystring: pageQuerySchema,
        response: { 200: pageSchema(auditEventSchema), 400: problemResponse, 401: problemResponse, 403: problemResponse },
      },
    },
    async (request) => {
      return keysetPage<AuditRow>(
        pool,
        request.query,
        `SELECT *, at::text AS at_key FROM audit_event
            WHERE $1::timestamptz IS NULL OR (at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY at, id LIMIT $3`,
        (r) => ({
          id: r.id,
          at: r.at.toISOString(),
          actorId: r.actor_id,
          action: r.action,
          outcome: r.outcome,
          target: r.target,
          correlationId: r.correlation_id,
        }),
        (r) => [r.at_key, r.id],
      );
    },
  );
}
