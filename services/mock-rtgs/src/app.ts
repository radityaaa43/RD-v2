import { randomUUID, timingSafeEqual } from 'node:crypto';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import type pg from 'pg';

export interface AppOptions {
  pool: pg.Pool;
  /** Bearer token BI's backend sends; nobody else holds it (spec §3.5: banks reach Mock RTGS only through BI). */
  apiToken: string;
  logLevel: string;
}

class Problem extends Error {
  readonly status: number;
  readonly slug: string;
  readonly title: string;

  constructor(status: number, slug: string, title: string) {
    super(title);
    this.status = status;
    this.slug = slug;
    this.title = title;
  }
}

const problem = { content: { 'application/problem+json': { schema: { $ref: 'Problem#' } } } } as const;

const accountSchema = {
  type: 'object',
  required: ['id', 'name', 'kind', 'balance'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    kind: { type: 'string', enum: ['giro', 'rd-technical', 'government', 'monetary-operations'] },
    balance: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
  },
} as const;

const technicalAccount = 'bi.rd.technical';

type MovementType = 'debit' | 'credit' | 'reversal';
interface MovementRequest {
  reference: string;
  type: MovementType;
  account: string;
  amount: string;
}
interface MovementRow {
  id: string;
  reference: string;
  type: MovementType;
  account_id: string;
  amount: string;
  confirmed_at: Date;
}

const movementSchema = {
  type: 'object',
  description: 'A confirmation: what Mock RTGS booked for one Conversion Reference and operation type',
  required: ['confirmationId', 'reference', 'type', 'account', 'amount', 'confirmedAt'],
  properties: {
    confirmationId: { type: 'string', format: 'uuid' },
    reference: { type: 'string' },
    type: { type: 'string', enum: ['debit', 'credit', 'reversal'] },
    account: { type: 'string' },
    amount: { type: 'string' },
    confirmedAt: { type: 'string', format: 'date-time' },
  },
} as const;

interface EntryRow {
  id: string;
  at: Date;
  at_key: string;
  reference: string;
  type: MovementType;
  account_id: string;
  amount: string;
  balance_after: string;
}

const entrySchema = {
  type: 'object',
  required: ['id', 'at', 'reference', 'type', 'account', 'amount', 'balanceAfter'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    at: { type: 'string', format: 'date-time' },
    reference: { type: 'string', description: 'Conversion Reference' },
    type: { type: 'string', enum: ['debit', 'credit', 'reversal'] },
    account: { type: 'string' },
    amount: { type: 'string', description: 'Signed raw ledger units: negative when the account is debited' },
    balanceAfter: { type: 'string' },
  },
} as const;

const toMovement = (r: MovementRow) => ({
  confirmationId: r.id,
  reference: r.reference,
  type: r.type,
  account: r.account_id,
  amount: r.amount,
  confirmedAt: r.confirmed_at.toISOString(),
});

/** Mock RTGS: the simulated central-bank money side, its own service with its own database and API contract (spec §3.5). */
export async function buildApp({ pool, apiToken, logLevel }: AppOptions) {
  const app = Fastify({
    logger: {
      level: logLevel,
      // Allow-list only (spec §7.7), as in the backend: never the raw URL, headers, body or error message.
      serializers: {
        req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions.url ?? 'unmatched' }),
        err: (err: FastifyError) => ({ type: err.code ?? err.name, message: '[redacted]', stack: '[redacted]' }),
      },
    },
    genReqId: () => randomUUID(),
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.addSchema({
    $id: 'Problem',
    type: 'object',
    required: ['type', 'title', 'status'],
    properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' } },
  });
  await app.register(swagger, {
    openapi: { openapi: '3.1.0', info: { title: 'Mock RTGS', version: '1' } },
    refResolver: { buildLocalReference: (json, _baseUri, _fragment, i) => (json.$id as string) || `def-${i}` },
  });

  app.setErrorHandler((err: FastifyError | Problem, request, reply) => {
    const body =
      err instanceof Problem
        ? { type: `urn:rd-v2:problem:${err.slug}`, title: err.title, status: err.status }
        : err.validation
          ? { type: 'urn:rd-v2:problem:invalid-request', title: 'Invalid request', status: 400, detail: err.message }
          : { type: 'about:blank', title: 'Internal Server Error', status: 500 };
    if (body.status === 500) request.log.error({ errorCategory: (err as FastifyError).code ?? err.name }, 'request failed');
    reply.code(body.status).type('application/problem+json').send(body);
  });

  const expected = Buffer.from(`Bearer ${apiToken}`);
  app.addHook('onRequest', async (request) => {
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Problem(401, 'unauthenticated', 'API token required');
  });

  // ponytail: one flag in this process, open again after a restart; a table if the mock ever runs as several replicas.
  let open = true;
  app.put<{ Body: { open: boolean } }>(
    '/v1/service-hours',
    {
      schema: {
        summary: 'Open or close the service, to simulate a movement asked for outside service hours',
        body: { type: 'object', required: ['open'], additionalProperties: false, properties: { open: { type: 'boolean' } } },
        response: { 200: { type: 'object', required: ['open'], properties: { open: { type: 'boolean' } } }, 400: problem, 401: problem },
      },
    },
    async (request) => ({ open: (open = request.body.open) }),
  );

  app.get('/v1/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  app.get(
    '/v1/accounts',
    { schema: { summary: 'Every account and its balance', response: { 200: { type: 'array', items: accountSchema }, 401: problem } } },
    async () => (await pool.query('SELECT id, name, kind, balance FROM account ORDER BY id')).rows,
  );

  app.post<{ Body: MovementRequest }>(
    '/v1/movements',
    {
      schema: {
        summary: 'Book a debit, credit or reversal against the RD technical account, keyed by Conversion Reference and type',
        description:
          'debit: the account pays the RD technical account (RD Issuance funding). credit: the RD technical account pays the account ' +
          '(RD Redemption). reversal: undoes the debit of the same reference (compensation). A repeated request with the same ' +
          'reference and type has one effect and answers the original confirmation; the same reference and type with another ' +
          'account or amount is refused. Outside service hours nothing new is booked; a movement already booked still answers.',
        body: {
          type: 'object',
          required: ['reference', 'type', 'account', 'amount'],
          additionalProperties: false,
          properties: {
            reference: { type: 'string', pattern: '^[0-9A-Za-z][0-9A-Za-z._:-]{0,127}$', description: 'Conversion Reference' },
            type: { type: 'string', enum: ['debit', 'credit', 'reversal'] },
            account: { type: 'string', minLength: 1, maxLength: 64 },
            amount: { type: 'string', pattern: '^[1-9][0-9]{0,30}00$', description: 'Raw ledger units, whole sen (multiple of 100)' },
          },
        },
        response: { 200: movementSchema, 201: movementSchema, 400: problem, 401: problem, 404: problem, 409: problem },
      },
    },
    async (request, reply) => {
      const { reference, type, account, amount } = request.body;
      if (account === technicalAccount) throw new Problem(400, 'technical-account', 'The RD technical account is the other side of every movement');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<MovementRow>(
          `INSERT INTO movement (reference, type, account_id, amount) VALUES ($1, $2, $3, $4)
           ON CONFLICT (reference, type) DO NOTHING RETURNING *`,
          [reference, type, account, amount],
        );
        const created = rows[0];
        if (!created) {
          // Same reference and type as an earlier movement: no second effect; the original confirmation answers.
          const original = await client.query<MovementRow>('SELECT * FROM movement WHERE reference = $1 AND type = $2', [reference, type]);
          const found = original.rows[0]!;
          if (found.account_id !== account || found.amount !== amount) {
            throw new Problem(409, 'reference-reused', 'Conversion Reference already used with another account or amount');
          }
          await client.query('COMMIT'); // wrote nothing
          return reply.code(200).send(toMovement(found));
        }
        if (!open) throw new Problem(409, 'outside-service-hours', 'Outside service hours');
        if (type === 'reversal') {
          const debit = await client.query<MovementRow>(`SELECT * FROM movement WHERE reference = $1 AND type = 'debit'`, [reference]);
          const d = debit.rows[0];
          if (!d || d.account_id !== account || d.amount !== amount) {
            throw new Problem(409, 'reversal-mismatch', 'A reversal needs a debit of the same reference, account and amount');
          }
        }
        // Every movement touches the RD technical account first, so concurrent movements lock rows in one order.
        // ponytail: serializes all movements on that row; fine for a mock.
        const [technicalChange, accountChange] = type === 'debit' ? [amount, `-${amount}`] : [`-${amount}`, amount];
        await post(client, created.id, technicalAccount, technicalChange);
        await post(client, created.id, account, accountChange);
        await client.query('COMMIT');
        return reply.code(201).send(toMovement(created));
      } catch (err) {
        await client.query('ROLLBACK');
        const code = (err as { code?: string }).code;
        if (code === '23503') throw new Problem(404, 'account-not-found', 'Account not found');
        if (code === '23514') throw new Problem(409, 'insufficient-funds', 'Insufficient funds');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  app.get<{ Params: { type: MovementType; reference: string } }>(
    '/v1/movements/:type/:reference',
    {
      schema: {
        summary: 'The confirmation booked for a Conversion Reference and type: to verify a confirmation, or query status before a retry',
        params: {
          type: 'object',
          required: ['type', 'reference'],
          properties: { type: { type: 'string', enum: ['debit', 'credit', 'reversal'] }, reference: { type: 'string', maxLength: 128 } },
        },
        response: { 200: movementSchema, 401: problem, 404: problem },
      },
    },
    async (request) => {
      const { rows } = await pool.query<MovementRow>('SELECT * FROM movement WHERE type = $1 AND reference = $2', [
        request.params.type,
        request.params.reference,
      ]);
      if (!rows[0]) throw new Problem(404, 'movement-not-found', 'No movement for this reference and type');
      return toMovement(rows[0]);
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/entries',
    {
      schema: {
        summary: 'Every balance change, oldest first, in pages linked by an opaque cursor',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 }, cursor: { type: 'string' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['items', 'nextCursor'],
            properties: { items: { type: 'array', items: entrySchema }, nextCursor: { type: ['string', 'null'] } },
          },
          400: problem,
          401: problem,
        },
      },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor) : null;
      const { rows } = await pool
        .query<EntryRow>(
          `SELECT e.id, e.at, e.at::text AS at_key, m.reference, m.type, e.account_id, e.amount, e.balance_after
             FROM entry e JOIN movement m ON m.id = e.movement_id
            WHERE $1::timestamptz IS NULL OR (e.at, e.id) > ($1::timestamptz, $2::uuid)
            ORDER BY e.at, e.id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch((err: { code?: string }) => {
          throw after && err.code?.startsWith('22') ? new Problem(400, 'invalid-cursor', 'Invalid cursor') : err;
        });
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items: items.map((r) => ({
          id: r.id,
          at: r.at.toISOString(),
          reference: r.reference,
          type: r.type,
          account: r.account_id,
          amount: r.amount,
          balanceAfter: r.balance_after,
        })),
        nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.at_key, last.id])).toString('base64url') : null,
      };
    },
  );

  return app;
}

function decodeCursor(cursor: string): string[] {
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(key) && key.length === 2 && key.every((k) => typeof k === 'string')) return key;
  } catch {
    // reported below
  }
  throw new Problem(400, 'invalid-cursor', 'Invalid cursor');
}

/** Changes one balance and records the entry. */
async function post(client: pg.PoolClient, movementId: string, account: string, amount: string) {
  await client.query(
    `WITH changed AS (UPDATE account SET balance = balance + $3::numeric WHERE id = $2 RETURNING balance)
     INSERT INTO entry (movement_id, account_id, amount, balance_after) SELECT $1, $2, $3::numeric, balance FROM changed`,
    [movementId, account, amount],
  );
}
