// Reconciliation in BI's backend (spec §5.4, §9.5, ADR-0007, ADR-0013). Each run, at one Besu checkpoint, evaluates
// T = S + I_p + R_p, reconciles every Asset Instance's hook mirror against canonical Noto (the detection control for a mint
// that bypasses the hook, T7 c, and for a failed `handleDelegateUnlock` callback), each Series' supply against its Awards,
// burns and Redemptions, payment authorizations against the RD hook, and Settlement Attempts against their locks and atoms.
// Findings are EXPECTED, OVERDUE, UNKNOWN or MISMATCH; only an unexplained mismatch raises an incident. An RD mismatch sets
// the dedicated conversion pause, which blocks new RD Issuance and RD Redemption and nothing else; a Series' mirror mismatch
// sets that Series' hook pause. Each pause is applied to its hook from `bi.policy.admin`, retried until it lands, and lifted
// only by an approved Instruction (a BI Policy Administrator may also set the conversion pause). A COMPROMISED instance is
// reconciled for evidence only: its findings raise no pause, never make a run unclean and never reopen it.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { biOrganizationId, ledgerUnitsPerRupiah, type Role } from './config.ts';
import { rdInstance } from './deployments.ts';
import { assertOperable, isCompromised } from './integrity.ts';
import { ledgerWrite } from './ledger-writes.ts';
import type { MockRtgsAdapter } from './mock-rtgs.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import { seriesPolicyChange } from './series-policy.ts';
import type { HookGroup, PaladinAdapter, Supply } from './paladin.ts';
import { changeRdPolicy } from './rd-policy.ts';
import { lockEventsOf } from './redemptions.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { pollLoop } from './poll.ts';
import { transaction } from './db.ts';

type FindingClass = 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
const scopes = ['RD_SUPPLY', 'RD_MIRROR', 'DFABI_DISTRIBUTION', 'DFABI_MIRROR', 'DFABI_SERIES', 'PAYMENT_AUTHORIZATION', 'SETTLEMENT_ATTEMPT', 'TRADE'] as const;
type Scope = (typeof scopes)[number];
const triggers = ['RESTART', 'INTERVAL', 'CHECKPOINT', 'CORRECTION', 'RETIREMENT'] as const;
/** Why a run started: the backend's start, its interval, a Record Date Checkpoint, a mirror correction or a Retirement (spec §9.5, §9.7, §5.11). */
export type Trigger = (typeof triggers)[number];

interface Finding {
  organizationId: string;
  scope: Scope;
  subject: string | null;
  class: FindingClass;
  /** `evidence: true` on a COMPROMISED instance's finding. */
  detail: Record<string, unknown>;
  /** What makes an unexplained difference the same incident run after run; not recorded. */
  key?: string;
}

/** A COMPROMISED instance's finding: evidence only. */
const evidence = (f: Finding) => f.detail.evidence === true;
/** An unexplained mismatch that counts: it raises an incident and makes the run unclean. */
const unexplained = (f: Finding) => f.class === 'MISMATCH' && !evidence(f);
/** How long after it ends a terminal row (attempt, payment) is still reconciled. */
const reconciledFor = 24 * 60 * 60_000;

/** An Asset Instance a run reconciles: every ACTIVE one, and every COMPROMISED one for evidence. */
export interface ReconciledInstance {
  instanceId: string;
  seriesCode: string;
  compromised: boolean;
  group: HookGroup;
  hook: string;
  noto: string;
}

export async function reconciledInstances(db: pg.Pool | pg.PoolClient): Promise<ReconciledInstance[]> {
  const { rows } = await db.query<{ instance_id: string; series_code: string; status: string; group_id: string; group_address: string; hook_address: string; noto_address: string }>(
    `SELECT a.instance_id, a.series_code, a.status, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address
       FROM asset_instance a JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
      WHERE a.status IN ('ACTIVE', 'COMPROMISED') AND a.noto_address IS NOT NULL ORDER BY a.series_code, a.instance_id`,
  );
  return rows.map((r) => ({
    instanceId: r.instance_id,
    seriesCode: r.series_code,
    compromised: r.status === 'COMPROMISED',
    group: { id: r.group_id, address: r.group_address },
    hook: r.hook_address,
    noto: r.noto_address,
  }));
}

interface Evaluation {
  checkpointBlock: number | null;
  /** The RD supply equation's terms: BI's run only. */
  t: bigint | null;
  s: bigint | null;
  iP: bigint | null;
  rP: bigint | null;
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

/** A pause counts until a lift names it; several may be in force at once. */
const inForce = 'paused AND lift_id IS NULL';

/** A Series' newest hook pause in force, or its latest lift when none is. */
export async function currentDfabiPause(db: pg.Pool | pg.PoolClient, seriesCode: string): Promise<PauseRow | undefined> {
  const { rows } = await db.query<PauseRow>(`SELECT * FROM dfabi_pause WHERE series_code = $1 ORDER BY (${inForce}) DESC, created_at DESC LIMIT 1`, [seriesCode]);
  return rows[0];
}

export interface PauseLift {
  reason: string;
  /** The one pause this ends; any other stays in force. */
  pauseId: string;
}

export interface DfabiPauseLift extends PauseLift {
  seriesCode: string;
}

/** Refuses to lift a pause that is not in force, and any pause of a COMPROMISED instance. */
async function checkLift(db: pg.Pool | pg.PoolClient, table: 'conversion_pause' | 'dfabi_pause', pauseId: string, seriesCode: string) {
  await assertOperable(db, seriesCode);
  const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE id = $1 AND ${inForce}${table === 'dfabi_pause' ? ' AND series_code = $2' : ''}`, table === 'dfabi_pause' ? [pauseId, seriesCode] : [pauseId]);
  if (!rows[0]) throw new Problem(409, 'not-paused', 'The pause this lift names is not in force');
}

/** Ends the pause, once: of two lifts of one pause approved together, the second is refused. */
async function endPause(db: pg.PoolClient, table: 'conversion_pause' | 'dfabi_pause', pauseId: string, liftId: string) {
  const { rowCount } = await db.query(`UPDATE ${table} SET lift_id = $2 WHERE id = $1 AND ${inForce}`, [pauseId, liftId]);
  if (!rowCount) throw new Problem(409, 'not-paused', 'The pause this lift names is not in force');
}

export const checkDfabiPauseLift = (db: pg.Pool | pg.PoolClient, lift: DfabiPauseLift) => checkLift(db, 'dfabi_pause', lift.pauseId, lift.seriesCode);

/** Lifts one hook pause of a Series on approval of a `dfabi.pause.lift` Instruction, in its transaction. */
export async function liftDfabiPause(db: pg.PoolClient, { id, payload }: { id: string; payload: DfabiPauseLift }) {
  await checkDfabiPauseLift(db, payload);
  const { rows } = await db.query<{ id: string }>('INSERT INTO dfabi_pause (series_code, paused, reason, instruction_id) VALUES ($1, false, $2, $3) RETURNING id', [payload.seriesCode, payload.reason, id]);
  await endPause(db, 'dfabi_pause', payload.pauseId, rows[0]!.id);
}

/** Taken exclusively by a run while it reads, and shared by every RD conversion step: no step moves money mid-read. */
export const conversionsLock = 'rd-conversions';

/** The newest conversion pause in force, or the latest lift when none is. */
export async function currentPause(db: pg.Pool | pg.PoolClient): Promise<PauseRow | undefined> {
  const { rows } = await db.query<PauseRow>(`SELECT * FROM conversion_pause ORDER BY (${inForce}) DESC, created_at DESC LIMIT 1`);
  return rows[0];
}

export const checkPauseLift = (db: pg.Pool | pg.PoolClient, lift: PauseLift) => checkLift(db, 'conversion_pause', lift.pauseId, 'RD');

/** Lifts one conversion pause on approval of an `rd.conversion-pause.lift` Instruction, in its transaction. */
export async function liftConversionPause(db: pg.PoolClient, { id, payload }: { id: string; payload: PauseLift }) {
  await checkPauseLift(db, payload);
  const { rows } = await db.query<{ id: string }>('INSERT INTO conversion_pause (paused, reason, instruction_id) VALUES (false, $1, $2) RETURNING id', [payload.reason, id]);
  await endPause(db, 'conversion_pause', payload.pauseId, rows[0]!.id);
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
  /** A bank's run (D4): its own trades and Settlement Attempts against the lock and atom state on its node; no supply, no pause. */
  const bank = organizationId !== biOrganizationId;
  async function evaluateBank(paladin: PaladinAdapter): Promise<Evaluation> {
    const health = await paladin.health();
    const findings = [...(await attempts(paladin)), ...(await trades(paladin))];
    return { checkpointBlock: health.ok ? health.blockHeight : null, t: null, s: null, iP: null, rP: null, findings };
  }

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
       SELECT e.funding->>'conversionReference', $1::text, e.total::text, e.payment_status, e.created_at,
              EXISTS (SELECT 1 FROM settlement_attempt a JOIN ledger_event l ON l.transaction_hash = a.transactions->'mint'->>'transactionHash'
                       WHERE a.operation_type = 'rd.coupon-funding' AND a.business_reference = e.funding->>'conversionReference'),
              -- The latest attempt: an override retries a held funding under a new one.
              coalesce((SELECT a.status = 'FAILED' FROM settlement_attempt a WHERE a.operation_type = 'rd.coupon-funding' AND a.business_reference = e.funding->>'conversionReference'
                         ORDER BY a.attempt_number DESC LIMIT 1), false)
         FROM coupon_event e
        WHERE e.payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING')
        ORDER BY created_at`,
      [organizationId],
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

    // A final burn's mirror callback runs after the burn: within the conversion settlement time limit it may lag. A mint in
    // flight never explains a Noto ↔ mirror difference: a hooked mint moves both in one transition (N2).
    const recentBurns = redemptions.filter((c) => c.burn_final && now().getTime() - c.created_at.getTime() <= settlementLimitMs).map((c) => BigInt(c.amount));
    const rdExplains = (lag: bigint) => lag > 0n && someSumTo(recentBurns, lag);
    const instances = await reconciledInstances(pool);
    findings.push(...(await mirrors(paladin, instances, rdExplains, rd ? supply : undefined)));
    if (custodian) findings.push(...(await distributions(paladin, custodian)), ...(await series(paladin, custodian, instances)));
    if (rd) findings.push(...(await authorizations(paladin, rd)));
    findings.push(...(await attempts(paladin)));
    return { checkpointBlock: health.ok ? health.blockHeight : null, t, s, iP, rP, findings };
  }

  /**
   * Each Asset Instance's hook mirror against canonical Noto (spec §9.5 item 2), with the locks the mirror still holds as
   * delegated that Noto has already ended: callbacks not applied. One first seen within the conversion settlement time
   * limit may still land (a pending callback is no mismatch); after it, the callback failed, which is final (§9.7).
   */
  async function mirrors(paladin: PaladinAdapter, instances: ReconciledInstance[], rdExplains: (lag: bigint) => boolean, rdSupply?: Supply): Promise<Finding[]> {
    const findings: Finding[] = [];
    for (const i of instances) {
      const rd = i.seriesCode === 'RD';
      const supply = rd && rdSupply ? rdSupply : await paladin.notoSupply(i.noto);
      const owners = Object.keys(supply.balances).sort();
      const mirror = await paladin.hookMirror(i.group, i.hook, owners);
      const unapplied: string[] = [];
      for (const lockId of await paladin.delegatedLocks(i.group, i.hook)) if (!(await paladin.notoLock(i.noto, lockId)).active) unapplied.push(lockId);
      const differing = owners.filter((o) => mirror.balances[o] !== supply.balances[o]).map((o) => ({ owner: o, canonical: supply.balances[o], mirror: mirror.balances[o] }));
      if (mirror.totalSupply === supply.total && differing.length === 0 && unapplied.length === 0) continue;
      const lag = BigInt(mirror.totalSupply) - BigInt(supply.total);
      // Noto and the mirror move together, but are read one after the other: if Noto moved since its read (a DvP leg
      // settling mid-run), the mirror read may show the newer state. The next run reads both again.
      const again = await paladin.notoSupply(i.noto);
      const moved = again.total !== supply.total || owners.some((o) => again.balances[o] !== supply.balances[o]) || Object.keys(again.balances).length !== owners.length;
      const pending = unapplied.length > 0 && (await callbacksPending(unapplied));
      findings.push({
        organizationId,
        scope: rd ? 'RD_MIRROR' : 'DFABI_MIRROR',
        subject: i.seriesCode,
        class: moved || pending || (rd && rdExplains(lag)) ? 'UNKNOWN' : 'MISMATCH',
        detail: { instanceId: i.instanceId, canonical: supply.total, mirror: mirror.totalSupply, owners: differing, unappliedUnlocks: unapplied, ...(i.compromised && { evidence: true }) },
        key: `${-lag}|${[...unapplied].sort().join(',')}`,
      });
    }
    return findings;
  }

  /** Whether every one of these unapplied unlocks was first seen within the conversion settlement time limit. */
  async function callbacksPending(lockIds: string[]) {
    const { rows } = await pool.query<{ first: Date | null }>(
      `SELECT min(r.started_at) AS first FROM reconciliation_finding f JOIN reconciliation_run r ON r.id = f.run_id WHERE f.detail->'unappliedUnlocks' ?| $1`,
      [lockIds],
    );
    const first = rows[0]?.first;
    return !first || now().getTime() - first.getTime() <= settlementLimitMs;
  }

  /**
   * Each Series against its own records (spec §5.6, §5.10, AC-07.3): canonical supply S = minted − burned inventory −
   * redeemed, and circulating supply S − issuer inventory = Nominal of finalized Awards − redeemed. Secondary trades move
   * holdings between banks and change neither. Anything still settling makes a difference UNKNOWN.
   */
  async function series(paladin: PaladinAdapter, custodian: string, instances: ReconciledInstance[]): Promise<Finding[]> {
    const dfabi = instances.filter((i) => i.seriesCode !== 'RD');
    if (!dfabi.length) return [];
    const holder = (await paladin.resolveSigningIdentity(custodian)).toLowerCase();
    const findings: Finding[] = [];
    for (const i of dfabi) {
      const { rows } = await pool.query<{ minted: string; burned: string; settled: string; redeemed: string; settling: boolean }>(
        `SELECT (SELECT coalesce(sum(m.amount), 0) * 10000 FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id
                  WHERE t.asset_instance_id = a.id AND m.status = 'APPROVED' AND m.minted IS NOT NULL)::text AS minted,
                (SELECT coalesce(sum(b.amount), 0) * 10000 FROM inventory_burn b JOIN tranche t ON t.id = b.tranche_id
                  WHERE t.asset_instance_id = a.id AND b.burned IS NOT NULL)::text AS burned,
                (SELECT coalesce(sum(w.nominal), 0) * 10000 FROM primary_award w JOIN tranche t ON t.tranche_reference = w.tranche_reference
                  WHERE t.asset_instance_id = a.id AND w.status IN ('LEDGER_SETTLED', 'SETTLED'))::text AS settled,
                (SELECT coalesce(sum(r.nominal), 0) FROM redemption r WHERE lower(r.instance_id) = lower(a.instance_id) AND r.status IN ('LEDGER_SETTLED', 'SETTLED'))::text AS redeemed,
                EXISTS (SELECT 1 FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id WHERE t.asset_instance_id = a.id AND m.status = 'APPROVED' AND m.minted IS NULL)
                 OR EXISTS (SELECT 1 FROM inventory_burn b JOIN tranche t ON t.id = b.tranche_id WHERE t.asset_instance_id = a.id AND b.status = 'APPROVED' AND b.burned IS NULL)
                 OR EXISTS (SELECT 1 FROM primary_award w JOIN tranche t ON t.tranche_reference = w.tranche_reference
                             WHERE t.asset_instance_id = a.id AND w.status IN ('DELEGATED', 'EXECUTING', 'CANCELLING', 'RECOVERY_PENDING'))
                 OR EXISTS (SELECT 1 FROM redemption r WHERE lower(r.instance_id) = lower(a.instance_id) AND r.status IN ('DELEGATING', 'DELEGATED', 'EXECUTING', 'RECOVERY_PENDING')) AS settling
           FROM asset_instance a WHERE a.instance_id = $1`,
        [i.instanceId],
      );
      const r = rows[0]!;
      const supply = await paladin.notoSupply(i.noto);
      const s = BigInt(supply.total);
      const inventory = BigInt(Object.entries(supply.balances).find(([owner]) => owner.toLowerCase() === holder)?.[1] ?? '0');
      const [minted, burned, settled, redeemed] = [BigInt(r.minted), BigInt(r.burned), BigInt(r.settled), BigInt(r.redeemed)];
      if (s === minted - burned - redeemed && s - inventory === settled - redeemed) continue;
      findings.push({
        organizationId,
        scope: 'DFABI_SERIES',
        subject: i.seriesCode,
        class: r.settling ? 'UNKNOWN' : 'MISMATCH',
        detail: {
          instanceId: i.instanceId,
          supply: String(s),
          minted: r.minted,
          burned: r.burned,
          redeemed: r.redeemed,
          inventory: String(inventory),
          circulating: String(s - inventory),
          settled: r.settled,
          ...(i.compromised && { evidence: true }),
        },
        key: `${s}|${inventory}`,
      });
    }
    return findings;
  }

  /**
   * Payment authorizations against the RD hook (spec §9.5 item 4): each Redemption's recorded authorization status, and
   * each paid Entitlement's COUPON authorization, which the payment consumed. A difference within the conversion settlement
   * time limit of the row's last change may be a callback still landing.
   */
  async function authorizations(paladin: PaladinAdapter, rd: { group: HookGroup; hook: string }): Promise<Finding[]> {
    const since = new Date(now().getTime() - reconciledFor);
    // A paid Entitlement's authorization is consumed by the payment's own transaction: it never lags (no change time).
    const { rows } = await pool.query<{ id: string; recorded: string; expected: string | null; changed_at: Date | null }>(
      `SELECT entitlement_id AS id, authorization_status AS recorded, CASE WHEN status = 'SETTLED' THEN 'CONSUMED' END AS expected, updated_at AS changed_at
         FROM redemption WHERE authorization_status IS NOT NULL AND (status <> 'SETTLED' OR updated_at > $1)
       UNION ALL
       SELECT e.entitlement_id, e.status, 'CONSUMED', NULL
         FROM entitlement e JOIN coupon_event c ON c.id = e.coupon_event_id WHERE e.status = 'PAID' AND c.payment_status IS DISTINCT FROM 'CLOSED'`,
      [since],
    );
    const findings: Finding[] = [];
    for (const r of rows) {
      const { status } = await paladin.paymentAuthorization(rd.group, rd.hook, r.id);
      const expected = r.expected ?? r.recorded;
      if (status === expected) continue;
      const recent = !!r.changed_at && now().getTime() - r.changed_at.getTime() <= settlementLimitMs;
      findings.push({ organizationId, scope: 'PAYMENT_AUTHORIZATION', subject: r.id, class: recent ? 'UNKNOWN' : 'MISMATCH', detail: { recorded: r.recorded, ledger: status }, key: status });
    }
    return findings;
  }

  /**
   * BI's Settlement Attempts against their locks and atoms on the ledger (spec §9.5 item 5): a settled attempt leaves no
   * active lock and an executed atom; a cancelled one never an executed atom; an open one past its deadline and grace period
   * with a lock or atom still open is OVERDUE (the Recovery Engine recovers it).
   */
  async function attempts(paladin: PaladinAdapter): Promise<Finding[]> {
    const { rows } = await pool.query<{ id: string; operation_type: string; business_reference: string; status: string; locks: { noto: string; lockId: string }[]; atom: { address: string } | null; deadline: Date; policy: { recoveryGracePeriodMs?: number }; updated_at: Date }>(
      `SELECT id, operation_type, business_reference, status, locks, atom, deadline, policy, updated_at FROM settlement_attempt
        WHERE ((status IN ('PENDING', 'UNKNOWN') AND deadline < $1) OR (status IN ('SETTLED', 'CANCELLED') AND updated_at > $2))
          AND (jsonb_array_length(locks) > 0 OR atom IS NOT NULL)`,
      [now(), new Date(now().getTime() - reconciledFor)],
    );
    const findings: Finding[] = [];
    for (const a of rows) {
      const open: string[] = [];
      for (const lock of a.locks) if ((await paladin.notoLock(lock.noto, lock.lockId)).active) open.push(lock.lockId);
      const atom = a.atom ? (await paladin.atom(a.atom.address)).status : null;
      const detail = { operationType: a.operation_type, reference: a.business_reference, status: a.status, activeLocks: open, atom };
      const recent = now().getTime() - a.updated_at.getTime() <= settlementLimitMs;
      let found: FindingClass | null = null;
      if (a.status === 'PENDING' || a.status === 'UNKNOWN') {
        const overdue = now().getTime() > a.deadline.getTime() + (a.policy.recoveryGracePeriodMs ?? 0);
        if (overdue && (open.length > 0 || atom === 'PENDING')) found = 'OVERDUE';
      } else if (a.status === 'SETTLED' && (open.length > 0 || (atom !== null && atom !== 'EXECUTED'))) found = recent ? 'UNKNOWN' : 'MISMATCH';
      else if (a.status === 'CANCELLED' && (atom === 'EXECUTED' || open.length > 0)) found = atom === 'EXECUTED' || !recent ? 'MISMATCH' : 'UNKNOWN';
      if (found) findings.push({ organizationId, scope: 'SETTLEMENT_ATTEMPT', subject: a.id, class: found, detail, key: `${atom}|${open.join(',')}` });
    }
    return findings;
  }

  /**
   * The bank's own Primary Awards and DvP trades against their atom (spec §9.5 item 3): a settled one whose atom did not
   * execute, or an ended one whose atom did. Within the conversion settlement time limit a step may still be on its way.
   */
  async function trades(paladin: PaladinAdapter): Promise<Finding[]> {
    const { rows } = await pool.query<{ subject: string; status: string; atom: string; updated_at: Date }>(
      `SELECT trade_id::text AS subject, status, atom, updated_at FROM secondary_trade
        WHERE atom IS NOT NULL AND status IN ('LEDGER_SETTLED', 'SETTLED', 'CANCELLED', 'FAILED') AND updated_at > $1
       UNION ALL
       SELECT award_reference, status, atom, updated_at FROM primary_award
        WHERE atom IS NOT NULL AND status IN ('LEDGER_SETTLED', 'SETTLED', 'CANCELLED', 'FAILED') AND updated_at > $1`,
      [new Date(now().getTime() - reconciledFor)],
    );
    const findings: Finding[] = [];
    for (const r of rows) {
      const atom = (await paladin.atom(r.atom)).status;
      const settled = r.status === 'LEDGER_SETTLED' || r.status === 'SETTLED';
      if (settled === (atom === 'EXECUTED')) continue;
      const recent = now().getTime() - r.updated_at.getTime() <= settlementLimitMs;
      findings.push({ organizationId, scope: 'TRADE', subject: r.subject, class: recent ? 'UNKNOWN' : 'MISMATCH', detail: { status: r.status, atom }, key: `${r.status}|${atom}` });
    }
    return findings;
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
      if (m * ledgerUnitsPerRupiah === (ns + nb) * ledgerUnitsPerRupiah + held) continue;
      // A burn sent but not yet seen final, or an atom whose finality BI has not read yet: the evidence is not in.
      const explainable = r.executing || (r.burning !== null && held === 0n && m === ns + BigInt(r.burning));
      findings.push({
        organizationId,
        scope: 'DFABI_DISTRIBUTION',
        subject: r.tranche_reference,
        class: explainable ? 'UNKNOWN' : 'MISMATCH',
        detail: { minted: r.minted, settled: r.settled, burned: r.burned, inventory: (held / ledgerUnitsPerRupiah).toString(), inventoryRaw: held.toString() },
        key: held.toString(),
      });
    }
    return findings;
  }

  /**
   * Records a run and its findings. An unexplained mismatch raises an incident; a new RD incident sets the conversion pause,
   * a new incident on a Series' mirror sets that Series' hook pause. Evidence of a COMPROMISED instance raises an incident
   * of its own and no pause.
   */
  async function record(trigger: Trigger, startedAt: Date, evaluation: Evaluation | { failure: string }): Promise<string> {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const values = 'failure' in evaluation ? null : evaluation;
      const { rows } = await db.query<{ id: string }>(
        'INSERT INTO reconciliation_run (organization_id, trigger, started_at, checkpoint_block, t, s, i_p, r_p, failure) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id',
        [organizationId, trigger, startedAt, values?.checkpointBlock ?? null, values?.t ?? null, values?.s ?? null, values?.iP ?? null, values?.rP ?? null, 'failure' in evaluation ? evaluation.failure : null],
      );
      const runId = rows[0]!.id;
      const findings = values?.findings ?? [{ organizationId, scope: bank ? ('SETTLEMENT_ATTEMPT' as const) : ('RD_SUPPLY' as const), subject: null, class: 'UNKNOWN' as const, detail: {} }];

      const mismatches = findings.filter((f) => unexplained(f) && (f.scope === 'RD_SUPPLY' || f.scope === 'RD_MIRROR'));
      let incidentId: string | null = null;
      if (mismatches.length > 0) {
        // One incident per difference until the lift of an incident's pause: after it, the same difference is a new incident
        // that pauses again.
        const lift = (
          await db.query<{ id: string }>('SELECT l.id FROM conversion_pause p JOIN conversion_pause l ON l.id = p.lift_id WHERE p.incident_id IS NOT NULL ORDER BY l.created_at DESC LIMIT 1')
        ).rows[0];
        const key = [
          `since:${lift?.id ?? 'start'}`,
          ...mismatches.map((f) => `${f.scope}:${f.scope === 'RD_SUPPLY' ? f.detail.difference : BigInt(f.detail.canonical as string) - BigInt(f.detail.mirror as string)}`),
        ].join('|');
        const raised = await db.query<{ id: string }>(
          `INSERT INTO incident (kind, key, detail) VALUES ('rd-supply-mismatch', $1, $2) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO NOTHING RETURNING id`,
          [key, { findings: mismatches }],
        );
        if (raised.rows[0]) {
          incidentId = raised.rows[0].id;
          await db.query('INSERT INTO conversion_pause (paused, reason, incident_id) VALUES (true, $1, $2)', ['Unexplained RD supply difference', incidentId]);
          log.error({ alert: 'rd-supply-mismatch', incidentId }, 'Unexplained RD supply difference: incident raised, RD conversions paused');
        } else {
          incidentId = (await db.query<{ id: string }>(`SELECT id FROM incident WHERE kind = 'rd-supply-mismatch' AND key = $1 AND status <> 'RESOLVED'`, [key])).rows[0]!.id;
        }
      }
      if (findings.some((f) => f.class === 'OVERDUE')) log.warn({ alert: 'rd-conversion-overdue' }, 'An RD conversion is past the conversion settlement time limit');
      for (const f of findings) {
        let incident = f.class === 'MISMATCH' ? incidentId : null;
        if (f.class === 'MISMATCH' && !mismatches.includes(f)) {
          // An incident of its own, never the RD conversion pause: none of these moves RD supply.
          const kind = evidence(f) ? 'compromised-instance-evidence' : `${f.scope.toLowerCase().replaceAll('_', '-')}-mismatch`;
          let key = `${f.scope}:${f.subject}:${f.key ?? ''}`;
          if (f.scope === 'DFABI_MIRROR' && !evidence(f)) {
            // As for RD: one incident per difference until the lift of an incident's pause of the Series.
            const lift = (
              await db.query<{ id: string }>(
                'SELECT l.id FROM dfabi_pause p JOIN dfabi_pause l ON l.id = p.lift_id WHERE p.series_code = $1 AND p.incident_id IS NOT NULL ORDER BY l.created_at DESC LIMIT 1',
                [f.subject],
              )
            ).rows[0];
            key = `since:${lift?.id ?? 'start'}|${key}`;
          }
          const raised = await db.query<{ id: string }>(`INSERT INTO incident (kind, key, detail) VALUES ($1, $2, $3) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO NOTHING RETURNING id`, [kind, key, { finding: f }]);
          incident = raised.rows[0]?.id ?? (await db.query<{ id: string }>(`SELECT id FROM incident WHERE kind = $1 AND key = $2 AND status <> 'RESOLVED'`, [kind, key])).rows[0]!.id;
          if (raised.rows[0] && f.scope === 'DFABI_MIRROR' && !evidence(f)) {
            await db.query('INSERT INTO dfabi_pause (series_code, paused, reason, incident_id) VALUES ($1, true, $2, $3)', [f.subject, 'Unexplained mirror difference', incident]);
          }
          if (raised.rows[0]) log.error({ alert: kind, incidentId: incident, scope: f.scope, subject: f.subject }, 'Unexplained reconciliation mismatch: incident raised');
        }
        await db.query(
          'INSERT INTO reconciliation_finding (run_id, organization_id, scope, subject, class, detail, incident_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [runId, f.organizationId, f.scope, f.subject, f.class, f.detail, incident],
        );
      }
      await db.query('COMMIT');
      return runId;
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
  }

  /**
   * Runs, records, and says whether the run is clean: it read the ledger and found no unexplained mismatch (evidence of a
   * COMPROMISED instance never makes it unclean, and never reopens that instance).
   */
  async function run(trigger: Trigger, paladin: PaladinAdapter, mockRtgs?: MockRtgsAdapter): Promise<{ clean: boolean; runId: string }> {
    let evaluation: Evaluation | { failure: string };
    let startedAt: Date;
    const client = await pool.connect();
    try {
      // Stamped before the evaluation reads anything, the clock included: a run started is never dated after what it saw.
      const { rows } = await client.query<{ started_at: Date }>('SELECT pg_advisory_lock(hashtext($1)), now() AS started_at', [conversionsLock]);
      startedAt = rows[0]!.started_at;
      try {
        evaluation = mockRtgs && !bank ? await evaluate(paladin, mockRtgs) : await evaluateBank(paladin);
      } catch (err) {
        evaluation = { failure: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [conversionsLock]);
      }
    } finally {
      client.release();
    }
    const runId = await record(trigger, startedAt, evaluation);
    return { clean: !('failure' in evaluation) && !evaluation.findings.some(unexplained), runId };
  }

  /**
   * The changes the hooks still have to take: each pause in force, and the latest lift once no pause is. A lift of one
   * pause of several changes nothing on the hook.
   */
  const unapplied = async <T extends PauseRow>(table: 'conversion_pause' | 'dfabi_pause') => {
    const sameSeries = table === 'dfabi_pause' ? 'AND o.series_code = p.series_code' : '';
    return (
      await pool.query<T>(
        `SELECT * FROM ${table} p
          WHERE ledger IS NULL AND CASE WHEN paused THEN lift_id IS NULL
                ELSE NOT EXISTS (SELECT 1 FROM ${table} o WHERE (o.paused AND o.lift_id IS NULL OR NOT o.paused AND o.created_at > p.created_at) ${sameSeries}) END
          ORDER BY created_at`,
      )
    ).rows;
  };

  /** Applies the conversion pauses to the hook as the next RD policy version (spec §6.2), once per change; retried until it lands. */
  async function applyPauses(paladin: PaladinAdapter) {
    if (!(await rdInstance(pool))) return;
    for (const pause of await unapplied('conversion_pause')) {
      try {
        // Each try is a policy version with a key of its own.
        const applied = await ledgerWrite(pool, `conversion-pause/${pause.id}`, () => changeRdPolicy(pool, paladin, { change: 'conversion-pause', paused: pause.paused }, null), { safety: pause.paused });
        await pool.query('UPDATE conversion_pause SET ledger = $2, failure = NULL WHERE id = $1', [pause.id, { transactionHash: applied.transactionHash, policyVersion: applied.version }]);
      } catch (err) {
        await pool.query('UPDATE conversion_pause SET failure = $2 WHERE id = $1', [pause.id, (err instanceof Error ? err.message : String(err)).slice(0, 500)]);
        log.warn({ errorCategory: 'conversion-pause-not-applied' }, 'The conversion pause did not reach the hook; it is retried');
      }
    }
  }

  /**
   * Applies the Series' hook pauses to their DFABI core hooks, once per change; retried until they land. A COMPROMISED
   * instance is left out: integrity monitoring pauses it, and nothing opens it again.
   */
  async function applyDfabiPauses(paladin: PaladinAdapter) {
    const instances = await reconciledInstances(pool);
    for (const p of await unapplied<PauseRow & { series_code: string }>('dfabi_pause')) {
      const instance = instances.find((i) => i.seriesCode === p.series_code && !i.compromised);
      if (!instance) continue;
      // Asked under the hook's lock: an instance found COMPROMISED meanwhile keeps its pause.
      const operable = async () => {
        if (!p.paused && (await isCompromised(pool, instance.noto))) throw new Error('the Asset Instance is COMPROMISED; its pause stays');
      };
      try {
        const receipt = await ledgerWrite(
          pool,
          `dfabi-pause/${p.id}`,
          (key) => seriesPolicyChange(pool, paladin, key, instance, 'setPaused', [p.paused], operable),
          { safety: p.paused },
        );
        await pool.query('UPDATE dfabi_pause SET ledger = $2, failure = NULL WHERE id = $1', [p.id, { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber }]);
      } catch (err) {
        await pool.query('UPDATE dfabi_pause SET failure = $2 WHERE id = $1', [p.id, (err instanceof Error ? err.message : String(err)).slice(0, 500)]);
        log.warn({ errorCategory: 'dfabi-pause-not-applied' }, "A Series' hook pause did not reach the hook; it is retried");
      }
    }
  }

  let running: Promise<unknown> | undefined;
  const stops: (() => Promise<void>)[] = [];
  const guarded = (trigger: Trigger) => {
    if (running || !paladin || (!bank && !mockRtgs)) return;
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
        pollLoop(
          async () => {
            if (!paladin || bank) return;
            await applyPauses(paladin);
            await applyDfabiPauses(paladin);
          },
          pollMs,
          warn('Pause run failed'),
        ),
      );
    },
    /**
     * A run now, after any run in progress: for the startup barrier's STATE_RECONCILIATION (spec §9.6), before a Checkpoint
     * and after a mirror correction. Whether it is clean, and the run. Without Paladin or Mock RTGS nothing can be
     * reconciled, which is never clean.
     */
    async reconcile(trigger: Trigger = 'RESTART'): Promise<{ clean: boolean; runId: string | null }> {
      if (!paladin || (!bank && !mockRtgs)) return { clean: false, runId: null };
      while (running) await running;
      const thisRun = run(trigger, paladin, mockRtgs);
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
  trigger: Trigger;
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
    scope: { type: 'string', enum: scopes },
    subject: {
      type: ['string', 'null'],
      description: 'The Conversion Reference that explains the finding; the Tranche Reference of a distribution; the Series code of a mirror or Series finding; the authorization id; the Settlement Attempt id',
    },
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
    trigger: { type: 'string', enum: triggers },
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
  required: ['id', 'paused', 'reason', 'incidentId', 'changedAt', 'appliedOnLedger', 'failure'],
  properties: {
    id: { type: ['string', 'null'], format: 'uuid', description: 'What a lift of this pause names' },
    paused: { type: 'boolean' },
    reason: { type: ['string', 'null'] },
    incidentId: { type: ['string', 'null'], description: 'Set automatically on this incident' },
    changedAt: { type: ['string', 'null'], format: 'date-time' },
    appliedOnLedger: { type: 'boolean', description: 'Whether the RD core hook holds this state' },
    failure: { type: ['string', 'null'], description: 'Why applying it to the hook failed last; it is retried' },
  },
} as const;

const pauseInForceSchema = { ...pauseSchema, required: [...pauseSchema.required, 'seriesCode'], properties: { ...pauseSchema.properties, seriesCode: { type: 'string' } } } as const;
const conversionPauseSchema = {
  ...pauseSchema,
  required: [...pauseSchema.required, 'inForce'],
  properties: { ...pauseSchema.properties, inForce: { type: 'array', items: pauseInForceSchema, description: 'Every pause in force, newest first; conversions open once each is lifted' } },
} as const;

const toPause = (p: PauseRow | undefined) => ({
  id: p?.id ?? null,
  paused: p?.paused ?? false,
  reason: p?.reason ?? null,
  incidentId: p?.incident_id ?? null,
  changedAt: p?.created_at.toISOString() ?? null,
  appliedOnLedger: p ? p.ledger !== null : true,
  failure: p?.failure ?? null,
});

const viewers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.policy-admin'] as const;
const bankViewers = ['bank.operator', 'bank.approver', 'bank.viewer'] as const;

/**
 * A finding as each reader may see it (spec §8.4): the BI Supervisor sees every differing owner (its reads are audited);
 * a BI Operator or Approver sees the Asset Instance totals, with only the count of differing owners; the BI Policy
 * Administrator sees no detail at all.
 */
function findingFor(roles: readonly string[], finding: RunRow['findings'][number]) {
  if (roles.includes('bi.supervisor')) return finding;
  if (!roles.includes('bi.operator') && !roles.includes('bi.approver')) return { ...finding, detail: {} };
  const { owners, ...totals } = finding.detail as { owners?: unknown[] };
  return owners ? { ...finding, detail: { ...totals, ownersDiffering: owners.length } } : finding;
}

/** Reconciliation runs with their findings, newest first, on every Organization; the conversion pause, BI only. */
export async function reconciliationRoutes(app: FastifyInstance, { pool, role = 'bi' }: { pool: pg.Pool; role?: Role }) {
  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/reconciliation/runs',
    {
      // A bank's Recovery Console shows its own runs (§9.8): its trades and Settlement Attempts only.
      config: { access: role === 'bi' ? viewers : bankViewers },
      schema: { summary: "This Organization's reconciliation runs and their findings, newest first", querystring: pageQuerySchema, response: { 200: pageSchema(runSchema), ...errors } },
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
          // A bank's findings are of its own trades and Settlement Attempts: its Business Roles see them whole.
          findings: role === 'bi' ? r.findings.map((f) => findingFor(request.user!.roles, f)) : r.findings,
        }),
        (r) => [r.started_at_key, r.id],
      );
    },
  );

  if (role !== 'bi') return;
  app.get(
    '/v1/rd/conversion-pause',
    { config: { access: viewers }, schema: { summary: 'The newest RD conversion pause in force, or the latest lift when none is', response: { 200: conversionPauseSchema, ...errors } } },
    async () => ({
      ...toPause(await currentPause(pool)),
      inForce: (await pool.query<PauseRow>(`SELECT * FROM conversion_pause WHERE ${inForce} ORDER BY created_at DESC`)).rows.map((p) => ({ ...toPause(p), seriesCode: 'RD' })),
    }),
  );

  app.get(
    '/v1/dfabi/pauses',
    { config: { access: viewers }, schema: { summary: "The Series' hook pauses in force, newest first; a Series opens once every one is lifted", response: { 200: { type: 'array', items: pauseInForceSchema }, ...errors } } },
    async () =>
      (await pool.query<PauseRow & { series_code: string }>(`SELECT * FROM dfabi_pause WHERE ${inForce} ORDER BY created_at DESC`)).rows.map((p) => ({ ...toPause(p), seriesCode: p.series_code })),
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
        // An incident's pause in force never stands in for this one: its lift would open what is paused here.
        const { rowCount } = await db.query(`SELECT 1 FROM conversion_pause WHERE ${inForce} AND actor_id IS NOT NULL`);
        if (rowCount) throw new Problem(409, 'already-paused', 'A BI Policy Administrator already paused RD conversions');
        await db.query('INSERT INTO conversion_pause (paused, reason, actor_id) VALUES (true, $1, $2)', [request.body.reason, request.user!.id]);
        await audit(db, request, 'set-conversion-pause', 'allowed', 'rd.conversion-pause');
      });
      return toPause(await currentPause(pool));
    },
  );
}
