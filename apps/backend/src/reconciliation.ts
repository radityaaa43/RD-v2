// RD supply reconciliation and the conversion pause in BI's backend (spec §5.4, §9.5, ADR-0007, ADR-0013). Each run
// evaluates T = S + I_p + R_p at one Besu checkpoint and reconciles the RD core hook's mirror against canonical Noto, the
// detection control for a mint that bypasses the hook (T7 c). Findings are EXPECTED, OVERDUE, UNKNOWN or MISMATCH; only an
// unexplained mismatch raises an incident, and a new incident sets the dedicated conversion pause, which blocks new RD
// Issuance and RD Redemption and nothing else. A BI Policy Administrator may set the pause too; lifting it needs an
// approved Instruction. The pause is applied to the hook from `bi.policy.admin` and retried until it lands.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { rdInstance } from './deployments.ts';
import type { MockRtgsAdapter } from './mock-rtgs.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import type { PaladinAdapter } from './paladin.ts';
import { changeRdPolicy } from './rd-policy.ts';
import { lockEventsOf } from './redemptions.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { pollLoop } from './poll.ts';
import { transaction } from './db.ts';

type FindingClass = 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
type Scope = 'RD_SUPPLY' | 'RD_MIRROR' | 'DFABI_DISTRIBUTION';

interface Finding {
  organizationId: string;
  scope: Scope;
  subject: string | null;
  class: FindingClass;
  detail: Record<string, unknown>;
}

interface Evaluation {
  checkpointBlock: number | null;
  t: bigint;
  s: bigint;
  iP: bigint;
  rP: bigint;
  findings: Finding[];
}

interface PauseRow {
  id: string;
  paused: boolean;
  reason: string;
  incident_id: string | null;
  ledger: { transactionHash: string; policyVersion: number } | null;
  failure: string | null;
  created_at: Date;
}

/** Taken exclusively by a run while it reads, and shared by every RD conversion step: no step moves money mid-read. */
export const conversionsLock = 'rd-conversions';

/** The conversion pause in force: the latest change. */
export async function currentPause(db: pg.Pool | pg.PoolClient): Promise<PauseRow | undefined> {
  const { rows } = await db.query<PauseRow>('SELECT * FROM conversion_pause ORDER BY created_at DESC LIMIT 1');
  return rows[0];
}

export interface PauseLift {
  reason: string;
  /** The incident whose pause this lifts; null for a pause a BI Policy Administrator set. */
  incidentId: string | null;
}

/** Refuses a lift unless the pause in force is the one it names: a newer incident's pause is never lifted by it. */
export async function checkPauseLift(db: pg.Pool | pg.PoolClient, lift: PauseLift) {
  const pause = await currentPause(db);
  if (!pause?.paused) throw new Problem(409, 'not-paused', 'The conversion pause is not in force');
  if (pause.incident_id !== lift.incidentId) {
    throw new Problem(409, 'pause-incident-changed', 'The conversion pause in force is not the one this lift names', `In force: ${pause.incident_id ? `incident ${pause.incident_id}` : 'set by a BI Policy Administrator'}`);
  }
}

/** Lifts the pause on approval of an `rd.conversion-pause.lift` Instruction, in its transaction. */
export async function liftConversionPause(db: pg.PoolClient, instruction: { id: string; payload: PauseLift }) {
  await checkPauseLift(db, instruction.payload);
  await db.query('INSERT INTO conversion_pause (paused, reason, instruction_id) VALUES (false, $1, $2)', [instruction.payload.reason, instruction.id]);
}

/**
 * Whether work still in flight explains a supply difference T − S − I_p − R_p (spec §9.5): a landed mint not yet seen final
 * adds to S (−amount), a landed burn not yet seen final takes from S (+amount), in any mix of both.
 */
export function inFlightExplains(difference: bigint, mints: bigint[], burns: bigint[]) {
  return someSumTo([...mints.map((m) => -m), ...burns], difference);
}

/** Whether some of `amounts` add up to exactly `target`. */
function someSumTo(amounts: bigint[], target: bigint) {
  // ponytail: every subset sum, 2^n for n conversions awaiting their mint at once; bound n if that ever grows large.
  let sums = new Set([0n]);
  for (const a of amounts) sums = new Set([...sums, ...[...sums].map((s) => s + a)]);
  return sums.has(target);
}

export interface ReconciliationOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  mockRtgs?: MockRtgsAdapter;
  organizationId: string;
  /** How often a run starts (spec §6.2, default 5 minutes); one run also starts with the backend. */
  intervalMs: number;
  /** The conversion settlement time limit (spec §6.2, default 15 minutes): an escalation limit, not proof of failure. */
  settlementLimitMs: number;
  /** How often a pause change not yet on the hook is applied again. */
  pollMs: number;
  /** `bi.custodian`'s Signing Identity: what it holds of a distributed Tranche is issuer inventory (spec §5.6). */
  custodian?: string;
  now: () => Date;
  log: FastifyBaseLogger;
}

export function reconciliation({ pool, paladin, mockRtgs, organizationId, intervalMs, settlementLimitMs, pollMs, custodian, now, log }: ReconciliationOptions) {
  /** Reads Mock RTGS, canonical Noto, the hook mirror and the conversion records, and classifies what differs. */
  async function evaluate(paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<Evaluation> {
    const health = await paladin.health();
    const technical = (await mockRtgs.accounts()).find((a) => a.id === 'bi.rd.technical');
    if (!technical) throw new Error('Mock RTGS has no RD technical account');
    const t = BigInt(technical.balance);
    const rd = await rdInstance(pool, { orCompromised: true });
    const supply = rd ? await paladin.notoSupply(rd.noto) : { total: '0', balances: {} };
    const s = BigInt(supply.total);

    // Final Giro and Government debits whose mint is not final, until a compensation reverses the debit.
    const { rows } = await pool.query<{ reference: string; organization_id: string; amount: string; status: string; created_at: Date; mint_final: boolean; mint_failed: boolean }>(
      `SELECT c.reference, c.organization_id, c.amount::text AS amount, c.status, c.created_at,
              EXISTS (SELECT 1 FROM settlement_attempt a JOIN ledger_event e ON e.transaction_hash = a.transactions->'mint'->>'transactionHash'
                       WHERE a.operation_type = 'rd.issuance' AND a.business_reference = c.reference) AS mint_final,
              EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.operation_type = 'rd.issuance' AND a.business_reference = c.reference AND a.status = 'FAILED') AS mint_failed
         FROM conversion c
        WHERE c.conversion_type = 'ISSUANCE' AND c.status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'VOID_PENDING', 'VOIDED', 'REVERSAL_PENDING')
       UNION ALL
       -- A Coupon Event's funding (spec §5.9 step 6): the Government account's debit is in T until its mint is final.
       SELECT e.funding->>'conversionReference', 'bi', e.total::text, e.payment_status, e.created_at,
              EXISTS (SELECT 1 FROM settlement_attempt a JOIN ledger_event l ON l.transaction_hash = a.transactions->'mint'->>'transactionHash'
                       WHERE a.operation_type = 'rd.coupon-funding' AND a.business_reference = e.funding->>'conversionReference'),
              EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.operation_type = 'rd.coupon-funding' AND a.business_reference = e.funding->>'conversionReference' AND a.status = 'FAILED')
         FROM coupon_event e
        WHERE e.payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING')
        ORDER BY created_at`,
    );
    // Redemption Event funding (spec §5.10): the Issuer's debit whose one mint to the Treasury Wallet is not final.
    const { rows: funding } = await pool.query<(typeof rows)[number]>(
      `SELECT conversion_reference AS reference, $1::text AS organization_id, total::text AS amount, created_at, false AS mint_final, false AS mint_failed,
              CASE WHEN funding ? 'rtgs' THEN 'MINT_PENDING' ELSE 'FUNDING_PENDING' END AS status
         FROM redemption_event WHERE status = 'APPROVED' AND conversion_reference IS NOT NULL AND NOT coalesce(funding ? 'mint', false)`,
      [organizationId],
    );
    rows.push(...funding);
    const pending = [];
    for (const c of rows) {
      if (c.mint_final) continue;
      // A debit whose reply was lost is still a final debit: Mock RTGS is asked, never the saga's record.
      if (c.status === 'FUNDING_PENDING' && !(await mockRtgs.find('debit', c.reference))) continue;
      // Likewise a reversal whose reply was lost has already ended the debit.
      if (c.status === 'REVERSAL_PENDING' && (await mockRtgs.find('reversal', c.reference))) continue;
      pending.push({ ...c, amount: BigInt(c.amount) });
    }
    const iP = pending.reduce((sum, c) => sum + c.amount, 0n);

    // Final burns whose Giro credit is not complete (spec §5.4): the burn is final only once its LockSpent event is indexed.
    const { rows: redemptions } = await pool.query<{ reference: string; organization_id: string; amount: string; status: string; created_at: Date; burn_final: boolean }>(
      `SELECT c.reference, c.organization_id, c.amount::text AS amount, c.status, c.created_at,
              EXISTS (SELECT 1 FROM ledger_event e WHERE e.listener = $1 AND e.event->>'lockId' = c.burn_lock->>'lockId' AND e.event->>'outcome' = 'spent') AS burn_final
         FROM conversion c
        WHERE c.conversion_type = 'REDEMPTION' AND c.salt IS NOT NULL
          AND (c.status IN ('DELEGATED', 'BURNED', 'CREDIT_PENDING') OR (c.status = 'REDEEMED' AND c.created_at > $2))
        ORDER BY c.created_at`,
      [rd ? lockEventsOf(rd.noto) : '', new Date(now().getTime() - settlementLimitMs)],
    );
    const burned = [];
    const unconfirmedBurns = [];
    for (const c of redemptions) {
      if (!c.burn_final) {
        // A burn submitted but not yet seen final may already be out of S.
        if (c.status === 'DELEGATED') unconfirmedBurns.push(BigInt(c.amount));
        continue;
      }
      if (c.status === 'REDEEMED') continue;
      // A credit whose reply was lost has already left T: Mock RTGS is asked, never the saga's record.
      if (await mockRtgs.find('credit', c.reference)) continue;
      burned.push({ ...c, amount: BigInt(c.amount) });
    }
    // Proceeds sweeps (spec §5.11): the Treasury Wallet's burn, final once recorded, then the issuer's credit. An approved
    // sweep not yet recorded burned may already be out of S.
    const { rows: sweeps } = await pool.query<{ reference: string; amount: string; status: string; created_at: Date; burned: boolean }>(
      `SELECT reference, amount::text AS amount, status, decided_at AS created_at, burned IS NOT NULL AS burned
         FROM proceeds_sweep WHERE status IN ('APPROVED', 'CREDIT_PENDING') ORDER BY decided_at`,
    );
    for (const w of sweeps) {
      if (!w.burned) unconfirmedBurns.push(BigInt(w.amount));
      else if (!(await mockRtgs.find('credit', w.reference))) burned.push({ ...w, organization_id: organizationId, amount: BigInt(w.amount) });
    }
    const rP = burned.reduce((sum, c) => sum + c.amount, 0n);
    const difference = t - s - iP - rP;
    // A mint that can still land may already be in S: until its event is indexed, the evidence is not in. A reverted mint
    // cannot land; a void pending may still lose the race to its mint (T14-A).
    const unconfirmed = pending.filter((c) => ['MINT_PENDING', 'VOID_PENDING'].includes(c.status) && !c.mint_failed).map((c) => c.amount);
    const totals = { t: String(t), s: String(s), iP: String(iP), rP: String(rP), difference: String(difference) };

    const findings: Finding[] = [];
    if (difference !== 0n) {
      const explainable = inFlightExplains(difference, unconfirmed, unconfirmedBurns);
      findings.push({
        organizationId,
        scope: 'RD_SUPPLY',
        subject: null,
        class: explainable ? 'UNKNOWN' : 'MISMATCH',
        detail: { ...totals, references: [...pending, ...burned].map((c) => c.reference) },
      });
    }

    // Each conversion awaiting its mint or credit; an OVERDUE one is reported whatever the difference.
    for (const c of [...pending, ...burned]) {
      const overdue = now().getTime() - c.created_at.getTime() > settlementLimitMs;
      if (difference !== 0n && !overdue) continue;
      findings.push({ organizationId: c.organization_id, scope: 'RD_SUPPLY', subject: c.reference, class: overdue ? 'OVERDUE' : 'EXPECTED', detail: { amount: String(c.amount), status: c.status } });
    }

    if (rd) {
      const owners = Object.keys(supply.balances).sort();
      const mirror = await paladin.hookMirror(rd.group, rd.hook, owners);
      const differing = owners.filter((o) => mirror.balances[o] !== supply.balances[o]).map((o) => ({ owner: o, canonical: supply.balances[o], mirror: mirror.balances[o] }));
      if (mirror.totalSupply !== supply.total || differing.length > 0) {
        // A final burn's mirror callback runs after the burn: within the conversion settlement time limit it may lag.
        const recentBurns = redemptions.filter((c) => c.burn_final && now().getTime() - c.created_at.getTime() <= settlementLimitMs).map((c) => BigInt(c.amount));
        const lag = BigInt(mirror.totalSupply) - BigInt(supply.total);
        // Noto and the mirror move together, but are read one after the other: if Noto moved since its read (a DvP leg
        // settling mid-run), the mirror read may show the newer state. The next run reads both again.
        const again = await paladin.notoSupply(rd.noto);
        const moved = again.total !== supply.total || owners.some((o) => again.balances[o] !== supply.balances[o]) || Object.keys(again.balances).length !== owners.length;
        findings.push({
          organizationId,
          scope: 'RD_MIRROR',
          subject: null,
          class: moved || (lag !== 0n && (someSumTo(unconfirmed, -lag) || someSumTo(unconfirmed, lag))) || (lag > 0n && someSumTo(recentBurns, lag)) ? 'UNKNOWN' : 'MISMATCH',
          detail: { canonical: supply.total, mirror: mirror.totalSupply, owners: differing },
        });
      }
    }
    if (custodian) findings.push(...(await distributions(paladin, custodian)));
    return { checkpointBlock: health.ok ? health.blockHeight : null, t, s, iP, rP, findings };
  }

  /**
   * Each distributed Tranche against its approved Awards (spec §5.6, AC-07.3): M = N_s + N_b + I, where M is the minted
   * total of the approved Awards, N_s the Nominal of Awards whose atom is final, N_b the burned unsold inventory and I what
   * bi.custodian still holds on canonical Noto, locked included. After cleanup I = 0 and M = N_s + N_b.
   */
  async function distributions(paladin: PaladinAdapter, custodian: string): Promise<Finding[]> {
    const { rows } = await pool.query<{ tranche_reference: string; noto_address: string; minted: string; settled: string; burned: string; burning: string | null; executing: boolean }>(
      `SELECT t.tranche_reference, a.noto_address, m.amount::text AS minted,
              (SELECT coalesce(sum(w.nominal), 0)::text FROM primary_award w WHERE w.tranche_reference = t.tranche_reference AND w.status IN ('LEDGER_SETTLED', 'SETTLED')) AS settled,
              (SELECT coalesce(sum(b.amount), 0)::text FROM inventory_burn b WHERE b.tranche_id = t.id AND b.burned IS NOT NULL) AS burned,
              (SELECT b.amount::text FROM inventory_burn b WHERE b.tranche_id = t.id AND b.status = 'APPROVED' AND b.burned IS NULL) AS burning,
              EXISTS (SELECT 1 FROM primary_award w WHERE w.tranche_reference = t.tranche_reference AND w.status IN ('DELEGATED', 'EXECUTING', 'CANCELLING', 'RECOVERY_PENDING')) AS executing
         FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id JOIN asset_instance a ON a.id = t.asset_instance_id
        WHERE m.status = 'APPROVED' AND m.minted IS NOT NULL ORDER BY t.tranche_reference`,
    );
    if (!rows.length) return [];
    const holder = (await paladin.resolveSigningIdentity(custodian)).toLowerCase();
    const findings: Finding[] = [];
    for (const r of rows) {
      const held = BigInt(Object.entries((await paladin.notoSupply(r.noto_address)).balances).find(([owner]) => owner.toLowerCase() === holder)?.[1] ?? '0');
      const [m, ns, nb] = [BigInt(r.minted), BigInt(r.settled), BigInt(r.burned)];
      if (m * 10_000n === (ns + nb) * 10_000n + held) continue;
      // A burn sent but not yet seen final, or an atom whose finality BI has not read yet: the evidence is not in.
      const explainable = r.executing || (r.burning !== null && held === 0n && m === ns + BigInt(r.burning));
      findings.push({
        organizationId,
        scope: 'DFABI_DISTRIBUTION',
        subject: r.tranche_reference,
        class: explainable ? 'UNKNOWN' : 'MISMATCH',
        detail: { minted: r.minted, settled: r.settled, burned: r.burned, inventory: (held / 10_000n).toString(), inventoryRaw: held.toString() },
      });
    }
    return findings;
  }

  /** Records a run and its findings; an unexplained mismatch raises an incident, and a new incident sets the pause. */
  async function record(trigger: 'RESTART' | 'INTERVAL', startedAt: Date, evaluation: Evaluation | { failure: string }) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const values = 'failure' in evaluation ? null : evaluation;
      const { rows } = await db.query<{ id: string }>(
        'INSERT INTO reconciliation_run (organization_id, trigger, started_at, checkpoint_block, t, s, i_p, r_p, failure) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id',
        [organizationId, trigger, startedAt, values?.checkpointBlock ?? null, values?.t ?? null, values?.s ?? null, values?.iP ?? null, values?.rP ?? null, 'failure' in evaluation ? evaluation.failure : null],
      );
      const runId = rows[0]!.id;
      const findings = values?.findings ?? [{ organizationId, scope: 'RD_SUPPLY' as const, subject: null, class: 'UNKNOWN' as const, detail: {} }];

      const mismatches = findings.filter((f) => f.class === 'MISMATCH' && f.scope !== 'DFABI_DISTRIBUTION');
      let incidentId: string | null = null;
      if (mismatches.length > 0) {
        // One incident per difference until a lift: after it, the same difference is a new incident that pauses again.
        const lift = (await db.query<{ id: string }>('SELECT id FROM conversion_pause WHERE paused = false ORDER BY created_at DESC LIMIT 1')).rows[0];
        const key = [
          `since:${lift?.id ?? 'start'}`,
          ...mismatches.map((f) => `${f.scope}:${f.scope === 'RD_SUPPLY' ? f.detail.difference : BigInt(f.detail.canonical as string) - BigInt(f.detail.mirror as string)}`),
        ].join('|');
        const raised = await db.query<{ id: string }>(
          `INSERT INTO incident (kind, key, detail) VALUES ('rd-supply-mismatch', $1, $2) ON CONFLICT (kind, key) DO NOTHING RETURNING id`,
          [key, { findings: mismatches }],
        );
        if (raised.rows[0]) {
          incidentId = raised.rows[0].id;
          await db.query('INSERT INTO conversion_pause (paused, reason, incident_id) VALUES (true, $1, $2)', ['Unexplained RD supply difference', incidentId]);
          log.error({ alert: 'rd-supply-mismatch', incidentId }, 'Unexplained RD supply difference: incident raised, RD conversions paused');
        } else {
          incidentId = (await db.query<{ id: string }>(`SELECT id FROM incident WHERE kind = 'rd-supply-mismatch' AND key = $1`, [key])).rows[0]!.id;
        }
      }
      if (findings.some((f) => f.class === 'OVERDUE')) log.warn({ alert: 'rd-conversion-overdue' }, 'An RD conversion is past the conversion settlement time limit');
      for (const f of findings) {
        let incident = f.class === 'MISMATCH' ? incidentId : null;
        if (f.class === 'MISMATCH' && f.scope === 'DFABI_DISTRIBUTION') {
          // An incident of its own, never the RD conversion pause: distribution does not move RD supply.
          const key = `${f.subject}:${f.detail.inventoryRaw}`;
          await db.query(`INSERT INTO incident (kind, key, detail) VALUES ('dfabi-distribution-mismatch', $1, $2) ON CONFLICT (kind, key) DO NOTHING`, [key, { finding: f }]);
          incident = (await db.query<{ id: string }>(`SELECT id FROM incident WHERE kind = 'dfabi-distribution-mismatch' AND key = $1`, [key])).rows[0]!.id;
          log.error({ alert: 'dfabi-distribution-mismatch', incidentId: incident }, 'A Tranche breaks M = N_s + N_b + issuer inventory');
        }
        await db.query(
          'INSERT INTO reconciliation_finding (run_id, organization_id, scope, subject, class, detail, incident_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [runId, f.organizationId, f.scope, f.subject, f.class, f.detail, incident],
        );
      }
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
  }

  /** Runs, records, and says whether the run is clean: it read the ledger and found no unexplained mismatch. */
  async function run(trigger: 'RESTART' | 'INTERVAL', paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    let evaluation: Evaluation | { failure: string };
    let startedAt: Date;
    const client = await pool.connect();
    try {
      // Stamped before the evaluation reads anything, the clock included: a run started is never dated after what it saw.
      const { rows } = await client.query<{ started_at: Date }>('SELECT pg_advisory_lock(hashtext($1)), now() AS started_at', [conversionsLock]);
      startedAt = rows[0]!.started_at;
      try {
        evaluation = await evaluate(paladin, mockRtgs);
      } catch (err) {
        evaluation = { failure: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [conversionsLock]);
      }
    } finally {
      client.release();
    }
    await record(trigger, startedAt, evaluation);
    return !('failure' in evaluation) && !evaluation.findings.some((f) => f.class === 'MISMATCH');
  }

  /** Applies the pause in force to the hook as the next RD policy version (spec §6.2), once per change; retried until it lands. */
  async function applyPause(paladin: PaladinAdapter) {
    const pause = await currentPause(pool);
    if (!pause || pause.ledger) return;
    if (!(await rdInstance(pool))) return;
    try {
      const applied = await changeRdPolicy(pool, paladin, { change: 'conversion-pause', paused: pause.paused }, null);
      await pool.query('UPDATE conversion_pause SET ledger = $2, failure = NULL WHERE id = $1', [pause.id, { transactionHash: applied.transactionHash, policyVersion: applied.version }]);
    } catch (err) {
      await pool.query('UPDATE conversion_pause SET failure = $2 WHERE id = $1', [pause.id, (err instanceof Error ? err.message : String(err)).slice(0, 500)]);
      log.warn({ errorCategory: 'conversion-pause-not-applied' }, 'The conversion pause did not reach the hook; it is retried');
    }
  }

  let running: Promise<unknown> | undefined;
  const stops: (() => Promise<void>)[] = [];
  const guarded = (trigger: 'RESTART' | 'INTERVAL') => {
    if (running || !paladin || !mockRtgs) return;
    running = run(trigger, paladin, mockRtgs)
      .catch((err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'Reconciliation run failed'))
      .finally(() => (running = undefined));
  };
  return {
    start() {
      guarded('RESTART');
      const warn = (what: string) => (err: unknown) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, what);
      stops.push(
        pollLoop(
          async () => {
            guarded('INTERVAL'); // a no-op while a run (the RESTART one first) is in progress
            await running;
          },
          intervalMs,
          warn('Reconciliation run failed'),
        ),
        pollLoop(async () => paladin && applyPause(paladin), pollMs, warn('Conversion pause run failed')),
      );
    },
    /**
     * A run now, after any run in progress, for the startup barrier's STATE_RECONCILIATION (spec §9.6): whether it is clean.
     * Without Paladin or Mock RTGS nothing can be reconciled, which is never clean.
     */
    async reconcile(): Promise<boolean> {
      if (!paladin || !mockRtgs) return false;
      while (running) await running;
      const thisRun = run('RESTART', paladin, mockRtgs);
      running = thisRun.catch(() => undefined).finally(() => (running = undefined));
      return thisRun;
    },
    async stop() {
      await Promise.all([...stops.map((stop) => stop()), running]);
    },
  };
}

interface RunRow {
  id: string;
  organization_id: string;
  trigger: 'RESTART' | 'INTERVAL';
  checkpoint_block: string | null;
  t: string | null;
  s: string | null;
  i_p: string | null;
  r_p: string | null;
  failure: string | null;
  started_at: Date;
  started_at_key: string;
  findings: { organizationId: string; scope: Scope; subject: string | null; class: FindingClass; detail: object; incidentId: string | null }[];
}

const amount = { type: ['string', 'null'], description: 'Raw ledger units (scale 4), decimal string' };
const findingSchema = {
  type: 'object',
  required: ['organizationId', 'scope', 'subject', 'class', 'detail', 'incidentId'],
  properties: {
    organizationId: { type: 'string', description: 'The Organization the finding concerns' },
    scope: { type: 'string', enum: ['RD_SUPPLY', 'RD_MIRROR', 'DFABI_DISTRIBUTION'] },
    subject: { type: ['string', 'null'], description: 'The Conversion Reference that explains the finding, or the Tranche Reference of a distribution' },
    class: { type: 'string', enum: ['EXPECTED', 'OVERDUE', 'UNKNOWN', 'MISMATCH'] },
    detail: { type: 'object', additionalProperties: true },
    incidentId: { type: ['string', 'null'] },
  },
} as const;
const runSchema = {
  type: 'object',
  required: ['id', 'organizationId', 'trigger', 'checkpointBlock', 't', 's', 'iP', 'rP', 'failure', 'startedAt', 'findings'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    organizationId: { type: 'string' },
    trigger: { type: 'string', enum: ['RESTART', 'INTERVAL'] },
    checkpointBlock: { type: ['integer', 'null'], description: 'The Besu block the run read the ledger at' },
    t: { ...amount, description: 'Mock RTGS RD technical account balance' },
    s: { ...amount, description: 'Canonical Noto RD total supply, including locked' },
    iP: { ...amount, description: 'Final Giro debits whose mint is not final and not compensated' },
    rP: { ...amount, description: 'Final burns whose Giro credit is not complete' },
    failure: { type: ['string', 'null'], description: 'Why canonical evidence could not be read' },
    startedAt: { type: 'string', format: 'date-time' },
    findings: { type: 'array', items: findingSchema },
  },
} as const;
const pauseSchema = {
  type: 'object',
  required: ['paused', 'reason', 'incidentId', 'changedAt', 'appliedOnLedger', 'failure'],
  properties: {
    paused: { type: 'boolean' },
    reason: { type: ['string', 'null'] },
    incidentId: { type: ['string', 'null'], description: 'Set automatically on this incident' },
    changedAt: { type: ['string', 'null'], format: 'date-time' },
    appliedOnLedger: { type: 'boolean', description: 'Whether the RD core hook holds this state' },
    failure: { type: ['string', 'null'], description: 'Why applying it to the hook failed last; it is retried' },
  },
} as const;

const toPause = (p: PauseRow | undefined) => ({
  paused: p?.paused ?? false,
  reason: p?.reason ?? null,
  incidentId: p?.incident_id ?? null,
  changedAt: p?.created_at.toISOString() ?? null,
  appliedOnLedger: p ? p.ledger !== null : true,
  failure: p?.failure ?? null,
});

const viewers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.policy-admin'] as const;

/** Reconciliation runs with their findings, newest first, and the conversion pause. BI only. */
export async function reconciliationRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/reconciliation/runs',
    {
      config: { access: viewers },
      schema: { summary: 'RD reconciliation runs and their findings, newest first', querystring: pageQuerySchema, response: { 200: pageSchema(runSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<RunRow>(
          `SELECT r.*, r.t::text AS t, r.s::text AS s, r.i_p::text AS i_p, r.r_p::text AS r_p, r.started_at::text AS started_at_key,
                  COALESCE((SELECT jsonb_agg(jsonb_build_object('organizationId', f.organization_id, 'scope', f.scope, 'subject', f.subject,
                                                                'class', f.class, 'detail', f.detail, 'incidentId', f.incident_id)
                                             ORDER BY f.scope DESC, f.subject)
                              FROM reconciliation_finding f WHERE f.run_id = r.id), '[]') AS findings
             FROM reconciliation_run r
            WHERE $1::timestamptz IS NULL OR (r.started_at, r.id) < ($1::timestamptz, $2::uuid)
            ORDER BY r.started_at DESC, r.id DESC LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(
        rows,
        limit,
        (r) => ({
          id: r.id,
          organizationId: r.organization_id,
          trigger: r.trigger,
          checkpointBlock: r.checkpoint_block === null ? null : Number(r.checkpoint_block),
          t: r.t,
          s: r.s,
          iP: r.i_p,
          rP: r.r_p,
          failure: r.failure,
          startedAt: r.started_at.toISOString(),
          findings: r.findings,
        }),
        (r) => [r.started_at_key, r.id],
      );
    },
  );

  app.get(
    '/v1/rd/conversion-pause',
    { config: { access: viewers }, schema: { summary: 'The RD conversion pause in force', response: { 200: pauseSchema, ...errors } } },
    async () => toPause(await currentPause(pool)),
  );

  app.post<{ Body: { reason: string } }>(
    '/v1/rd/conversion-pause',
    {
      config: { access: ['bi.policy-admin'] },
      schema: {
        summary: 'Set the RD conversion pause (BI Policy Administrator); lifting it needs an approved Instruction',
        body: { type: 'object', required: ['reason'], additionalProperties: false, properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } } },
        response: { 200: pauseSchema, ...errors },
      },
    },
    async (request) => {
      await transaction(pool, async (db) => {
        await db.query('LOCK TABLE conversion_pause IN EXCLUSIVE MODE');
        if ((await currentPause(db))?.paused) throw new Problem(409, 'already-paused', 'RD conversions are already paused');
        await db.query('INSERT INTO conversion_pause (paused, reason, actor_id) VALUES (true, $1, $2)', [request.body.reason, request.user!.id]);
        await audit(db, request, 'set-conversion-pause', 'allowed', 'rd.conversion-pause');
      });
      return toPause(await currentPause(pool));
    },
  );
}
