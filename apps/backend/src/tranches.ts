// The Tranche of a deployed Series (spec §2.1, §4.3, §6.2): a BI Operator proposes its cap, a different BI Approver
// approves it, and the approval fixes the cap on the Series' hook under its Tranche Reference (`bi.policy.admin`). Core
// holds the first Tranche only; a reopening is [Extended].
import { id as keccakText } from 'ethers';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { dfabiSigningIdentities } from './deployments.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import type { PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';

const ledgerUnitsPerRupiah = 10_000n; // ADR-0003

const trancheSchema = {
  type: 'object',
  required: ['id', 'assetInstanceId', 'trancheReference', 'cap', 'status', 'makerId', 'checkerId', 'createdAt', 'decidedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    assetInstanceId: { type: 'string', format: 'uuid' },
    trancheReference: { type: 'string' },
    cap: { type: 'string', description: 'Approved size, Nominal in rupiah; fixed once approved' },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

interface TrancheRow {
  id: string;
  asset_instance_id: string;
  tranche_reference: string;
  cap: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  maker_id: string;
  checker_id: string | null;
  created_at: Date;
  created_at_key: string;
  decided_at: Date | null;
}

const toTranche = (r: TrancheRow) => ({
  id: r.id,
  assetInstanceId: r.asset_instance_id,
  trancheReference: r.tranche_reference,
  cap: r.cap,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
});

const columns = '*, created_at::text AS created_at_key';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const module = 'product-series';

export async function trancheRoutes(app: FastifyInstance, { pool, paladin }: { pool: pg.Pool; paladin?: PaladinAdapter }) {
  const refuse = async (request: FastifyRequest, action: string, target: string, problem: Problem): Promise<never> => {
    await audit(pool, request, action, 'refused', target);
    throw problem;
  };

  const find = async (id: string) => {
    const { rows } = await pool.query<TrancheRow>(`SELECT ${columns} FROM tranche WHERE id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'tranche-not-found', 'Tranche not found');
    return rows[0];
  };

  /** The decision on a pending Tranche: never by its maker, and only once. */
  const decide = async (request: FastifyRequest<{ Params: { id: string } }>, action: string) => {
    const tranche = await find(request.params.id);
    const target = `tranche ${tranche.id}`;
    if (tranche.maker_id === request.user!.id) await refuse(request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
    if (tranche.status !== 'PENDING_APPROVAL') await refuse(request, action, target, new Problem(409, 'wrong-status', 'The Tranche is not PENDING_APPROVAL'));
    return { tranche, target };
  };

  const settle = async (id: string, status: 'APPROVED' | 'REJECTED', checker: string, approval: object | null) => {
    const { rows } = await pool.query<TrancheRow>(
      `UPDATE tranche SET status = $2, checker_id = $3, approval = $4, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL' RETURNING ${columns}`,
      [id, status, checker, approval],
    );
    if (!rows[0]) throw new Problem(409, 'wrong-status', 'The Tranche is no longer PENDING_APPROVAL');
    return rows[0];
  };

  app.post<{ Params: { id: string }; Body: { cap: string } }>(
    '/v1/series/:id/tranches',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: "Propose the first Tranche of a deployed Series with its cap (BI Operator); the Tranche Reference is the Series code's",
        params: idParams,
        body: {
          type: 'object',
          required: ['cap'],
          additionalProperties: false,
          properties: { cap: { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Nominal in rupiah, a multiple of the Denomination' } },
        },
        response: { 201: trancheSchema, ...errors, 422: problemResponse },
      },
    },
    async (request, reply) => {
      const target = `series ${request.params.id}`;
      const { rows } = await pool.query<{ id: string; series_code: string; denomination: string }>(
        `SELECT id, series_code, terms->>'denomination' AS denomination FROM asset_instance WHERE series_id = $1 AND status = 'ACTIVE'`,
        [request.params.id],
      );
      const instance = rows[0];
      if (!instance) await refuse(request, 'create-tranche', target, new Problem(409, 'series-not-active', 'Only a Series whose Asset Instance is active takes a Tranche'));
      if (BigInt(request.body.cap) % BigInt(instance!.denomination) !== 0n) {
        await refuse(request, 'create-tranche', target, new Problem(422, 'not-denomination-multiple', 'The cap must be a multiple of the Denomination'));
      }
      const { rows: created } = await pool
        .query<TrancheRow>(
          `INSERT INTO tranche (asset_instance_id, tranche_reference, cap, maker_id)
           SELECT $1, $2 || '-T' || (count(*) + 1), $3, $4 FROM tranche WHERE asset_instance_id = $1
           RETURNING ${columns}`,
          [instance!.id, instance!.series_code, request.body.cap, request.user!.id],
        )
        .catch(async (err: { code?: string }) => {
          if (err.code !== '23505') throw err;
          return refuse(request, 'create-tranche', target, new Problem(409, 'tranche-exists', 'The Series has its Tranche; a reopening is not supported'));
        });
      await audit(pool, request, 'create-tranche', 'allowed', `tranche ${created[0]!.id}`);
      return reply.code(201).send(toTranche(created[0]!));
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit: number; cursor?: string } }>(
    '/v1/series/:id/tranches',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'], module },
      schema: { summary: "A Series' Tranches", params: idParams, querystring: pageQuerySchema, response: { 200: pageSchema(trancheSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<TrancheRow>(
          `SELECT t.*, t.created_at::text AS created_at_key FROM tranche t JOIN asset_instance a ON a.id = t.asset_instance_id
            WHERE a.series_id = $1 AND ($2::timestamptz IS NULL OR (t.created_at, t.id) > ($2::timestamptz, $3::uuid))
            ORDER BY t.created_at, t.id LIMIT $4`,
          [request.params.id, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toTranche, (r) => [r.created_at_key, r.id]);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/approve',
    {
      config: { access: ['bi.approver'], module },
      schema: {
        summary: "Approve a Tranche (BI Approver, never its maker): fixes its cap on the Series' hook under its Tranche Reference",
        params: idParams,
        response: { 200: trancheSchema, ...errors, 502: problemResponse },
      },
    },
    async (request) => {
      const { tranche, target } = await decide(request, 'approve-tranche');
      if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const { rows } = await pool.query<{ hook_address: string; group_address: string; group_id: string }>(
        `SELECT a.hook_address, a.group_address, s.verification->>'groupId' AS group_id
           FROM asset_instance a JOIN deployment_step s ON s.asset_instance_id = a.id AND s.step = 'create-hook-group' WHERE a.id = $1`,
        [tranche.asset_instance_id],
      );
      const instance = rows[0]!;
      const cap = (BigInt(tranche.cap) * ledgerUnitsPerRupiah).toString();
      let receipt;
      try {
        // The first Tranche's cap is also the cumulative Series cap. The key makes a repeated approval the same transaction.
        receipt = await paladin.sendToHook(
          `tranche/${tranche.id}/approve-tranche`,
          { id: instance.group_id, address: instance.group_address },
          instance.hook_address,
          dfabiSigningIdentities.policyAdmin,
          'approveTranche',
          [keccakText(tranche.tranche_reference), cap, cap],
        );
      } catch {
        throw new Problem(502, 'tranche-not-approved', "The Series' hook did not approve the Tranche; nothing changed");
      }
      const { transactionId, transactionHash, blockNumber } = receipt;
      const approved = await settle(tranche.id, 'APPROVED', request.user!.id, { transactionId, transactionHash, blockNumber });
      await audit(pool, request, 'approve-tranche', 'allowed', target);
      return toTranche(approved);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/reject',
    {
      config: { access: ['bi.approver'], module },
      schema: { summary: 'Reject a Tranche (BI Approver, never its maker)', params: idParams, response: { 200: trancheSchema, ...errors } },
    },
    async (request) => {
      const { tranche, target } = await decide(request, 'reject-tranche');
      const rejected = await settle(tranche.id, 'REJECTED', request.user!.id, null);
      await audit(pool, request, 'reject-tranche', 'allowed', target);
      return toTranche(rejected);
    },
  );
}
