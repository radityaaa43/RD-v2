import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import type { OrganizationConfig } from './config.ts';
import { assertOperable } from './integrity.ts';
import { operations, resolveSigner, type Operation, type OperationName } from './operations.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { auditors, type BusinessRole } from './roles.ts';

const all = Object.values(operations) as Operation[];
const makers = [...new Set(all.flatMap((o) => o.makers))];
const checkers = [...new Set(all.flatMap((o) => o.checkers))];

interface InstructionRow {
  id: string;
  operation: OperationName;
  payload: object;
  status: 'pending' | 'approved' | 'rejected';
  maker_id: string;
  checker_id: string | null;
  signing_identity: string | null;
  method: string | null;
  created_at: Date;
  created_at_key: string;
  decided_at: Date | null;
}

const columns = '*, created_at::text AS created_at_key';

const toInstruction = (r: InstructionRow) => ({
  id: r.id,
  operation: r.operation,
  payload: r.payload,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  from: r.signing_identity,
  method: r.method,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
});

const instructionSchema = {
  type: 'object',
  required: ['id', 'operation', 'payload', 'status', 'makerId', 'checkerId', 'from', 'method', 'createdAt', 'decidedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    operation: { type: 'string', enum: Object.keys(operations) },
    payload: { type: 'object', additionalProperties: true },
    status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    from: { type: ['string', 'null'], description: 'Signing Identity resolved by the backend on approval' },
    method: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

/** Generic maker-checker for every business instruction (spec §6.5). */
export async function instructionRoutes(app: FastifyInstance, { pool, organization }: { pool: pg.Pool; organization: OrganizationConfig }) {
  const refuse = async (request: FastifyRequest, action: string, target: string, problem: Problem): Promise<never> => {
    await audit(pool, request, action, 'refused', target);
    throw problem;
  };
  const holdsOne = (request: FastifyRequest, roles: readonly BusinessRole[]) => roles.some((r) => request.user!.roles.includes(r));

  const find = async (id: string) => {
    const { rows } = await pool.query<InstructionRow>(`SELECT ${columns} FROM instruction WHERE id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'instruction-not-found', 'Instruction not found');
    return rows[0];
  };

  const makerRevoked = async (makerId: string) =>
    (await pool.query('SELECT 1 FROM app_user WHERE id = $1 AND revoked_at IS NOT NULL', [makerId])).rowCount === 1;

  app.post<{ Body: { operation: OperationName; payload: object } }>(
    '/v1/instructions',
    {
      config: { access: makers },
      schema: {
        summary: 'Submit a business instruction for approval (maker)',
        body: {
          oneOf: Object.entries(operations).map(([name, op]) => ({
            type: 'object',
            required: ['operation', 'payload'],
            additionalProperties: false,
            properties: { operation: { const: name }, payload: op.payload },
          })),
        },
        response: { 201: instructionSchema, ...errors },
      },
    },
    async (request, reply) => {
      const { operation, payload } = request.body;
      if (!holdsOne(request, operations[operation].makers)) {
        await refuse(request, 'submit-instruction', operation, new Problem(403, 'forbidden', 'Not allowed for your Business Roles'));
      }
      const op: Operation = operations[operation];
      if (op.seriesCode) await assertOperable(pool, op.seriesCode).catch((problem: Problem) => refuse(request, 'submit-instruction', operation, problem));
      await op.check?.(pool, payload).catch((err: unknown) => (err instanceof Problem ? refuse(request, 'submit-instruction', operation, err) : Promise.reject(err)));
      const { rows } = await pool.query<InstructionRow>(
        `INSERT INTO instruction (operation, payload, maker_id) VALUES ($1, $2, $3) RETURNING ${columns}`,
        [operation, payload, request.user!.id],
      );
      const created = rows[0]!;
      await audit(pool, request, 'submit-instruction', 'allowed', `${operation} ${created.id}`);
      return reply.code(201).send(toInstruction(created));
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/instructions',
    {
      config: { access: [...makers, ...checkers, ...auditors] },
      schema: { summary: 'List business instructions', querystring: pageQuerySchema, response: { 200: pageSchema(instructionSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<InstructionRow>(
          `SELECT ${columns} FROM instruction
            WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY created_at, id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toInstruction, (r) => [r.created_at_key, r.id]);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/instructions/:id',
    {
      config: { access: [...makers, ...checkers, ...auditors] },
      schema: { summary: 'One business instruction', params: idParams, response: { 200: instructionSchema, ...errors } },
    },
    async (request) => toInstruction(await find(request.params.id)),
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/instructions/:id/${decision}`,
      {
        config: { access: checkers },
        schema: {
          summary: `${decision === 'approve' ? 'Approve' : 'Reject'} a pending instruction (checker, never its maker)`,
          params: idParams,
          response: { 200: instructionSchema, ...errors },
        },
      },
      async (request) => {
        const action = `${decision}-instruction`;
        const instruction = await find(request.params.id);
        const operation: Operation = operations[instruction.operation];
        const target = `${instruction.operation} ${instruction.id}`;
        if (!holdsOne(request, operation.checkers)) {
          await refuse(request, action, target, new Problem(403, 'forbidden', 'Not allowed for your Business Roles'));
        }
        if (instruction.maker_id === request.user!.id) {
          await refuse(request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
        }
        if (decision === 'approve' && (await makerRevoked(instruction.maker_id))) {
          await refuse(request, action, target, new Problem(409, 'maker-revoked', 'The maker of this instruction has been revoked'));
        }
        if (decision === 'approve' && operation.seriesCode) {
          await assertOperable(pool, operation.seriesCode).catch((problem: Problem) => refuse(request, action, target, problem));
        }
        const signer = decision === 'approve' ? resolveSigner(organization, operation) : null;
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const { rows } = await client.query<InstructionRow>(
            `UPDATE instruction
                SET status = $2, checker_id = $3, signing_identity = $4, method = $5, decided_at = now()
              WHERE id = $1 AND status = 'pending'
            RETURNING ${columns}`,
            [instruction.id, decision === 'approve' ? 'approved' : 'rejected', request.user!.id, signer?.from ?? null, signer?.method ?? null],
          );
          if (!rows[0]) throw new Problem(409, 'instruction-decided', 'Instruction already decided');
          if (decision === 'approve') await operation.approved?.(client, rows[0], organization);
          await audit(client, request, action, 'allowed', target);
          await client.query('COMMIT');
          return toInstruction(rows[0]);
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
    );
  }
}
