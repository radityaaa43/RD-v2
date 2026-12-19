// Primary Award proceeds sweep (spec §5.11, ADR-0011, AC-12.2): Award proceeds do not accumulate in the Treasury Wallet.
// Per Tranche, once its distribution is terminal and its unsold inventory is burned, not at Maturity, a BI Operator proposes
// moving the RD the settled Awards actually paid into bi.rd.treasury to the issuer (SRBI: BI Monetary Operations; SBN: the
// Government), and a different BI Approver approves. Then, under one Conversion Reference: bi.rd.conversion.registrar
// authorizes a single-use ISSUANCE_PROCEEDS_SWEEP payment in the RD hook, keyed by the reference's commitment;
// bi.rd.treasury burns exactly that amount, which consumes the authorization in the same Pente transition; the burn is final
// once its Noto Transfer is in a confirmed block; only then Mock RTGS credits the issuer's account (CREDIT_PENDING until it
// does, retried, never answered by a re-mint). Coupon Event funding in the Treasury Wallet is never touched: the burn is
// bound to the Tranche's proceeds, and the hook refuses any burn that reaches RD reserved for a Coupon Event.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import { conversionReferenceCommitment } from './commitments.ts';
import { withConversionLock } from './conversions.ts';
import { transaction } from './db.ts';
import { rdInstance, rdSigningIdentities } from './deployments.ts';
import { ledgerWrite } from './ledger-writes.ts';
import type { MockRtgsAdapter } from './mock-rtgs.ts';
import type { PaladinAdapter } from './paladin.ts';
import { biSeriesInstance, trancheDistribution } from './primary-awards.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';

const module = 'product-series';
const operationType = 'dfabi.proceeds-sweep';
/** Keyed by the sweep's own Conversion Reference: unique on the node, and reused by every retry of the sweep. */
const keyOf = (reference: string, step: 'authorize' | 'burn') => `proceeds-sweep/${reference}/${step}`;
/** The issuer's account in Mock RTGS (spec §3.5), by the Product's issuer. */
const issuerAccounts: Record<string, string> = { BI: 'bi.monetary-operations', GOVERNMENT: 'government.rkun' };

type Status = 'PENDING_APPROVAL' | 'REJECTED' | 'APPROVED' | 'CREDIT_PENDING' | 'SWEPT';

interface SweepRow {
  id: string;
  tranche_id: string;
  tranche_reference: string;
  series_code: string;
  reference: string;
  commitment: string;
  wallet: string;
  amount: string;
  issuer_account: string;
  status: Status;
  maker_id: string;
  checker_id: string | null;
  authorization_receipt: { transactionHash: string; blockNumber: number } | null;
  burned: { transactionHash: string; blockNumber: number } | null;
  credit: { confirmationId: string; confirmedAt: string } | null;
  failure: string | null;
  created_at: Date;
  decided_at: Date | null;
}

const sweepColumns = `w.*, w.amount::text AS amount, t.tranche_reference, a.series_code
  FROM proceeds_sweep w JOIN tranche t ON t.id = w.tranche_id JOIN asset_instance a ON a.id = t.asset_instance_id`;

const evidence = { type: ['object', 'null'], properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } } as const;
const sweepSchema = {
  type: 'object',
  required: ['id', 'trancheId', 'trancheReference', 'seriesCode', 'conversionReference', 'amount', 'issuerAccount', 'status', 'makerId', 'checkerId', 'createdAt', 'decidedAt', 'authorization', 'burned', 'credit', 'failure'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    trancheId: { type: 'string', format: 'uuid' },
    trancheReference: { type: 'string' },
    seriesCode: { type: 'string' },
    conversionReference: { type: 'string', description: 'The Conversion Reference of the sweep: the authorization, the burn and the credit all carry it' },
    amount: { type: 'string', description: "RD raw units (scale 4): what the Tranche's settled Awards paid into bi.rd.treasury" },
    issuerAccount: { type: 'string', enum: Object.values(issuerAccounts), description: 'The Mock RTGS account credited' },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'REJECTED', 'APPROVED', 'CREDIT_PENDING', 'SWEPT'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
    authorization: { ...evidence, description: "The RD hook's ISSUANCE_PROCEEDS_SWEEP Payment Authorization transaction" },
    burned: { ...evidence, description: "The burn from bi.rd.treasury once final: its Noto Transfer's transaction and block" },
    credit: {
      type: ['object', 'null'],
      description: "Mock RTGS's credit to the issuer's account",
      properties: { confirmationId: { type: 'string' }, confirmedAt: { type: 'string' } },
    },
    failure: { type: ['string', 'null'], description: 'Why the sweep waits' },
  },
} as const;

const toSweep = (r: SweepRow) => ({
  id: r.id,
  trancheId: r.tranche_id,
  trancheReference: r.tranche_reference,
  seriesCode: r.series_code,
  conversionReference: r.reference,
  amount: r.amount,
  issuerAccount: r.issuer_account,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  authorization: r.authorization_receipt,
  burned: r.burned,
  credit: r.credit && { confirmationId: r.credit.confirmationId, confirmedAt: r.credit.confirmedAt },
  failure: r.failure,
});

/**
 * What stops a Tranche's sweep now, from canonical state: no final mint, an Award not terminal or a lock not released, unsold
 * inventory not burned (bi.custodian must hold nothing and M = N_s + N_b), or no proceeds. Otherwise the proceeds, raw units.
 */
async function sweepable(pool: pg.Pool, paladin: PaladinAdapter, custodian: string, tranche: { id: string; tranche_reference: string; series_code: string }) {
  const { rows } = await pool.query<{ minted: string; burned: string }>(
    `SELECT m.amount::text AS minted,
            (SELECT coalesce(sum(b.amount), 0)::text FROM inventory_burn b WHERE b.tranche_id = m.tranche_id AND b.burned IS NOT NULL) AS burned
       FROM mint_authorization m WHERE m.tranche_id = $1 AND m.status = 'APPROVED' AND m.minted IS NOT NULL`,
    [tranche.id],
  );
  if (!rows[0]) return new Problem(409, 'not-minted', "The Tranche's inventory is not minted yet");
  const distribution = await trancheDistribution(pool, paladin, tranche.tranche_reference);
  if (distribution.open) return new Problem(409, 'distribution-not-terminal', 'Every Award of the Tranche must be terminal first');
  if (distribution.locked) return new Problem(409, 'locks-not-recovered', 'A lock of an Award of the Tranche is still active on the ledger');
  const series = await biSeriesInstance(pool, tranche.series_code);
  const held = series ? BigInt(await paladin.notoBalance(series.noto, custodian)) : 0n;
  if (BigInt(rows[0].minted) !== distribution.settled + BigInt(rows[0].burned) || held !== 0n) {
    return new Problem(409, 'inventory-not-reconciled', "The Tranche's unsold inventory must be burned first: M = N_s + N_b, with nothing left in bi.custodian");
  }
  if (distribution.received === 0n) return new Problem(409, 'nothing-to-sweep', 'No Award of the Tranche settled: there are no proceeds');
  return distribution.received;
}

/** Each approved sweep, step by step, each under its own key: authorize, burn to finality, then credit the issuer. */
export function proceedsSweeps({ pool, paladin, mockRtgs, treasury, barrier, log }: { pool: pg.Pool; paladin?: PaladinAdapter; mockRtgs?: MockRtgsAdapter; treasury: string; barrier?: { open(): boolean }; log: FastifyBaseLogger }) {
  const wait = (id: string, why: string) => pool.query('UPDATE proceeds_sweep SET failure = $2 WHERE id = $1', [id, why.slice(0, 500)]);

  async function step(w: SweepRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    if (w.status === 'APPROVED') {
      if (barrier && !barrier.open()) return wait(w.id, "held behind the startup barrier until BI's mirror is reconciled"); // a new operation (spec §9.6)
      const rd = await rdInstance(pool);
      if (!rd) return wait(w.id, 'RD is not deployed');
      if (!w.authorization_receipt) {
        const receipt = await ledgerWrite(pool, keyOf(w.reference, 'authorize'), (key) =>
          paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.conversionRegistrar, 'authorizeProceedsSweep', [w.commitment, w.wallet, w.amount]),
        );
        await pool.query('UPDATE proceeds_sweep SET authorization_receipt = $2 WHERE id = $1', [w.id, { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber }]);
      }
      const receipt = await ledgerWrite(pool, keyOf(w.reference, 'burn'), (key) => paladin.burnNoto(key, rd.noto, treasury, w.amount, w.commitment));
      const final = (await paladin.notoTransfers(rd.noto, receipt.blockNumber)).find((t) => t.transactionHash === receipt.transactionHash);
      if (!final) return wait(w.id, 'the burn is submitted; waiting for it in a confirmed block');
      await pool.query(`UPDATE proceeds_sweep SET status = 'CREDIT_PENDING', burned = $2, failure = NULL WHERE id = $1`, [
        w.id,
        { transactionHash: final.transactionHash, blockNumber: final.blockNumber },
      ]);
    }
    // CREDIT_PENDING: the burn is final. Status query first, so a credit whose reply was lost is never booked twice (spec §7.3).
    const request = { reference: w.reference, type: 'credit' as const, account: w.issuer_account, amount: w.amount };
    const confirmation = (await mockRtgs.find('credit', request.reference)) ?? (await mockRtgs.move(request));
    if (confirmation.account !== request.account || confirmation.amount !== request.amount || !(await mockRtgs.verify(confirmation))) {
      throw new Error('the Mock RTGS credit does not verify');
    }
    await pool.query(`UPDATE proceeds_sweep SET status = 'SWEPT', credit = $2, failure = NULL WHERE id = $1`, [w.id, confirmation]);
  }

  async function run(paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM proceeds_sweep WHERE status IN ('APPROVED', 'CREDIT_PENDING') ORDER BY created_at`);
    for (const { id } of rows) {
      // Under the RD conversions lock: a reconciliation run never reads between the burn and its record.
      await withConversionLock(pool, id, async () => {
        const w = (await pool.query<SweepRow>(`SELECT ${sweepColumns} WHERE w.id = $1`, [id])).rows[0]!;
        if (w.status !== 'APPROVED' && w.status !== 'CREDIT_PENDING') return;
        try {
          await step(w, paladin, mockRtgs);
        } catch (err) {
          await wait(id, `${w.status}: ${err instanceof Error ? err.message : String(err)}`);
          log.warn({ errorCategory: 'proceeds-sweep-step-failed' }, 'Proceeds sweep step failed; it is retried');
        }
      });
    }
  }

  return {
    operationType,
    async run() {
      if (paladin && mockRtgs) await run(paladin, mockRtgs);
    },
  };
}

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

export async function proceedsSweepRoutes(
  app: FastifyInstance,
  { pool, paladin, custodian, treasury, chainId }: { pool: pg.Pool; paladin?: PaladinAdapter; custodian: string; treasury: string; chainId: number },
) {
  const find = async (id: string) => {
    const { rows } = await pool.query<SweepRow>(`SELECT ${sweepColumns} WHERE w.id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'proceeds-sweep-not-found', 'Proceeds sweep not found');
    return rows[0];
  };
  const exists = new Problem(409, 'proceeds-sweep-exists', "The Tranche's proceeds sweep is already approved or awaiting approval");

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/proceeds-sweeps',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: "Propose sweeping a Tranche's Primary Award proceeds to the issuer (BI Operator), once distribution is terminal and the inventory burned",
        params: idParams,
        response: { 201: sweepSchema, ...errors, 502: problemResponse },
      },
    },
    async (request, reply) => {
      if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const { rows } = await pool.query<{ id: string; tranche_reference: string; series_code: string; issuer: string }>(
        `SELECT t.id, t.tranche_reference, a.series_code, p.configuration->>'issuer' AS issuer
           FROM tranche t JOIN asset_instance a ON a.id = t.asset_instance_id JOIN series s ON s.series_code = a.series_code JOIN product p ON p.id = s.product_id
          WHERE t.id = $1`,
        [request.params.id],
      );
      const tranche = rows[0];
      if (!tranche) throw new Problem(404, 'tranche-not-found', 'Tranche not found');
      const target = `tranche ${tranche.id}`;
      const live = await pool.query(`SELECT 1 FROM proceeds_sweep WHERE tranche_id = $1 AND status <> 'REJECTED'`, [tranche.id]);
      if (live.rowCount) await refuse(pool, request, 'propose-proceeds-sweep', target, exists);
      const amount = await sweepable(pool, paladin, custodian, tranche);
      if (amount instanceof Problem) return refuse(pool, request, 'propose-proceeds-sweep', target, amount);
      const [reference, salt, wallet] = [`CR-${randomUUID()}`, `0x${randomBytes(32).toString('hex')}`, (await paladin.resolveSigningIdentity(treasury)).toLowerCase()];
      const commitment = conversionReferenceCommitment(chainId, { reference, conversionType: 'ISSUANCE_PROCEEDS_SWEEP', wallet, amount: amount.toString(), salt });
      const inserted = await pool
        .query<{ id: string }>(
          'INSERT INTO proceeds_sweep (tranche_id, reference, salt, commitment, wallet, amount, issuer_account, maker_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
          [tranche.id, reference, salt, commitment, wallet, amount.toString(), issuerAccounts[tranche.issuer], request.user!.id],
        )
        .catch(async (err: { code?: string }) => {
          if (err.code !== '23505') throw err;
          return refuse(pool, request, 'propose-proceeds-sweep', target, exists);
        });
      await audit(pool, request, 'propose-proceeds-sweep', 'allowed', `proceeds-sweep ${inserted.rows[0]!.id}`);
      return reply.code(201).send(toSweep(await find(inserted.rows[0]!.id)));
    },
  );

  app.get(
    '/v1/proceeds-sweeps',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'], module },
      schema: { summary: 'Every proceeds sweep, newest first, with its authorization, burn and credit', response: { 200: { type: 'array', items: sweepSchema }, ...errors } },
    },
    // ponytail: unpaged; at most one live sweep per Tranche, and a Series has one Tranche in core scope.
    async () => (await pool.query<SweepRow>(`SELECT ${sweepColumns} ORDER BY w.created_at DESC, w.id`)).rows.map(toSweep),
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/proceeds-sweeps/:id/${decision}`,
      {
        config: { access: ['bi.approver'], module },
        schema: {
          summary: decision === 'approve' ? 'Approve a proceeds sweep (BI Approver, never its maker): the Treasury Wallet then burns it and Mock RTGS credits the issuer' : 'Reject a proceeds sweep (BI Approver, never its maker)',
          params: idParams,
          response: { 200: sweepSchema, ...errors },
        },
      },
      async (request) => {
        const action = `${decision}-proceeds-sweep`;
        const sweep = await find(request.params.id);
        const target = `proceeds-sweep ${sweep.id}`;
        if (sweep.maker_id === request.user!.id) await refuse(pool, request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
        // The decision and its audit record commit together; a refusal is audited on its own connection, so it stays.
        await transaction(pool, async (db) => {
          const { rowCount } = await db.query(`UPDATE proceeds_sweep SET status = $2, checker_id = $3, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL'`, [
            sweep.id,
            decision === 'approve' ? 'APPROVED' : 'REJECTED',
            request.user!.id,
          ]);
          if (!rowCount) await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The proceeds sweep is not PENDING_APPROVAL'));
          await audit(db, request, action, 'allowed', target);
        });
        return toSweep(await find(sweep.id));
      },
    );
  }
}
