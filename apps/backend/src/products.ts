import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { modulesFor, type Role } from './config.ts';
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from './pagination.ts';
import { Problem, problemResponse } from './problem.ts';

const productSchema = {
  type: 'object',
  required: ['id', 'name', 'createdAt'],
  properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' } },
} as const;

interface ProductRow {
  id: string;
  name: string;
  created_at: Date;
  // created_at as PostgreSQL text: keeps the microseconds a JS Date drops, so the cursor is exact.
  created_at_key: string;
}

/** Product and Series management, a BI-only module (spec §3.1). */
export async function productRoutes(app: FastifyInstance, { pool, role }: { pool: pg.Pool; role: Role }) {
  app.addHook('onRequest', async () => {
    if (!modulesFor(role).includes('product-series')) throw new Problem(403, 'module-disabled', 'Module not enabled for this Organization');
  });

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/products',
    {
      schema: {
        summary: 'List Products (BI only)',
        querystring: pageQuerySchema,
        response: { 200: pageSchema(productSchema), 400: problemResponse, 403: problemResponse },
      },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool.query<ProductRow>(
        `SELECT id, name, created_at, created_at::text AS created_at_key FROM product
          WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
          ORDER BY created_at, id LIMIT $3`,
        [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
      ).catch((err: { code?: string }) => {
        // SQLSTATE class 22 (data exception): the cursor's values do not parse as a timestamp and uuid.
        if (after && err.code?.startsWith('22')) throw new Problem(400, 'invalid-cursor', 'Invalid cursor');
        throw err;
      });
      return toPage(
        rows,
        limit,
        (r) => ({ id: r.id, name: r.name, createdAt: r.created_at.toISOString() }),
        (r) => [r.created_at_key, r.id],
      );
    },
  );
}
