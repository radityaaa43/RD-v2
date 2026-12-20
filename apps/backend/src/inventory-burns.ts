// Unsold inventory (spec §5.6, AC-07.3): once every Award of a Tranche is terminal and every lock of them is released on
// the ledger, BI burns what `bi.custodian` still holds, so that M = N_s + N_b (minted for distribution = settled Nominal +
// burned unsold Nominal). A BI Operator proposes it, a different BI Approver approves it, and `bi.custodian` burns its own
// inventory once, under the Tranche Reference: an inventory burn its owner authorizes, never a forced burn of bank holdings.
import { id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { ledgerUnitsPerRupiah } from './config.ts';
import { audit, refuse } from './audit.ts';
import { transaction, tryLocked } from './db.ts';
import { currentLedgerKey, ledgerWrite } from './ledger-writes.ts';
import { assertMayDecide } from './decisions.ts';
import type { PaladinAdapter } from './paladin.ts';
import { biSeriesInstance } from './instances.ts';
import { trancheDistribution } from './tranche-distribution.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';

const module = 'product-series';
// Keyed by the burn, not the Tranche Reference: another deployment on the same node numbers its Tranches the same way, and
// the node would answer its old burn. Once per Tranche Reference is the one live burn per Tranche.
const burnKey = (burnId: string) => `dfabi-inventory-burn/${burnId}`;
/** One burner or void at a time per burn, across replicas: a void never races a send. */
const burnLock = (burnId: string) => `inventory-burn:${burnId}`;

interface BurnRow {
  id: string;
  tranche_id: string;
  tranche_reference: string;
  series_code: string;
  amount: string;
  settled: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'VOIDED';
  maker_id: string;
  checker_id: string | null;
  burned: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
  created_at: Date;
  decided_at: Date | null;
}

const burnColumns = `b.*, b.amount::text AS amount, b.settled::text AS settled, t.tranche_reference, a.series_code
  FROM inventory_burn b JOIN tranche t ON t.id = b.tranche_id JOIN asset_instance a ON a.id = t.asset_instance_id`;

const burnSchema = {
  type: 'object',
  required: ['id', 'trancheId', 'trancheReference', 'amount', 'settled', 'status', 'makerId', 'checkerId', 'createdAt', 'decidedAt', 'burned', 'failure'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    trancheId: { type: 'string', format: 'uuid' },
    trancheReference: { type: 'string' },
    amount: { type: 'string', description: 'N_b, rupiah: the unsold inventory bi.custodian burns' },
    settled: { type: 'string', description: 'N_s, rupiah: the Nominal the Tranche settled' },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'VOIDED'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
    burned: {
      type: ['object', 'null'],
      description: "The burn once final: its Noto Transfer's transaction and block",
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
    failure: { type: ['string', 'null'], description: 'Why an approved burn waits' },
  },
} as const;

const toBurn = (r: BurnRow) => ({
  id: r.id,
  trancheId: r.tranche_id,
  trancheReference: r.tranche_reference,
  amount: r.amount,
  settled: r.settled,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  burned: r.burned,
  failure: r.failure,
});

/**
 * What stops a Tranche's inventory burn now, from canonical state: no final mint, an Award not discovered or not
 * terminal, a lock not released, or a custodian holding other than M − N_s. Otherwise N_s and N_b in rupiah.
 */
async function burnable(pool: pg.Pool, paladin: PaladinAdapter, custodian: string, trancheReference: string, seriesCode: string) {
  const { rows } = await pool.query<{ amount: string }>(
    `SELECT m.amount::text AS amount FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id
      WHERE t.tranche_reference = $1 AND m.status = 'APPROVED' AND m.minted IS NOT NULL`,
    [trancheReference],
  );
  if (!rows[0]) return new Problem(409, 'not-minted', "The Tranche's inventory is not minted yet");
  const distribution = await trancheDistribution(pool, paladin, trancheReference);
  // M is the total of the Tranche's approved Awards: until BI has discovered them all, a missing Award looks unsold.
  if (distribution.awarded !== BigInt(rows[0].amount)) return new Problem(409, 'awards-not-discovered', "BI has not discovered every Award of the Tranche yet");
  if (distribution.open) return new Problem(409, 'distribution-not-terminal', 'Every Award of the Tranche must be terminal first');
  if (distribution.locked) return new Problem(409, 'locks-not-recovered', 'A lock of an Award of the Tranche is still active on the ledger');
  const unsold = BigInt(rows[0].amount) - distribution.settled;
  if (unsold === 0n) return new Problem(409, 'nothing-to-burn', 'The Tranche sold everything it minted');
  const series = await biSeriesInstance(pool, seriesCode);
  const held = series ? BigInt(await paladin.notoBalance(series.noto, custodian)) : 0n;
  if (held !== unsold * ledgerUnitsPerRupiah) {
    return new Problem(409, 'inventory-mismatch', `bi.custodian holds ${held} raw units, not the unsold ${unsold * ledgerUnitsPerRupiah}: reconcile first`);
  }
  return { settled: distribution.settled, unsold, noto: series!.noto };
}

/** Burns each approved inventory burn once, retried after a refusal; final once its Noto Transfer is in a confirmed block. */
export async function burnInventory({ pool, paladin, custodian, barrier, log }: { pool: pg.Pool; paladin: PaladinAdapter; custodian: string; barrier?: { open(): boolean }; log: FastifyBaseLogger }) {
  if (barrier && !barrier.open()) return; // a new operation: held until BI's mirror is reconciled (spec §9.6)
  const { rows } = await pool.query<BurnRow>(`SELECT ${burnColumns} WHERE b.status = 'APPROVED' AND b.burned IS NULL`);
  for (const b of rows) {
    await tryLocked(pool, burnLock(b.id), () => burnOne(b), () => undefined);
  }

  async function burnOne(b: BurnRow) {
    try {
      // A void may have landed since the select: it holds the same lock, so this read is final for this run.
      if (!(await pool.query(`SELECT 1 FROM inventory_burn WHERE id = $1 AND status = 'APPROVED'`, [b.id])).rowCount) return;
      const series = await biSeriesInstance(pool, b.series_code);
      if (!series) return;
      // Checked again before anything is sent; once sent, the node's answer under the key is the burn.
      if (!(await paladin.transaction(await currentLedgerKey(pool, burnKey(b.id))))) {
        const now = await burnable(pool, paladin, custodian, b.tranche_reference, b.series_code);
        if (now instanceof Problem || now.unsold !== BigInt(b.amount)) {
          await pool.query('UPDATE inventory_burn SET failure = $2 WHERE id = $1', [b.id, now instanceof Problem ? now.title : 'The unsold inventory changed since the burn was approved']);
          return;
        }
      }
      const receipt = await ledgerWrite(pool, burnKey(b.id), (key) => paladin.burnNoto(key, series.noto, custodian, (BigInt(b.amount) * ledgerUnitsPerRupiah).toString(), keccakText(b.tranche_reference)));
      const final = (await paladin.notoTransfers(series.noto, receipt.blockNumber)).find((t) => t.transactionHash === receipt.transactionHash);
      if (final) await pool.query('UPDATE inventory_burn SET burned = $2, failure = NULL WHERE id = $1', [b.id, { transactionHash: final.transactionHash, blockNumber: final.blockNumber }]);
    } catch (err) {
      await pool.query('UPDATE inventory_burn SET failure = $2 WHERE id = $1', [b.id, (err instanceof Error ? err.message : String(err)).slice(0, 500)]);
      log.warn({ errorCategory: 'inventory-burn-failed' }, 'Inventory burn failed; it is retried');
    }
  }
}

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

export async function inventoryBurnRoutes(app: FastifyInstance, { pool, paladin, custodian }: { pool: pg.Pool; paladin?: PaladinAdapter; custodian: string }) {
  const find = async (id: string) => {
    const { rows } = await pool.query<BurnRow>(`SELECT ${burnColumns} WHERE b.id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'inventory-burn-not-found', 'Inventory burn not found');
    return rows[0];
  };

  app.post<{ Params: { id: string } }>(
    '/v1/tranches/:id/inventory-burns',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: "Propose burning a Tranche's unsold inventory (BI Operator), once every Award is terminal and every lock released",
        params: idParams,
        response: { 201: burnSchema, ...errors, 502: problemResponse },
      },
    },
    async (request, reply) => {
      if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const { rows } = await pool.query<{ id: string; tranche_reference: string; series_code: string }>(
        'SELECT t.id, t.tranche_reference, a.series_code FROM tranche t JOIN asset_instance a ON a.id = t.asset_instance_id WHERE t.id = $1',
        [request.params.id],
      );
      const tranche = rows[0];
      if (!tranche) throw new Problem(404, 'tranche-not-found', 'Tranche not found');
      const target = `tranche ${tranche.id}`;
      const live = await pool.query(`SELECT 1 FROM inventory_burn WHERE tranche_id = $1 AND status NOT IN ('REJECTED', 'VOIDED')`, [tranche.id]);
      if (live.rowCount) await refuse(pool, request, 'propose-inventory-burn', target, new Problem(409, 'inventory-burn-exists', "The Tranche's burn is already approved or awaiting approval"));
      const found = await burnable(pool, paladin, custodian, tranche.tranche_reference, tranche.series_code);
      if (found instanceof Problem) return refuse(pool, request, 'propose-inventory-burn', target, found);
      const inserted = await pool
        .query<{ id: string }>('INSERT INTO inventory_burn (tranche_id, amount, settled, maker_id) VALUES ($1, $2, $3, $4) RETURNING id', [
          tranche.id,
          found.unsold.toString(),
          found.settled.toString(),
          request.user!.id,
        ])
        .catch(async (err: { code?: string }) => {
          if (err.code !== '23505') throw err;
          return refuse(pool, request, 'propose-inventory-burn', target, new Problem(409, 'inventory-burn-exists', "The Tranche's burn is already approved or awaiting approval"));
        });
      await audit(pool, request, 'propose-inventory-burn', 'allowed', `inventory-burn ${inserted.rows[0]!.id}`);
      return reply.code(201).send(toBurn(await find(inserted.rows[0]!.id)));
    },
  );

  app.get(
    '/v1/inventory-burns',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'], module },
      schema: { summary: 'Every inventory burn, newest first, with its burn once final', response: { 200: { type: 'array', items: burnSchema }, ...errors } },
    },
    // ponytail: unpaged; at most one live burn per Tranche, and a Series has one Tranche in core scope.
    async () => (await pool.query<BurnRow>(`SELECT ${burnColumns} ORDER BY b.created_at DESC, b.id`)).rows.map(toBurn),
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/inventory-burns/:id/${decision}`,
      {
        config: { access: ['bi.approver'], module },
        schema: {
          summary: decision === 'approve' ? 'Approve an inventory burn (BI Approver, never its maker): bi.custodian then burns it, once' : 'Reject an inventory burn (BI Approver, never its maker)',
          params: idParams,
          response: { 200: burnSchema, ...errors },
        },
      },
      async (request) => {
        const action = `${decision}-inventory-burn`;
        const burn = await find(request.params.id);
        const target = `inventory-burn ${burn.id}`;
        await assertMayDecide(pool, request, action, target, { maker: burn.maker_id, approves: decision === 'approve' });
        const { rowCount } = await pool.query(`UPDATE inventory_burn SET status = $2, checker_id = $3, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL'`, [
          burn.id,
          decision === 'approve' ? 'APPROVED' : 'REJECTED',
          request.user!.id,
        ]);
        if (!rowCount) await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The inventory burn is not PENDING_APPROVAL'));
        await audit(pool, request, action, 'allowed', target);
        return toBurn(await find(burn.id));
      },
    );
  }

  app.post<{ Params: { id: string } }>(
    '/v1/inventory-burns/:id/void',
    {
      config: { access: ['bi.approver'], module },
      schema: {
        summary: 'Void an approved inventory burn that waits and was never sent (BI Approver): the Tranche takes a new proposal',
        params: idParams,
        response: { 200: burnSchema, ...errors, 502: problemResponse },
      },
    },
    async (request) => {
      const action = 'void-inventory-burn';
      const burn = await find(request.params.id);
      const target = `inventory-burn ${burn.id}`;
      if (!paladin) throw new Problem(502, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      // Waits for a burner run in progress on the same lock; the burner skips this burn while the void holds it.
      const refusal = await transaction(pool, async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [burnLock(burn.id)]);
        // Only while nothing sent can still land: once sent, the node's answer is the burn, unless the ledger refused it.
        const sent = await paladin.transaction(await currentLedgerKey(pool, burnKey(burn.id)));
        if (sent && sent.status !== 'failed') return new Problem(409, 'burn-sent', 'The burn was sent to the ledger: its outcome decides');
        const { rowCount } = await db.query(`UPDATE inventory_burn SET status = 'VOIDED' WHERE id = $1 AND status = 'APPROVED' AND burned IS NULL`, [burn.id]);
        return rowCount ? undefined : new Problem(409, 'wrong-status', 'Only an approved burn not yet final is voided');
      });
      if (refusal) await refuse(pool, request, action, target, refusal);
      await audit(pool, request, action, 'allowed', target);
      return toBurn(await find(burn.id));
    },
  );
}
