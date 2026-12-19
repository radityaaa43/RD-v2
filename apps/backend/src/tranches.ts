// The Tranche of a deployed Series (spec §2.1, §4.3, §6.2): a BI Operator proposes its cap, a different BI Approver
// approves it, and the approval fixes the cap on the Series' hook under its Tranche Reference (`bi.policy.admin`). Core
// holds the first Tranche only; a reopening is [Extended]. Once every Auction of the Tranche has approved Awards, its mint
// is authorized for their total the same way, once (decisions of 2026-12-18).
import { id as keccakText } from 'ethers';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { ledgerUnitsPerRupiah } from './config.ts';
import { audit, refuse } from './audit.ts';
import { tryLocked } from './db.ts';
import { currentLedgerKey, ledgerWrite } from './ledger-writes.ts';
import { seriesPolicyChange } from './series-policy.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import type { MockDetpAdapter } from './mock-detp.ts';
import { isLedgerRevert, type PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';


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

const mintAuthorizationSchema = {
  type: 'object',
  required: ['id', 'trancheId', 'trancheReference', 'amount', 'status', 'makerId', 'checkerId', 'createdAt', 'decidedAt', 'minted'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    trancheId: { type: 'string', format: 'uuid' },
    trancheReference: { type: 'string' },
    amount: { type: 'string', description: "Nominal in rupiah: the total of the Tranche's approved Awards" },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
    minted: {
      type: ['object', 'null'],
      description: "The mint to bi.custodian once final: its Noto Transfer's transaction and block (spec §5.6)",
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
  },
} as const;

interface MintAuthorizationRow {
  id: string;
  tranche_id: string;
  tranche_reference: string;
  amount: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  maker_id: string;
  checker_id: string | null;
  created_at: Date;
  decided_at: Date | null;
  minted: { transactionHash: string; blockNumber: number } | null;
}

const toMintAuthorization = (r: MintAuthorizationRow) => ({
  id: r.id,
  trancheId: r.tranche_id,
  trancheReference: r.tranche_reference,
  amount: r.amount,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  minted: r.minted,
});
/** A mint authorization with its Tranche Reference. */
const mintColumns = 'm.*, t.tranche_reference FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id';

const columns = '*, created_at::text AS created_at_key';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const module = 'product-series';

export async function trancheRoutes(app: FastifyInstance, { pool, paladin, mockDetp }: { pool: pg.Pool; paladin?: PaladinAdapter; mockDetp?: MockDetpAdapter }) {

  const find = async (id: string) => {
    const { rows } = await pool.query<TrancheRow>(`SELECT ${columns} FROM tranche WHERE id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'tranche-not-found', 'Tranche not found');
    return rows[0];
  };

  /** The decision on a pending Tranche: never by its maker, and only once. */
  const decide = async (request: FastifyRequest<{ Params: { id: string } }>, action: string) => {
    const tranche = await find(request.params.id);
    const target = `tranche ${tranche.id}`;
    if (tranche.maker_id === request.user!.id) await refuse(pool, request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
    if (tranche.status !== 'PENDING_APPROVAL') await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Tranche is not PENDING_APPROVAL'));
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
      if (!instance) await refuse(pool, request, 'create-tranche', target, new Problem(409, 'series-not-active', 'Only a Series whose Asset Instance is active takes a Tranche'));
      if (BigInt(request.body.cap) % BigInt(instance!.denomination) !== 0n) {
        await refuse(pool, request, 'create-tranche', target, new Problem(422, 'not-denomination-multiple', 'The cap must be a multiple of the Denomination'));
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
          return refuse(pool, request, 'create-tranche', target, new Problem(409, 'tranche-exists', 'The Series has its Tranche; a reopening is not supported'));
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
      return keysetPage<TrancheRow>(
        pool,
        request.query,
        `SELECT t.*, t.created_at::text AS created_at_key FROM tranche t JOIN asset_instance a ON a.id = t.asset_instance_id
          WHERE a.series_id = $4 AND ($1::timestamptz IS NULL OR (t.created_at, t.id) > ($1::timestamptz, $2::uuid))
          ORDER BY t.created_at, t.id LIMIT $3`,
        toTranche,
        (r) => [r.created_at_key, r.id],
        [request.params.id],
      );
    },
  );

  /** The Series' hook and its group, where `bi.policy.admin` acts for a Tranche. */
  const hookOf = async (assetInstanceId: string) => {
    const { rows } = await pool.query<{ hook_address: string; group_address: string; group_id: string }>(
      `SELECT a.hook_address, a.group_address, s.verification->>'groupId' AS group_id
         FROM asset_instance a JOIN deployment_step s ON s.asset_instance_id = a.id AND s.step = 'create-hook-group' WHERE a.id = $1`,
      [assetInstanceId],
    );
    const instance = rows[0]!;
    return { group: { id: instance.group_id, address: instance.group_address }, hook: instance.hook_address };
  };

  /** Runs one decision on `target` at a time: a rejection never passes an approval on its way to the ledger. */
  const deciding = <T>(target: string, work: () => Promise<T>) =>
    tryLocked(pool, target, work, () => {
      throw new Problem(409, 'decision-in-progress', 'Another decision on this submission is under way');
    });

  const outcomeUnknown = (detail: string) => new Problem(502, 'approval-outcome-unknown', detail);

  /** An approval's change on the Series' hook. Only a refusal means nothing changed; repeated, it is the same transaction. */
  const approveOnHook = async (key: string, refusal: Problem, send: (key: string) => ReturnType<typeof seriesPolicyChange>) => {
    try {
      const { transactionId, transactionHash, blockNumber } = await ledgerWrite(pool, key, send);
      return { transactionId, transactionHash, blockNumber };
    } catch (err) {
      throw isLedgerRevert(err) ? refusal : outcomeUnknown('The ledger has not confirmed the approval, so its outcome is unknown. Approve again to record it: it never applies twice');
    }
  };

  /** Whether an approval's change is on the ledger or may still land there. */
  const approvalSent = async (key: string) => {
    if (!paladin) return false;
    const known = await paladin.transaction(await currentLedgerKey(pool, key)).catch(() => {
      throw outcomeUnknown('The node does not answer, so whether an approval was already sent is unknown. Nothing was decided: try again once it answers');
    });
    return !!known && known.status !== 'failed';
  };
  const trancheKey = (id: string) => `tranche/${id}/approve-tranche`;
  const mintKey = (id: string) => `mint-authorization/${id}/authorize-mint`;
  const alreadySent = () => new Problem(409, 'approval-sent', 'An approval was sent to the ledger and was not refused: approve again to record its outcome');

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
    (request) =>
      deciding(`tranche:${request.params.id}`, async () => {
        const { tranche, target } = await decide(request, 'approve-tranche');
        if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
        const series = await hookOf(tranche.asset_instance_id);
        const cap = (BigInt(tranche.cap) * ledgerUnitsPerRupiah).toString();
        // The first Tranche's cap is also the cumulative Series cap.
        const approval = await approveOnHook(
          trancheKey(tranche.id),
          new Problem(502, 'tranche-not-approved', "The Series' hook refused the Tranche; nothing changed"),
          (key) => seriesPolicyChange(pool, paladin, key, series, 'approveTranche', [keccakText(tranche.tranche_reference), cap, cap]),
        );
        const approved = await settle(tranche.id, 'APPROVED', request.user!.id, approval);
        await audit(pool, request, 'approve-tranche', 'allowed', target);
        return toTranche(approved);
      }),
  );

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/reject',
    {
      config: { access: ['bi.approver'], module },
      schema: { summary: 'Reject a Tranche (BI Approver, never its maker)', params: idParams, response: { 200: trancheSchema, ...errors, 502: problemResponse } },
    },
    (request) =>
      deciding(`tranche:${request.params.id}`, async () => {
        const { tranche, target } = await decide(request, 'reject-tranche');
        if (await approvalSent(trancheKey(tranche.id))) await refuse(pool, request, 'reject-tranche', target, alreadySent());
        const rejected = await settle(tranche.id, 'REJECTED', request.user!.id, null);
        await audit(pool, request, 'reject-tranche', 'allowed', target);
        return toTranche(rejected);
      }),
  );

  const findMint = async (id: string) => {
    const { rows } = await pool.query<MintAuthorizationRow>(`SELECT ${mintColumns} WHERE m.id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'mint-authorization-not-found', 'Mint authorization not found');
    return rows[0];
  };

  /** The total of the Tranche's approved Awards, only once every Auction of it has them: before that, its Awards are not final. */
  const awardedTotal = async (trancheReference: string) => {
    if (!mockDetp) throw new Problem(503, 'mock-detp-not-configured', 'Mock D-ETP is not configured');
    try {
      const auctions = (await mockDetp.auctions()).filter((a) => a.trancheReference === trancheReference);
      if (!auctions.length || auctions.some((a) => a.status !== 'AWARDED')) return null;
      const awards = await Promise.all(auctions.map((a) => mockDetp.awards(a.id)));
      return awards.flatMap((a) => a.awards).reduce((sum, w) => sum + BigInt(w.nominal), 0n);
    } catch {
      throw new Problem(502, 'mock-detp-unavailable', 'Mock D-ETP did not answer');
    }
  };

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/mint-authorizations',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: "Propose the mint authorization of a Tranche for the total of its approved Awards (BI Operator), once all its Auctions are awarded",
        params: idParams,
        response: { 201: mintAuthorizationSchema, ...errors, 502: problemResponse },
      },
    },
    async (request, reply) => {
      const tranche = await find(request.params.id);
      const target = `tranche ${tranche.id}`;
      if (tranche.status !== 'APPROVED') await refuse(pool, request, 'propose-mint-authorization', target, new Problem(409, 'tranche-not-approved', 'Only an approved Tranche is minted'));
      const total = await awardedTotal(tranche.tranche_reference);
      if (total === null) {
        await refuse(pool, request, 'propose-mint-authorization', target, new Problem(409, 'awards-not-final', 'Every Auction of the Tranche needs approved Awards first'));
      }
      if (total === 0n) await refuse(pool, request, 'propose-mint-authorization', target, new Problem(409, 'nothing-awarded', 'The Tranche has no approved Award to mint for'));
      const { rows } = await pool
        .query<MintAuthorizationRow>('INSERT INTO mint_authorization (tranche_id, amount, maker_id) VALUES ($1, $2, $3) RETURNING *, $4::text AS tranche_reference', [
          tranche.id,
          total!.toString(),
          request.user!.id,
          tranche.tranche_reference,
        ])
        .catch(async (err: { code?: string }) => {
          if (err.code !== '23505') throw err;
          return refuse(pool, request, 'propose-mint-authorization', target, new Problem(409, 'mint-authorization-exists', "The Tranche's mint is already authorized or awaiting approval"));
        });
      await audit(pool, request, 'propose-mint-authorization', 'allowed', `mint-authorization ${rows[0]!.id}`);
      return reply.code(201).send(toMintAuthorization(rows[0]!));
    },
  );

  app.get(
    '/v1/mint-authorizations',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'], module },
      schema: { summary: 'Every mint authorization, newest first, with its mint once final', response: { 200: { type: 'array', items: mintAuthorizationSchema }, ...errors } },
    },
    // ponytail: unpaged; one per Tranche, and a Series has one Tranche in core scope.
    async () => (await pool.query<MintAuthorizationRow>(`SELECT ${mintColumns} ORDER BY m.created_at DESC, m.id`)).rows.map(toMintAuthorization),
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/mint-authorizations/:id/${decision}`,
      {
        config: { access: ['bi.approver'], module },
        schema: {
          summary:
            decision === 'approve'
              ? "Approve a mint authorization (BI Approver, never its maker): bi.policy.admin fixes the amount on the Series' hook, once"
              : 'Reject a mint authorization (BI Approver, never its maker)',
          params: idParams,
          response: { 200: mintAuthorizationSchema, ...errors, 502: problemResponse },
        },
      },
      (request) =>
        deciding(`mint-authorization:${request.params.id}`, async () => {
          const action = `${decision}-mint-authorization`;
          const mint = await findMint(request.params.id);
          const target = `mint-authorization ${mint.id}`;
          if (mint.maker_id === request.user!.id) await refuse(pool, request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
          if (mint.status !== 'PENDING_APPROVAL') await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The mint authorization is not PENDING_APPROVAL'));
          const sent = await approvalSent(mintKey(mint.id));
          if (sent && decision === 'reject') await refuse(pool, request, action, target, alreadySent());
          let approval: object | null = null;
          if (decision === 'approve') {
            if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
            const tranche = await find(mint.tranche_id);
            // An Auction created after the proposal (the backend's check is a read before Mock D-ETP's create) changes the total;
            // once the approval is on the ledger, it stands.
            if (!sent && (await awardedTotal(tranche.tranche_reference)) !== BigInt(mint.amount)) {
              await refuse(pool, request, action, target, new Problem(409, 'awarded-total-changed', "The Tranche's awarded total is no longer the proposed amount"));
            }
            const series = await hookOf(tranche.asset_instance_id);
            // The hook refuses a second authorization.
            approval = await approveOnHook(mintKey(mint.id), new Problem(502, 'mint-not-authorized', "The Series' hook refused the mint authorization; nothing changed"), (key) =>
              seriesPolicyChange(pool, paladin, key, series, 'authorizeMint', [keccakText(tranche.tranche_reference), (BigInt(mint.amount) * ledgerUnitsPerRupiah).toString()]),
            );
          }
          const { rows } = await pool.query<MintAuthorizationRow>(
            `UPDATE mint_authorization SET status = $2, checker_id = $3, approval = $4, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL' RETURNING *`,
            [mint.id, decision === 'approve' ? 'APPROVED' : 'REJECTED', request.user!.id, approval],
          );
          if (!rows[0]) throw new Problem(409, 'wrong-status', 'The mint authorization is no longer PENDING_APPROVAL');
          await audit(pool, request, action, 'allowed', target);
          return toMintAuthorization({ ...rows[0], tranche_reference: mint.tranche_reference });
        }),
    );
  }
}
