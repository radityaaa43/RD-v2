// DFABI market status, DvP eligibility and freezes (spec §6.1 rows 5 and 6, §6.5, decisions item 3): a BI Policy
// Administrator opens or closes a Series' market, makes a bank's DFABI Holding Wallet eligible or not, suspends it or
// freezes it, as an Instruction a BI Approver checks. On approval the change is recorded; BI's Recovery Engine poll then applies it to the Series' DFABI core hook
// as `bi.policy.admin`, under keys of the Instruction's own, so a retry never applies it twice.
import { id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { biOrganizationId } from './config.ts';
import { assertOperable } from './integrity.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { isLedgerRevert, type DfabiPolicyMethod, type PaladinAdapter } from './paladin.ts';
import { biSeriesInstance, dfabiSigningIdentities } from './instances.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { everEligible } from './rd-policy.ts';
import type { RecoveryEngine } from './recovery.ts';
import { isStaleVersion, seriesPolicyChange, setPayee } from './series-policy.ts';

type Change = { change: 'market'; open: boolean } | { change: 'eligibility'; organizationId: string; eligible: boolean } | { change: 'freeze'; organizationId: string; frozen: boolean } | { change: 'suspension'; organizationId: string; suspended: boolean };
export type DfabiPolicyChange = { seriesCode: string } & Change;

const seriesCode = { type: 'string', minLength: 1, maxLength: 100, description: 'A Series with an active Asset Instance' } as const;
export const marketStatusPayload = {
  type: 'object',
  required: ['seriesCode', 'open'],
  additionalProperties: false,
  properties: { seriesCode, open: { type: 'boolean', description: "Open or close the Series' market" } },
} as const;
export const eligibilityPayload = {
  type: 'object',
  required: ['seriesCode', 'organizationId', 'eligible'],
  additionalProperties: false,
  properties: {
    seriesCode,
    organizationId: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 50, description: 'The bank whose DFABI Holding Wallet becomes eligible or not' },
    eligible: { type: 'boolean' },
  },
} as const;

export const freezePayload = {
  type: 'object',
  required: ['seriesCode', 'organizationId', 'frozen'],
  additionalProperties: false,
  properties: {
    seriesCode,
    organizationId: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 50, description: 'The bank whose DFABI Holding Wallet is frozen or released' },
    frozen: { type: 'boolean' },
  },
} as const;
export const suspensionPayload = {
  type: 'object',
  required: ['seriesCode', 'organizationId', 'suspended'],
  additionalProperties: false,
  properties: {
    seriesCode,
    organizationId: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 50, description: 'The bank whose DFABI Holding Wallet may start no new transfer or lock, or may again' },
    suspended: { type: 'boolean' },
  },
} as const;
export const pausePayload = {
  type: 'object',
  required: ['seriesCode', 'reason'],
  additionalProperties: false,
  properties: { seriesCode, reason: { type: 'string', minLength: 1, maxLength: 500 } },
} as const;

async function assertActiveSeries(db: pg.Pool | pg.PoolClient, code: string) {
  if (code === 'RD') throw new Problem(409, 'not-a-dfabi-series', 'RD policy changes through the RD policy');
  const { rowCount } = await db.query(`SELECT 1 FROM asset_instance WHERE series_code = $1 AND status = 'ACTIVE'`, [code]);
  if (!rowCount) throw new Problem(409, 'series-not-active', 'The Series has no active Asset Instance');
  await assertOperable(db, code);
}

/** Refuses a change no active Series of BI can take. */
export async function checkDfabiPolicyChange(db: pg.Pool | pg.PoolClient, p: DfabiPolicyChange) {
  await assertActiveSeries(db, p.seriesCode);
  if (p.change !== 'market' && p.organizationId === biOrganizationId) throw new Problem(409, 'not-a-bank', "Only a bank's DFABI Holding Wallet takes DvP eligibility, a suspension or a freeze");
  // It is paid in RD. One holder whose RD Wallet BI never admitted would hold up a whole coupon or redemption.
  if (p.change === 'eligibility' && p.eligible && !(await everEligible(db, p.organizationId))) {
    throw new Problem(409, 'rd-wallet-not-eligible', "The bank's RD Settlement Wallet must be made eligible for RD first");
  }
}

/** Refuses a second pause by a BI Policy Administrator; an incident's pause in force never stands in for this one. */
export async function checkDfabiPause(db: pg.Pool | pg.PoolClient, p: { seriesCode: string }) {
  await assertActiveSeries(db, p.seriesCode);
  const { rowCount } = await db.query('SELECT 1 FROM dfabi_pause WHERE series_code = $1 AND paused AND lift_id IS NULL AND incident_id IS NULL', [p.seriesCode]);
  if (rowCount) throw new Problem(409, 'already-paused', 'A BI Policy Administrator already paused this Series');
}

/** On approval: the pause, in the approval's transaction; reconciliation's poll applies it to the hook until it lands. */
export async function approveDfabiPause(db: pg.PoolClient, instruction: { id: string; payload: object }) {
  const p = instruction.payload as { seriesCode: string; reason: string };
  await db.query('LOCK TABLE dfabi_pause IN SHARE ROW EXCLUSIVE MODE');
  await checkDfabiPause(db, p);
  await db.query('INSERT INTO dfabi_pause (series_code, paused, reason, instruction_id) VALUES ($1, true, $2, $3)', [p.seriesCode, p.reason, instruction.id]);
}

/** On approval: the change to apply, in the approval's transaction. An earlier one still waiting is never applied after it. */
export async function approveDfabiPolicyChange(db: pg.PoolClient, instruction: { id: string; payload: object }, change: Change['change']) {
  const p = { ...instruction.payload, change } as DfabiPolicyChange;
  await checkDfabiPolicyChange(db, p);
  const { seriesCode: code, ...rest } = p;
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`dfabi-policy:${code}`]);
  await db.query(
    `UPDATE dfabi_policy_change SET status = 'FAILED', failure = 'A later change took its place', updated_at = now()
      WHERE status = 'PENDING' AND series_code = $1 AND change->>'change' = $2 AND change->>'organizationId' IS NOT DISTINCT FROM $3`,
    [code, rest.change, 'organizationId' in rest ? rest.organizationId : null],
  );
  await db.query(`INSERT INTO dfabi_policy_change (instruction_id, series_code, change, status) VALUES ($1, $2, $3, 'PENDING')`, [instruction.id, code, rest]);
}

/** BI's applier of approved DFABI policy changes, run on the Recovery Engine's poll. */
export function dfabiPolicy({ pool, engine, paladin, log }: { pool: pg.Pool; engine: RecoveryEngine; paladin?: PaladinAdapter; log: FastifyBaseLogger }) {
  async function run(paladin: PaladinAdapter) {
    const { rows } = await pool.query<{ instruction_id: string; series_code: string; change: Change }>(
      `SELECT instruction_id, series_code, change FROM dfabi_policy_change WHERE status = 'PENDING' ORDER BY created_at`,
    );
    for (const r of rows) {
      const series = await biSeriesInstance(pool, r.series_code);
      try {
        if (!series) throw new Error('the Series has no active Asset Instance');
        const c = r.change;
        const key = `dfabi-policy/${r.instruction_id}`;
        const holding = (organizationId: string) => paladin.resolveSigningIdentity(`${organizationId}.dfabi.holding@${organizationId}`);
        const change = async (method: DfabiPolicyMethod, args: unknown[], safety = false) =>
          ledgerWrite(pool, key, (k) => seriesPolicyChange(pool, paladin, k, series, method, args), { safety });
        let receipt;
        if (c.change === 'market') receipt = await change('setMarketOpen', [c.open]);
        else if (c.change === 'freeze') receipt = await change('setFrozen', [await holding(c.organizationId), c.frozen], c.frozen);
        else if (c.change === 'suspension') {
          const args = [await holding(c.organizationId), c.suspended, keccakText(key)];
          receipt = await ledgerWrite(pool, key, (k) => paladin.sendToHook(k, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setSeriesSuspended', args), { safety: c.suspended });
        } else {
          // Whoever may hold the Series has an RD Wallet of its own that is paid; it keeps it when its eligibility ends.
          if (c.eligible) await ledgerWrite(pool, `${key}/payee`, (k) => setPayee(paladin, k, series, c.organizationId));
          receipt = await change('setEligible', [await holding(c.organizationId), c.eligible]);
        }
        await pool.query(`UPDATE dfabi_policy_change SET status = 'APPLIED', transaction_hash = $2, failure = NULL, updated_at = now() WHERE instruction_id = $1`, [r.instruction_id, receipt.transactionHash]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A revert is final for this change, unless another change took its version; anything else (node down, no receipt yet)
        // is tried again under the same key. A freeze or a suspension goes again until it lands; its release too, up to the
        // fifth refusal.
        await pool.query(`UPDATE dfabi_policy_change SET status = CASE WHEN $3 THEN 'FAILED' ELSE status END, failure = $2, updated_at = now() WHERE instruction_id = $1`, [
          r.instruction_id,
          message.slice(0, 500),
          isLedgerRevert(err) && !isStaleVersion(err) && r.change.change !== 'freeze' && r.change.change !== 'suspension',
        ]);
        log.warn({ errorCategory: 'dfabi-policy-change-failed' }, 'DFABI policy change not applied');
      }
    }
  }
  return {
    start() {
      engine.register({
        operationType: 'dfabi.policy-change',
        async run() {
          if (paladin) await run(paladin);
        },
      });
    },
  };
}

/** BI's DFABI policy changes, newest first: what was asked, by whom, and whether the hook applied it. */
export async function dfabiPolicyRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.get(
    '/v1/dfabi/policy/changes',
    {
      config: { access: ['bi.supervisor', 'bi.policy-admin'] },
      schema: {
        summary: "DFABI policy changes (market status, DvP eligibility, suspensions, freezes) approved by a BI Approver, newest first, with the hook's outcome",
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              required: ['instructionId', 'seriesCode', 'change', 'status', 'createdAt'],
              properties: {
                instructionId: { type: 'string', format: 'uuid' },
                seriesCode: { type: 'string' },
                change: { type: 'object', additionalProperties: true },
                status: { type: 'string', enum: ['PENDING', 'APPLIED', 'FAILED'] },
                failure: { type: ['string', 'null'] },
                transactionHash: { type: ['string', 'null'] },
                makerId: { type: 'string' },
                checkerId: { type: ['string', 'null'] },
                createdAt: { type: 'string' },
              },
            },
          },
          ...errors,
        },
      },
    },
    // ponytail: unpaged; a sandbox changes DFABI policy a handful of times per Series.
    async () => {
      const { rows } = await pool.query<{ instruction_id: string; series_code: string; change: object; status: string; failure: string | null; transaction_hash: string | null; maker_id: string; checker_id: string | null; created_at: Date }>(
        `SELECT c.*, i.maker_id, i.checker_id FROM dfabi_policy_change c JOIN instruction i ON i.id = c.instruction_id ORDER BY c.created_at DESC`,
      );
      return rows.map((r) => ({
        instructionId: r.instruction_id,
        seriesCode: r.series_code,
        change: r.change,
        status: r.status,
        failure: r.failure,
        transactionHash: r.transaction_hash,
        makerId: r.maker_id,
        checkerId: r.checker_id,
        createdAt: r.created_at.toISOString(),
      }));
    },
  );
}
