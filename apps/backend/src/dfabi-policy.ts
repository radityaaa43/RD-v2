// DFABI market status and DvP eligibility (spec §6.1 rows 5 and 6, §6.5, decisions item 3): a BI Policy Administrator
// opens or closes a Series' market, or makes a bank's DFABI Holding Wallet eligible or not, as an Instruction a BI Approver
// checks. On approval the change is recorded; BI's Recovery Engine poll then applies it to the Series' DFABI core hook
// as `bi.policy.admin`, under keys of the Instruction's own, so a retry never applies it twice.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { biOrganizationId } from './config.ts';
import { assertOperable } from './integrity.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { isLedgerRevert, type PaladinAdapter } from './paladin.ts';
import { biSeriesInstance } from './primary-awards.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import type { RecoveryEngine } from './recovery.ts';
import { isStaleVersion, seriesPolicyChange } from './series-policy.ts';

type Change = { change: 'market'; open: boolean } | { change: 'eligibility'; organizationId: string; eligible: boolean };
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

/** Refuses a change no active Series of BI can take. */
export async function checkDfabiPolicyChange(db: pg.Pool | pg.PoolClient, p: DfabiPolicyChange) {
  if (p.seriesCode === 'RD') throw new Problem(409, 'not-a-dfabi-series', 'RD policy changes through the RD policy');
  if (p.change === 'eligibility' && p.organizationId === biOrganizationId) throw new Problem(409, 'not-a-bank', "Only a bank's DFABI Holding Wallet takes DvP eligibility");
  const { rowCount } = await db.query(`SELECT 1 FROM asset_instance WHERE series_code = $1 AND status = 'ACTIVE'`, [p.seriesCode]);
  if (!rowCount) throw new Problem(409, 'series-not-active', 'The Series has no active Asset Instance');
  await assertOperable(db, p.seriesCode);
}

/** On approval: the change to apply, in the approval's transaction. */
export async function approveDfabiPolicyChange(db: pg.PoolClient, instruction: { id: string; payload: object }, change: 'market' | 'eligibility') {
  const p = { ...instruction.payload, change } as DfabiPolicyChange;
  await checkDfabiPolicyChange(db, p);
  const { seriesCode: code, ...rest } = p;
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
        const [method, args] =
          c.change === 'market'
            ? (['setMarketOpen', [c.open]] as const)
            : (['setEligible', [await paladin.resolveSigningIdentity(`${c.organizationId}.dfabi.holding@${c.organizationId}`), c.eligible]] as const);
        const receipt = await ledgerWrite(pool, `dfabi-policy/${r.instruction_id}`, (key) => seriesPolicyChange(pool, paladin, key, series, method, [...args]));
        await pool.query(`UPDATE dfabi_policy_change SET status = 'APPLIED', transaction_hash = $2, failure = NULL, updated_at = now() WHERE instruction_id = $1`, [r.instruction_id, receipt.transactionHash]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A revert is final for this change, unless another change took its version; anything else (node down, no receipt yet)
        // is tried again under the same key.
        await pool.query(`UPDATE dfabi_policy_change SET status = CASE WHEN $3 THEN 'FAILED' ELSE status END, failure = $2, updated_at = now() WHERE instruction_id = $1`, [
          r.instruction_id,
          message.slice(0, 500),
          isLedgerRevert(err) && !isStaleVersion(err),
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
        summary: "DFABI policy changes (market status, DvP eligibility) approved by a BI Approver, newest first, with the hook's outcome",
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
