// Primary Award (spec §5.6, ADR-0008): one atomic DvP per approved Award, between BI's Custodian Wallet and the winning bank.
// It runs as a Settlement Attempt on both sides, through each Recovery Engine's `dfabi.primary-award` handler.
//
// - Inventory: once a Tranche's mint authorization is approved, `bi.dfabi.minter` mints its total to `bi.custodian`, once
//   per Tranche Reference (the hook refuses anything else). The mint is final when its Noto Transfer is in a confirmed
//   block; only then does BI take the Tranche's approved Awards from Mock D-ETP as settlement instructions (AWARDED).
// - BI locks the Award's Nominal in `bi.custodian` and prepares it to `<bank>.dfabi.holding`, then sends the signed
//   award.notification (NOTIFIED). The bank checks the Award against its own bid and the Award commitment, and the prepared
//   DFABI outputs addressed to it on its own node, then locks its RD settlement amount and prepares it to `bi.rd.treasury`
//   (PREPARING → PREPARED), and returns the prepared settlement reference (award.prepared). BI checks the RD leg on its own
//   node (PREPARING → PREPARED), creates the atom (settlement guard, DFABI spendLock, RD spendLock; both parties' per-atom
//   identities execute and cancel), verifies it and sends its address (award.atom). Each party verifies the atom on its
//   own node, then delegates its own lock (DELEGATING). Once both delegations are on the ledger (DELEGATED), BI executes
//   (EXECUTING). The atom final on Besu is LEDGER_SETTLED; SETTLED once each side reads the legs' canonical state.
// - BI holds an Award until its settlement date (WIB); D_trade runs from when settlement starts.
// - Past D_trade nothing goes forward; past its grace period each side's Recovery Engine returns its own lock (cancelling
//   the atom if any leg was delegated) and the Award ends CANCELLED.
// - The bank may refuse (its checks fail) or its Operator cancel (T16-B) before the atom is final: it sends award.refused
//   and the Award is CANCELLING on both sides, each Recovery Engine returning its own locks at once by canonical state.
//   An Award ends CANCELLED (FAILED: refused before the bank settled anything) only once every lock of either leg is
//   released, and never once its atom is final (AC-07.3): a final atom settles it whatever was asked.
import { randomBytes } from 'node:crypto';
import { hexlify, id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { atomSigningIdentity, verifyAtom } from './atoms.ts';
import type { Envelope } from './business-message.ts';
import { versionInEffect, wibDate } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { awardCommitment } from './commitments.ts';
import { biOrganizationId, ledgerUnitsPerRupiah, type OrganizationConfig } from './config.ts';
import { transaction } from './db.ts';
import { dfabiSigningIdentities, rdInstance } from './deployments.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { enqueueMessage, markSettlementFinalized, type Messaging } from './messaging.ts';
import { priceFromYield, settlementAmount } from '@rd-v2/convention';
import type { Convention, MockDetpAdapter, PricingMethod } from './mock-detp.ts';
import type { BesuAdapter } from './besu.ts';
import type { HookGroup, PaladinAdapter, PreparedLock } from './paladin.ts';
import { audit, refuse } from './audit.ts';
import { burnInventory } from './inventory-burns.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { Attempt, RecoveryEngine } from './recovery.ts';

export const awardStatuses = [
  'AWARDED',
  'NOTIFIED',
  'PREPARING',
  'PREPARED',
  'DELEGATING',
  'DELEGATED',
  'EXECUTING',
  'LEDGER_SETTLED',
  'SETTLED',
  'CANCELLING',
  'RECOVERY_PENDING',
  'CANCELLED',
  'FAILED',
] as const;
export type AwardStatus = (typeof awardStatuses)[number];
const finalStatuses: AwardStatus[] = ['SETTLED', 'CANCELLED', 'FAILED'];
const finalList = finalStatuses.map((s) => `'${s}'`).join(', ');
/** Before the atom is final: what recovery may still end without a settlement. */
const recoverable: AwardStatus[] = ['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING'];
/** What a refusal or a cancellation may still stop: never once the atom is final (LEDGER_SETTLED). */
const cancellable: AwardStatus[] = ['AWARDED', ...recoverable, 'RECOVERY_PENDING'];
const cancellableList = cancellable.map((s) => `'${s}'`).join(', ');

const operationType = 'dfabi.primary-award';
/** The default atom deadline D_trade (spec §6.2). */
export const defaultAtomDeadlineMs = 30 * 60_000;

type Leg = Omit<PreparedLock, 'receipt'>;

/** What a bank keeps of an auction.announcement that its Award is checked against. */
interface AuctionAnnouncement {
  settlementDate: string;
  method: PricingMethod;
  convention: Convention;
}

/** A percent (up to four decimals) as an integer of ten-thousandths, as `priceFromYield` returns it. */
const percentUnits = (value: string) => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole! + fraction.padEnd(4, '0'));
};

interface AwardRow {
  award_reference: string;
  organization_id: string;
  auction_id: string;
  bid_id: string;
  series_code: string;
  series_instance: string;
  rd_instance: string;
  tranche_reference: string;
  nominal: string;
  price: string;
  settlement_amount: string;
  settlement_date: string;
  calendar_version: number;
  deadline: Date;
  salt: string;
  commitment: string;
  status: AwardStatus;
  history: { status: AwardStatus; at: string }[];
  dfabi_lock: (Partial<Leg> & { lockId: string; spendOutputs: string[] }) | null;
  rd_lock: Leg | null;
  bank_executor: string | null;
  atom: string | null;
  atom_transaction: string | null;
  failure: string | null;
  /** While CANCELLING: the status the Award ends in once every lock of it is released. */
  ending: 'CANCELLED' | 'FAILED' | null;
  finality: { atom: string; transactionHash: string; blockNumber: number } | null;
  message_id: string | null;
  created_at: Date;
}

const columns = `*, settlement_date::text AS settlement_date, nominal::text AS nominal, settlement_amount::text AS settlement_amount`;
const nominalRaw = (w: Pick<AwardRow, 'nominal'>) => (BigInt(w.nominal) * ledgerUnitsPerRupiah).toString();
const deadlineSeconds = (w: Pick<AwardRow, 'deadline'>) => Math.floor(w.deadline.getTime() / 1000);
const atomRef = (a: Attempt) => `${a.businessReference}-${a.attemptNumber}`;
/** The step's key, as the engine sends it: asked again, the node answers with the first write's result. */
const keyOf = (a: Attempt, step: string) => a.idempotencyKeys[step] ?? `${operationType}/${a.businessReference}/${a.attemptNumber}/${step}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Moves an Award to its next status, recording it in its history; progress clears the last failure. An ended Award never
 * moves again, and a CANCELLING one only to its end or to the settlement of an atom that went final anyway.
 */
async function advance(db: pg.Pool | pg.PoolClient, ref: string, status: AwardStatus, set: Record<string, unknown> = {}) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  await db.query(
    `UPDATE primary_award SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE award_reference = $1 AND status NOT IN (${finalList})
        AND (status <> 'CANCELLING' OR $2 IN ('CANCELLED', 'FAILED', 'LEDGER_SETTLED'))`,
    [ref, status, ...Object.values(set)],
  );
}

/**
 * Stops an Award that has not settled (spec §5.6 CANCELLING): it ends as `ending` once every lock of it is released.
 * Returns whether it was stopped; a final atom, or an Award already ended, is never stopped.
 */
async function cancelling(db: pg.Pool | pg.PoolClient, ref: string, ending: 'CANCELLED' | 'FAILED', reason: string, organizationId?: string) {
  const { rowCount } = await db.query(
    `UPDATE primary_award SET status = 'CANCELLING', history = history || jsonb_build_array(jsonb_build_object('status', 'CANCELLING', 'at', now())),
            ending = $2, failure = $3, updated_at = now()
      WHERE award_reference = $1 AND status IN (${cancellableList}) AND ($4::text IS NULL OR organization_id = $4)`,
    [ref, ending, reason.slice(0, 500), organizationId ?? null],
  );
  return !!rowCount;
}

/** award.refused from the winning bank to BI: BI then recovers its DFABI leg at once, never waiting for D_trade. */
async function refusal(db: pg.Pool | pg.PoolClient, ref: string, reason: string) {
  await enqueueMessage(db, {
    messageType: 'award.refused',
    recipientOrganizationId: biOrganizationId,
    correlationId: ref,
    schemaVersion: 1,
    payload: { awardReference: ref, reason: reason.slice(0, 500) },
  });
}

/** The Award commitment (spec §2.8), the trade commitment its atom binds: the same on both sides. */
const commitmentOf = (chainId: number, w: Pick<AwardRow, 'award_reference' | 'series_instance' | 'rd_instance' | 'organization_id' | 'nominal' | 'settlement_amount' | 'settlement_date' | 'salt'>) =>
  awardCommitment(chainId, {
    awardReference: w.award_reference,
    seriesInstance: w.series_instance,
    rdInstance: w.rd_instance,
    bank: w.organization_id,
    nominal: nominalRaw(w),
    settlementAmount: w.settlement_amount,
    settlementDate: w.settlement_date,
    salt: w.salt,
  });

/** award.notification on the winning bank: recorded once, as BI signed it; a calendar version it cannot match refuses it. */
export async function receiveAwardNotification(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (e.senderOrganizationId !== biOrganizationId || m.organizationId === biOrganizationId) {
    console.error(JSON.stringify({ alert: 'award-notification-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const n = e.payload as {
    awardReference: string;
    auctionId: string;
    bidId: string;
    seriesCode: string;
    seriesInstance: string;
    rdInstance: string;
    trancheReference: string;
    nominal: string;
    price: string;
    settlementAmount: string;
    settlementDate: string;
    calendarVersion: number;
    deadline: number;
    salt: string;
    commitment: string;
    dfabiLock: { lockId: string; spendOutputs: string[] };
  };
  const calendar = await checkCalendarVersion(m, { calendarVersion: n.calendarVersion, businessDate: n.settlementDate });
  // A calendar version it cannot match: the bank refuses before locking anything, and ends FAILED once BI's leg is back.
  const refused = calendar === 'valid' ? null : `The Award names Business Calendar version ${n.calendarVersion}, not the one in effect on ${n.settlementDate}`;
  const status: AwardStatus = refused ? 'CANCELLING' : 'NOTIFIED';
  const { rowCount } = await db.query(
    `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference,
       nominal, price, settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history, dfabi_lock, failure, message_id, ending)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, to_timestamp($14), $15, $16, $17,
       jsonb_build_array(jsonb_build_object('status', $17::text, 'at', now())), $18, $19, $20, $21)
     ON CONFLICT (award_reference) DO NOTHING`,
    [
      n.awardReference,
      m.organizationId,
      n.auctionId,
      n.bidId,
      n.seriesCode,
      n.seriesInstance.toLowerCase(),
      n.rdInstance.toLowerCase(),
      n.trancheReference,
      n.nominal,
      n.price,
      n.settlementAmount,
      n.settlementDate,
      n.calendarVersion,
      n.deadline,
      n.salt,
      n.commitment,
      status,
      n.dfabiLock,
      refused,
      e.messageId,
      refused ? 'FAILED' : null,
    ],
  );
  if (rowCount && refused) await refusal(db, n.awardReference, refused);
}

/** award.prepared on BI: the winning bank's prepared RD leg and per-atom identity, for its own NOTIFIED Award only. */
export async function receiveAwardPrepared(db: pg.PoolClient, e: Envelope) {
  const p = e.payload as { awardReference: string; lockId: string; spendCall: string; cancelCall: string; spendOutputs: string[]; executor: string };
  const { rowCount } = await db.query(
    `UPDATE primary_award SET status = 'PREPARING', history = history || jsonb_build_array(jsonb_build_object('status', 'PREPARING', 'at', now())),
            rd_lock = $3, bank_executor = $4, message_id = $5, failure = NULL, updated_at = now()
      WHERE award_reference = $1 AND organization_id = $2 AND status = 'NOTIFIED'`,
    [p.awardReference, e.senderOrganizationId, { lockId: p.lockId.toLowerCase(), spendCall: p.spendCall, cancelCall: p.cancelCall, spendOutputs: p.spendOutputs }, p.executor.toLowerCase(), e.messageId],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'award-prepared-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** award.refused on BI: the winning bank refused or cancelled its own Award; BI stops it and recovers its leg. */
export async function receiveAwardRefused(db: pg.PoolClient, e: Envelope) {
  const r = e.payload as { awardReference: string; reason: string };
  if (await cancelling(db, r.awardReference, 'CANCELLED', `Bank ${e.senderOrganizationId} refused the Award: ${r.reason}`, e.senderOrganizationId)) return;
  // Already stopping or ended (its atom cancelled or final first): nothing more to do.
  const { rowCount } = await db.query('SELECT 1 FROM primary_award WHERE award_reference = $1 AND organization_id = $2', [r.awardReference, e.senderOrganizationId]);
  if (!rowCount) console.error(JSON.stringify({ alert: 'award-refused-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** award.atom on the winning bank: the atom to verify, taken once; the bank's own check decides whether it delegates. */
export async function receiveAwardAtom(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== biOrganizationId) {
    console.error(JSON.stringify({ alert: 'award-atom-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const a = e.payload as { awardReference: string; atom: string; transactionHash: string };
  await db.query(`UPDATE primary_award SET atom = $2, atom_transaction = $3, updated_at = now() WHERE award_reference = $1 AND status = 'PREPARED' AND atom IS NULL`, [
    a.awardReference,
    a.atom.toLowerCase(),
    a.transactionHash,
  ]);
}

export interface PrimaryAwardsOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  organization: OrganizationConfig;
  chainId: number;
  paladin?: PaladinAdapter;
  /** BI only. */
  mockDetp?: MockDetpAdapter;
  /** The RestrictedAtomFactory: BI creates the atom with it, and both parties check it deployed the atom. */
  factory?: string;
  /** The settlement guard every atom must call first; both parties check it. */
  guard?: string;
  /** This Organization's Besu node, where a party reads the atom's code before it delegates. */
  besu?: BesuAdapter;
  atomDeadlineMs?: number;
  now?: () => Date;
  /** BI's startup barrier (spec §9.6): the mint, locks and delegations are new operations, held until READY. */
  barrier?: { open(): boolean };
  log: FastifyBaseLogger;
}

/** The Series' Asset Instance on BI: its hook group, hook and Noto. */
export async function biSeriesInstance(db: pg.Pool, seriesCode: string) {
  const { rows } = await db.query<{ instance_id: string; group_id: string; group_address: string; hook_address: string; noto_address: string }>(
    `SELECT a.instance_id, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address
       FROM asset_instance a JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
      WHERE a.series_code = $1 AND a.status = 'ACTIVE'`,
    [seriesCode],
  );
  const r = rows[0];
  return r && { instanceId: r.instance_id.toLowerCase(), group: { id: r.group_id, address: r.group_address } satisfies HookGroup, hook: r.hook_address, noto: r.noto_address };
}

/** An active Asset Instance as AssetRegistry shows it: how a bank knows a Series and RD. */
async function registered(db: pg.Pool, seriesCode: string) {
  const { rows } = await db.query<{ instance_id: string; noto_address: string }>(`SELECT instance_id, noto_address FROM registry_instance WHERE series_code = $1 AND status = 'ACTIVE'`, [seriesCode]);
  return rows[0] && { instanceId: rows[0].instance_id.toLowerCase(), noto: rows[0].noto_address };
}

/**
 * A Tranche's distribution on BI (spec §5.6): its Awards not yet terminal, whether any lock of any Award is still active
 * on the ledger (both legs, and every lock its attempts tracked), and N_s, the settled Nominal in rupiah.
 */
export async function trancheDistribution(pool: pg.Pool, paladin: PaladinAdapter, trancheReference: string) {
  const { rows } = await pool.query<AwardRow & { locks: { noto: string; lockId: string }[] | null }>(
    `SELECT ${columns}, (SELECT jsonb_agg(l) FROM settlement_attempt a, jsonb_array_elements(a.locks) l
                          WHERE a.operation_type = $2 AND a.business_reference = w.award_reference) AS locks
       FROM primary_award w WHERE tranche_reference = $1`,
    [trancheReference, operationType],
  );
  const [series, rd] = [await biSeriesInstance(pool, rows[0]?.series_code ?? ''), await rdInstance(pool, { orCompromised: true })];
  const locks = new Map<string, string>();
  for (const w of rows) {
    for (const l of w.locks ?? []) locks.set(l.lockId, l.noto);
    if (w.dfabi_lock && series) locks.set(w.dfabi_lock.lockId, series.noto);
    if (w.rd_lock && rd) locks.set(w.rd_lock.lockId, rd.noto);
  }
  let locked = false;
  for (const [lockId, noto] of locks) if ((await paladin.notoLock(noto, lockId)).active) locked = true;
  return {
    open: rows.filter((w) => !finalStatuses.includes(w.status)).length,
    locked,
    /** The Nominal of every Award BI has discovered for the Tranche, rupiah. */
    awarded: rows.reduce((sum, w) => sum + BigInt(w.nominal), 0n),
    settled: rows.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.nominal), 0n),
    /** The RD the settled Awards paid into bi.rd.treasury, raw units: the Tranche's proceeds (spec §5.11). */
    received: rows.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.settlement_amount), 0n),
  };
}

/** The `dfabi.primary-award` handler of this Organization's Recovery Engine: BI's side or a bank's, by its role. */
export function primaryAwards({ pool, engine, organization, chainId, paladin, besu, mockDetp, factory, guard, atomDeadlineMs = defaultAtomDeadlineMs, now = () => new Date(), barrier, log }: PrimaryAwardsOptions) {
  const bi = organization.role === 'bi';
  const wallet = (fn: string) => organization.wallets.find((w) => w.function === fn)?.signingIdentity;
  const custodian = wallet('custodian');
  const treasury = wallet('rd.treasury');
  const rdSigner = wallet('rd.settlement');
  const holding = wallet('dfabi.holding');

  async function wait(w: AwardRow, why: string) {
    await pool.query('UPDATE primary_award SET failure = $2, updated_at = now() WHERE award_reference = $1', [w.award_reference, `${w.status}: ${why}`.slice(0, 500)]);
    return false;
  }

  /** The Award's Series and RD Noto as this Organization knows them: its own Asset Instances on BI, AssetRegistry on a bank. */
  async function notos(w: AwardRow) {
    const [series, rd] = bi ? [await biSeriesInstance(pool, w.series_code), await rdInstance(pool, { orCompromised: true })] : [await registered(pool, w.series_code), await registered(pool, 'RD')];
    return { series: series?.noto, rd: rd?.noto };
  }

  /**
   * What still keeps the Award from ending without a settlement, read from canonical state (AC-07.3): its atom final, or a
   * lock of either leg still active. Both legs count, the other party's too: its lock state is public on Noto.
   */
  async function unreleased(w: AwardRow) {
    if (w.atom && (await paladin!.atom(w.atom)).status === 'EXECUTED') return true;
    const { series, rd } = await notos(w);
    const attempt = await engine.find(operationType, w.award_reference);
    const locks = new Map((attempt?.locks ?? []).map((l) => [l.lockId, l.noto]));
    if (w.dfabi_lock && series) locks.set(w.dfabi_lock.lockId, series);
    if (w.rd_lock && rd) locks.set(w.rd_lock.lockId, rd);
    for (const [lockId, noto] of locks) if ((await paladin!.notoLock(noto, lockId)).active) return true;
    return false;
  }

  /**
   * Ends an Award that never settled: CANCELLED, or FAILED when this side was refused before it settled anything. Never
   * while a lock of it is unreleased, nor once its atom is final (AC-07.3): until then it stays CANCELLING.
   */
  async function end(w: AwardRow, status: 'CANCELLED' | 'FAILED', reason: string, attempt?: Attempt) {
    // Blocked: it stays CANCELLING with its reason, and is ended by a later pass once canonical state allows.
    if (await unreleased(w)) {
      if (w.status !== 'CANCELLING') await cancelling(pool, w.award_reference, status, reason);
      return false;
    }
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`SELECT 1 FROM primary_award WHERE award_reference = $1 AND status NOT IN (${finalList}) FOR UPDATE`, [w.award_reference]);
      if (!rowCount) return;
      await advance(db, w.award_reference, status);
      await db.query('UPDATE primary_award SET failure = $2 WHERE award_reference = $1', [w.award_reference, reason.slice(0, 500)]);
      if (attempt && (attempt.status === 'PENDING' || attempt.status === 'UNKNOWN')) await engine.mark(attempt, status, null, db);
    });
    return false;
  }

  /** The Award's attempt: D_trade locked as its execution deadline, so recovery may return what was not settled by then. */
  const openAttempt = (w: AwardRow) =>
    engine.open({
      operationType,
      businessReference: w.award_reference,
      parties: [w.organization_id, biOrganizationId],
      signingIdentities: bi ? [custodian!, atomSigningIdentity(biOrganizationId, `${w.award_reference}-1`)] : [rdSigner!, atomSigningIdentity(organization.id, `${w.award_reference}-1`)],
      // Several Awards to one bank share its eligibility: the same write.
      idempotencyKeys: bi
        ? { eligibility: `dfabi-eligibility/${w.series_instance}/${w.organization_id}` }
        : // Named by the bank: a key never collides with BI's for the same Award.
          Object.fromEntries(['lock', 'prepare', 'delegate'].map((step) => [step, `${operationType}/${organization.id}/${w.award_reference}/${step}`])),
      deadline: w.deadline,
      dTradeMs: bi ? atomDeadlineMs : Math.max(1, w.deadline.getTime() - w.created_at.getTime()),
    });

  /** The atom on the ledger is final: LEDGER_SETTLED, and the attempt SETTLED with the canonical evidence. */
  async function ledgerSettled(w: AwardRow, attempt: Attempt, transactionHash?: string, blockNumber?: number) {
    const finality = { atom: w.atom!, transactionHash: transactionHash ?? attempt.transactions.execute?.transactionHash ?? null, blockNumber: blockNumber ?? attempt.transactions.execute?.blockNumber ?? null };
    await transaction(pool, async (db) => {
      await advance(db, w.award_reference, 'LEDGER_SETTLED', { finality });
      await engine.mark(attempt, 'SETTLED', { atom: w.atom, status: 'EXECUTED' }, db);
    });
    return true;
  }

  /**
   * CANCELLING (spec §5.6): the Recovery Engine returns this Organization's locks by canonical state now, unless the
   * attempt is in its recovery grace period, which only delays recovery; the Award ends once every lock is released.
   */
  async function stopStep(w: AwardRow, paladin: PaladinAdapter) {
    let attempt = await engine.find(operationType, w.award_reference);
    if (attempt && w.atom && (await paladin.atom(w.atom)).status === 'EXECUTED') return ledgerSettled(w, attempt);
    if (attempt && (attempt.status === 'PENDING' || attempt.status === 'UNKNOWN') && (attempt.locks.length || attempt.atom) && engine.phase(attempt) !== 'grace') {
      await engine.recover(attempt.id);
      attempt = await engine.get(attempt.id);
    }
    return end(w, w.ending ?? 'CANCELLED', w.failure ?? 'Cancelled', attempt);
  }

  /** The atom on the ledger: final settles the Award whatever its status; cancelled by a party stops it. */
  async function atomOutcome(w: AwardRow, attempt: Attempt, paladin: PaladinAdapter) {
    if (!w.atom || w.status === 'LEDGER_SETTLED') return undefined;
    const { status } = await paladin.atom(w.atom);
    if (status === 'EXECUTED') return ledgerSettled(w, attempt);
    if (status === 'CANCELLED' && w.status !== 'RECOVERY_PENDING') return cancelling(pool, w.award_reference, 'CANCELLED', 'The atom was cancelled before it executed');
    return undefined;
  }

  // ---- BI ----

  /**
   * Eligibility is granted automatically, derived from an approved Award (decisions item 3): each grant is audited once,
   * by the key it was sent under, with no User behind it.
   */
  async function auditGrant(key: string, target: string) {
    const { rowCount } = await pool.query(`SELECT 1 FROM audit_event WHERE action = 'grant-dfabi-eligibility' AND correlation_id = $1`, [key]);
    if (!rowCount) await audit(pool, { id: key, user: null }, 'grant-dfabi-eligibility', 'allowed', target, null);
  }

  /**
   * Mints each approved mint authorization's total to the custodian, once per Tranche Reference (the hook refuses a second
   * mint); final on its Noto Transfer. The write is keyed by the mint authorization, not the Tranche Reference: another
   * deployment on the same node numbers its Tranches the same way, and the node would answer its old mint.
   */
  async function mint(paladin: PaladinAdapter) {
    if (barrier && !barrier.open()) return; // held: nothing is sent before BI's mirror is reconciled
    const { rows } = await pool.query<{ id: string; amount: string; tranche_reference: string; series_code: string }>(
      `SELECT m.id, m.amount::text AS amount, t.tranche_reference, a.series_code
         FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id JOIN asset_instance a ON a.id = t.asset_instance_id
        WHERE m.status = 'APPROVED' AND m.minted IS NULL`,
    );
    for (const m of rows) {
      try {
        await mintOne(paladin, m);
      } catch {
        // One Tranche's refused mint never holds the others, nor the Awards.
        log.warn({ errorCategory: 'tranche-mint-failed', mintAuthorizationId: m.id }, "A Tranche's mint failed; it is retried");
      }
    }
  }

  async function mintOne(paladin: PaladinAdapter, m: { id: string; amount: string; tranche_reference: string; series_code: string }) {
    const series = await biSeriesInstance(pool, m.series_code);
    if (!series) return;
    const custodianAddress = await paladin.resolveSigningIdentity(custodian!);
    const eligibilityKey = `dfabi-eligibility/${series.instanceId}/custodian`;
    await ledgerWrite(pool, eligibilityKey, (key) => paladin.dfabiPolicyChange(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setEligible', [custodianAddress, true]));
    await auditGrant(eligibilityKey, `dfabi-eligibility ${series.instanceId} ${custodian} for Tranche ${m.tranche_reference}`);
    const receipt = await ledgerWrite(pool, `dfabi-mint/${m.id}`, (key) =>
      paladin.mintNoto(key, series.noto, dfabiSigningIdentities.minter, custodian!, (BigInt(m.amount) * ledgerUnitsPerRupiah).toString(), keccakText(m.tranche_reference)),
    );
    // A receipt is progress: the mint is final once its Transfer is in a confirmed block this node indexed (spec §7.4).
    const final = (await paladin.notoTransfers(series.noto, receipt.blockNumber)).find((t) => t.transactionHash === receipt.transactionHash);
    if (final) await pool.query('UPDATE mint_authorization SET minted = $2 WHERE id = $1', [m.id, { transactionHash: final.transactionHash, blockNumber: final.blockNumber }]);
  }

  /** Takes a minted Tranche's approved Awards from Mock D-ETP, all of them at once, as settlement instructions. */
  async function discover(mockDetp: MockDetpAdapter) {
    const { rows } = await pool.query<{ tranche_reference: string; series_code: string }>(
      `SELECT t.tranche_reference, a.series_code FROM mint_authorization m JOIN tranche t ON t.id = m.tranche_id JOIN asset_instance a ON a.id = t.asset_instance_id
        WHERE m.status = 'APPROVED' AND m.minted IS NOT NULL AND NOT EXISTS (SELECT 1 FROM primary_award w WHERE w.tranche_reference = t.tranche_reference)`,
    );
    for (const t of rows) {
      const [series, rd] = [await biSeriesInstance(pool, t.series_code), await rdInstance(pool)];
      if (!series || !rd) continue;
      const found: { award: Awaited<ReturnType<MockDetpAdapter['awards']>>['awards'][number]; auctionId: string; bidReference: string }[] = [];
      for (const auction of (await mockDetp.auctions()).filter((a) => a.trancheReference === t.tranche_reference && a.status === 'AWARDED')) {
        const [{ awards, status }, bids] = await Promise.all([mockDetp.awards(auction.id), mockDetp.bids(auction.id)]);
        if (status !== 'APPROVED') continue;
        for (const award of awards) found.push({ award, auctionId: auction.id, bidReference: bids.find((b) => b.id === award.bidId)!.bidReference });
      }
      const held = await heldVersions(pool);
      await transaction(pool, async (db) => {
        for (const { award, auctionId, bidReference } of found) {
          const row = {
            award_reference: award.awardReference,
            organization_id: award.bidder,
            series_instance: series.instanceId,
            rd_instance: rd.instanceId.toLowerCase(),
            nominal: award.nominal,
            settlement_amount: award.settlementAmount,
            settlement_date: award.settlementDate,
            salt: hexlify(randomBytes(32)),
          };
          await db.query(
            `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference,
               nominal, price, settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'AWARDED', jsonb_build_array(jsonb_build_object('status', 'AWARDED', 'at', now())))
             ON CONFLICT (award_reference) DO NOTHING`,
            [
              row.award_reference,
              row.organization_id,
              auctionId,
              bidReference,
              award.seriesCode,
              row.series_instance,
              row.rd_instance,
              award.trancheReference,
              row.nominal,
              award.price,
              row.settlement_amount,
              row.settlement_date,
              versionInEffect(held, award.settlementDate)?.version ?? 0, // each Award's own settlement date
              new Date(now().getTime() + atomDeadlineMs),
              row.salt,
              commitmentOf(chainId, row),
            ],
          );
        }
      });
    }
  }

  async function biStep(w: AwardRow, paladin: PaladinAdapter): Promise<boolean> {
    const series = await biSeriesInstance(pool, w.series_code);
    const rd = await rdInstance(pool, { orCompromised: true }); // cancel and recovery stay open on a COMPROMISED RD (§5.11)
    if (!series || !rd) return wait(w, 'the Series or RD has no active Asset Instance');
    if (w.status === 'CANCELLING') return stopStep(w, paladin);
    if (w.status === 'AWARDED' && !(await engine.find(operationType, w.award_reference))) {
      // Held until its settlement date (spec §5.6); D_trade then runs from when settlement starts.
      if (wibDate(now()) < w.settlement_date) return wait(w, `held until the settlement date ${w.settlement_date}`);
      w.deadline = new Date(now().getTime() + atomDeadlineMs);
      await pool.query('UPDATE primary_award SET deadline = $2 WHERE award_reference = $1', [w.award_reference, w.deadline]);
    }
    const attempt = await openAttempt(w);
    const biAtom = atomSigningIdentity(biOrganizationId, atomRef(attempt));

    const outcome = await atomOutcome(w, attempt, paladin);
    if (outcome !== undefined) return outcome;
    if (recoverable.includes(w.status) && engine.phase(attempt) === 'recovery') {
      await advance(pool, w.award_reference, 'RECOVERY_PENDING');
      return false;
    }

    if (w.status === 'AWARDED') {
      if (!engine.executable(attempt)) {
        if (!attempt.locks.length) return end(w, 'CANCELLED', 'Past D_trade before anything was locked', attempt);
        // Locked, not prepared yet: recovery returns the lock through the matching Noto path after the grace period.
        if (engine.phase(attempt) === 'recovery') await advance(pool, w.award_reference, 'RECOVERY_PENDING');
        return wait(w, 'past D_trade with the DFABI leg locked; recovery returns it');
      }
      if (!w.calendar_version) return wait(w, 'BI holds no Business Calendar version in effect on the settlement date');
      const holdingName = `${w.organization_id}.dfabi.holding@${w.organization_id}`;
      try {
        await ledgerWrite(pool, keyOf(attempt, 'eligibility'), async (key) =>
          paladin.dfabiPolicyChange(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setEligible', [await paladin.resolveSigningIdentity(holdingName), true]),
        );
      } catch (err) {
        return wait(w, `the DFABI Holding Wallet is not eligible yet: ${(err as Error).message}`);
      }
      await auditGrant(keyOf(attempt, 'eligibility'), `dfabi-eligibility ${series.instanceId} ${w.organization_id}.dfabi.holding for Award ${w.award_reference}`);
      let locked: { lockId: string } | undefined;
      const lock = await engine.submit(attempt, 'lock', async (key) => (locked = await paladin.lockNoto(key, series.noto, custodian!, nominalRaw(w))).receipt, { newOperation: true });
      if (lock.status === 'pending') return wait(w, `the DFABI lock's outcome is unknown: ${lock.reason ?? 'submitted, not confirmed'}`);
      if (lock.status === 'failed') return end(w, 'FAILED', `The DFABI core hook refused the lock: ${lock.failure}`, attempt);
      locked ??= await paladin.lockNoto(keyOf(attempt, 'lock'), series.noto, custodian!, nominalRaw(w));
      await engine.track(attempt, { lock: { noto: series.noto, lockId: locked.lockId, owner: custodian!, amount: nominalRaw(w) } });
      let leg: PreparedLock | undefined;
      const prepare = await engine.submit(attempt, 'prepare', async (key) => (leg = await paladin.prepareUnlock(key, series.noto, custodian!, locked!.lockId, [{ to: holdingName, amount: nominalRaw(w) }])).receipt, {
        newOperation: true,
      });
      if (prepare.status !== 'success') return wait(w, `the DFABI leg is not prepared: ${prepare.status === 'failed' ? prepare.failure : 'submitted, not confirmed'}; recovery returns the lock after D_trade`);
      leg ??= await paladin.prepareUnlock(keyOf(attempt, 'prepare'), series.noto, custodian!, locked.lockId, [{ to: holdingName, amount: nominalRaw(w) }]);
      await engine.track(attempt, { lock: { noto: series.noto, lockId: leg.lockId, owner: custodian!, amount: nominalRaw(w), cancelCall: leg.cancelCall } });
      const dfabiLock = { noto: leg.noto, lockId: leg.lockId, spendCall: leg.spendCall, cancelCall: leg.cancelCall, spendOutputs: leg.spendOutputs };
      await transaction(pool, async (db) => {
        await advance(db, w.award_reference, 'NOTIFIED', { dfabi_lock: dfabiLock });
        await enqueueMessage(db, {
          messageType: 'award.notification',
          recipientOrganizationId: w.organization_id,
          correlationId: w.award_reference,
          schemaVersion: 1,
          payload: {
            awardReference: w.award_reference,
            auctionId: w.auction_id,
            bidId: w.bid_id,
            seriesCode: w.series_code,
            seriesInstance: w.series_instance,
            rdInstance: w.rd_instance,
            trancheReference: w.tranche_reference,
            nominal: w.nominal,
            price: w.price,
            settlementAmount: w.settlement_amount,
            settlementDate: w.settlement_date,
            calendarVersion: w.calendar_version,
            deadline: deadlineSeconds(w),
            salt: w.salt,
            commitment: w.commitment,
            dfabiLock: { lockId: leg!.lockId, spendOutputs: leg!.spendOutputs },
          },
        });
      });
      return false;
    }

    if (w.status === 'PREPARING') {
      // The bank's RD leg as BI's own node shows it: locked, prepared, not delegated, paying the settlement amount to BI's Treasury Wallet.
      const rdLeg = w.rd_lock!;
      const on = await paladin.notoLock(rd.noto, rdLeg.lockId);
      if (!on.active || !on.prepared) return wait(w, "the bank's RD lock is not prepared on the ledger yet");
      const treasuryAddress = await paladin.resolveSigningIdentity(treasury!);
      const states = await paladin.notoStates(rd.noto, rdLeg.spendOutputs);
      const paid = states.filter((s) => same(s.owner, treasuryAddress)).reduce((sum, s) => sum + BigInt(s.amount), 0n);
      if (paid !== BigInt(w.settlement_amount)) return wait(w, `the RD leg pays ${paid} to BI's Treasury Wallet, not the settlement amount`);
      await engine.track(attempt, {
        lock: { noto: rd.noto, lockId: rdLeg.lockId, owner: `${w.organization_id}.rd.settlement@${w.organization_id}`, amount: w.settlement_amount, cancelCall: rdLeg.cancelCall },
      });
      await advance(pool, w.award_reference, 'PREPARED');
      return true;
    }

    if (w.status === 'PREPARED') {
      if (!engine.executable(attempt)) return wait(w, 'past D_trade without an atom; recovery returns the legs');
      if (!factory) return wait(w, 'no RestrictedAtomFactory is configured (ATOM_FACTORY_ADDRESS)');
      const biExecutor = (await paladin.resolveSigningIdentity(biAtom)).toLowerCase();
      const parties = [biExecutor, w.bank_executor!];
      const dfabiLeg = { ...w.dfabi_lock!, noto: series.noto } as Leg;
      const rdLeg = { ...w.rd_lock!, noto: rd.noto };
      const settlement = { kind: 'PRIMARY' as const, seriesInstance: w.series_instance, rdInstance: w.rd_instance, deadline: deadlineSeconds(w), tradeCommitment: w.commitment };
      let created: { atom: string; transactionHash: string } | undefined;
      const create = async (key: string) => {
        const r = await paladin.createAtom(key, factory, biAtom, settlement, [dfabiLeg, rdLeg], parties, parties);
        created = { atom: r.atom, transactionHash: r.receipt.transactionHash };
        return r.receipt;
      };
      const sent = await engine.submit(attempt, 'atom', create);
      if (sent.status === 'pending') return wait(w, `the atom's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      if (sent.status === 'failed') return wait(w, `the atom was refused: ${sent.failure}; recovery returns the legs after D_trade`);
      if (!created) await create(keyOf(attempt, 'atom'));
      const { atom, transactionHash } = created!;
      await engine.track(attempt, { atom: { address: atom, canceller: biAtom } });
      const treasuryAddress = await paladin.resolveSigningIdentity(treasury!);
      const problems = await verifyAtom(paladin, besu, atom, {
        receive: [{ noto: rd.noto, owner: treasuryAddress, amount: w.settlement_amount }],
        give: [dfabiLeg],
        identity: biExecutor,
        factory,
        deployment: transactionHash,
        settlement: { ...settlement, guard },
      });
      if (problems.length) return wait(w, `BI does not delegate: ${problems.join('; ')}`);
      await transaction(pool, async (db) => {
        await advance(db, w.award_reference, 'DELEGATING', { atom, atom_transaction: transactionHash });
        await enqueueMessage(db, { messageType: 'award.atom', recipientOrganizationId: w.organization_id, correlationId: w.award_reference, schemaVersion: 1, payload: { awardReference: w.award_reference, atom, transactionHash } });
      });
      return true;
    }

    if (w.status === 'DELEGATING') {
      if (!engine.executable(attempt)) return wait(w, 'past D_trade before both legs were delegated; recovery cancels the atom');
      const sent = await engine.submit(attempt, 'delegate', (key) => paladin.delegateLock(key, series.noto, custodian!, w.dfabi_lock!.lockId, w.atom!), { newOperation: true });
      if (sent.status !== 'success') return wait(w, `BI's delegation is not confirmed: ${sent.status === 'failed' ? sent.failure : 'submitted, not confirmed'}`);
      const [dfabi, rdLock] = await Promise.all([paladin.notoLock(series.noto, w.dfabi_lock!.lockId), paladin.notoLock(rd.noto, w.rd_lock!.lockId)]);
      const toAtom = (l: typeof dfabi) => l.active && same(l.spender, w.atom!);
      if (!toAtom(dfabi) || !toAtom(rdLock)) return wait(w, "waits for the bank's delegation on the ledger");
      await advance(pool, w.award_reference, 'DELEGATED');
      return true;
    }

    if (w.status === 'DELEGATED') {
      if (!engine.executable(attempt)) return wait(w, 'past D_trade; recovery cancels the atom');
      await advance(pool, w.award_reference, 'EXECUTING');
      return true;
    }

    if (w.status === 'EXECUTING') {
      if (!engine.executable(attempt)) return wait(w, 'past D_trade; the atom is not executed: recovery cancels it');
      const sent = await engine.submit(attempt, 'execute', (key) => paladin.executeAtom(key, w.atom!, biAtom));
      if (sent.status === 'pending') return wait(w, `the execution's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      const atom = await paladin.atom(w.atom!);
      if (atom.status === 'EXECUTED') return ledgerSettled(w, attempt, sent.status === 'success' ? sent.receipt.transactionHash : undefined, sent.status === 'success' ? sent.receipt.blockNumber : undefined);
      return wait(w, `the atom is ${atom.status}${sent.status === 'failed' ? `: ${sent.failure}` : ''}`);
    }

    if (w.status === 'LEDGER_SETTLED') {
      // SETTLED once the legs' canonical state shows it on BI's node: both locks ended, the RD outputs confirmed for the Treasury.
      const [dfabi, rdLock] = await Promise.all([paladin.notoLock(series.noto, w.dfabi_lock!.lockId), paladin.notoLock(rd.noto, w.rd_lock!.lockId)]);
      const states = await paladin.notoStates(rd.noto, w.rd_lock!.spendOutputs);
      if (dfabi.active || rdLock.active || !states.length || states.some((s) => !s.confirmed)) return wait(w, "the legs' canonical state does not show the settlement yet");
      await transaction(pool, async (db) => {
        await advance(db, w.award_reference, 'SETTLED');
        if (w.message_id) await markSettlementFinalized(db, w.organization_id, w.message_id);
      });
      return false;
    }
    return false; // NOTIFIED waits for the bank; RECOVERY_PENDING for the engine
  }

  // ---- the winning bank ----

  /** What the bank checks before it locks anything (spec §5.6 step 4): never BI's message alone. */
  /**
   * The Award's figures against the bank's own bid and the Auction announcement (spec §5.6, decisions item 5): the price is
   * never worse than the bid (its price, or the price its yield gives), equal under MULTIPLE_PRICE; the settlement amount
   * is what the convention gives for that price; the settlement date is the announced one.
   */
  function againstBid(w: AwardRow, bid: { nominal: string; price: string | null; yield: string | null; announcement: AuctionAnnouncement }) {
    const problems: string[] = [];
    const { convention, settlementDate, method } = bid.announcement;
    if (BigInt(w.nominal) > BigInt(bid.nominal)) problems.push('the Award Nominal is above the bid');
    if (w.settlement_date !== settlementDate) problems.push(`the settlement date ${w.settlement_date} is not the announced ${settlementDate}`);
    const bidPrice = bid.price !== null ? percentUnits(bid.price) : priceFromYield(convention, settlementDate, bid.yield!);
    const price = percentUnits(w.price);
    if (method === 'MULTIPLE_PRICE' ? price !== bidPrice : price > bidPrice) {
      problems.push(`the price ${w.price} is ${method === 'MULTIPLE_PRICE' ? 'not' : 'above'} the bid's ${bid.price ?? `${bid.yield} % yield price`}`);
    }
    const amount = settlementAmount(convention, w.settlement_date, w.nominal, w.price);
    if (amount?.toString() !== w.settlement_amount) problems.push(`the settlement amount ${w.settlement_amount} is not the ${amount ?? 'whole-sen amount'} the convention gives`);
    return problems;
  }

  async function validate(w: AwardRow, paladin: PaladinAdapter) {
    const problems: string[] = [];
    if (!same(commitmentOf(chainId, w), w.commitment)) problems.push('the Award commitment does not match the Award');
    const { rows } = await pool.query<{ nominal: string; price: string | null; yield: string | null; announcement: AuctionAnnouncement }>(
      `SELECT b.nominal::text, b.price, b.yield, a.announcement FROM bid b JOIN auction a ON a.id = b.auction_id WHERE b.id = $1 AND b.auction_id = $2 AND b.status = 'ACCEPTED'`,
      [w.bid_id, w.auction_id],
    );
    if (!rows[0]) problems.push('the Award is for no accepted bid of this bank');
    else problems.push(...againstBid(w, rows[0]));
    const [series, rd] = [await registered(pool, w.series_code), await registered(pool, 'RD')];
    if (series?.instanceId !== w.series_instance || rd?.instanceId !== w.rd_instance) problems.push('the Asset Instances are not the active ones in AssetRegistry');
    if (series) {
      const holdingAddress = await paladin.resolveSigningIdentity(holding!);
      const states = await paladin.notoStates(series.noto, w.dfabi_lock!.spendOutputs);
      const receive = states.filter((s) => same(s.owner, holdingAddress) && !s.spent).reduce((sum, s) => sum + BigInt(s.amount), 0n);
      if (receive !== BigInt(nominalRaw(w))) problems.push(`the prepared DFABI outputs pay ${receive} to the DFABI Holding Wallet, not the Award Nominal`);
    }
    return problems;
  }

  async function bankStep(w: AwardRow, paladin: PaladinAdapter): Promise<boolean> {
    const [series, rd] = [await registered(pool, w.series_code), await registered(pool, 'RD')];
    if (!series || !rd) return wait(w, 'the Series or RD is not active in AssetRegistry');
    if (w.status === 'CANCELLING') return stopStep(w, paladin);

    if (w.status === 'NOTIFIED') {
      if (wibDate(now()) < w.settlement_date) return wait(w, `held until the settlement date ${w.settlement_date}`);
      const problems = await validate(w, paladin);
      if (problems.length) {
        // Refused before locking anything: BI is told, so it recovers its leg now; FAILED once that leg is back.
        const reason = `The bank refused the Award before locking anything: ${problems.join('; ')}`;
        await transaction(pool, async (db) => {
          if (await cancelling(db, w.award_reference, 'FAILED', reason)) await refusal(db, w.award_reference, reason);
        });
        return true;
      }
      await advance(pool, w.award_reference, 'PREPARING');
      return true;
    }

    const attempt = await openAttempt(w);
    const bankAtom = atomSigningIdentity(organization.id, atomRef(attempt));
    /** The bank's own locks: the attempt also tracks BI's DFABI leg, which only BI recovers. */
    const ownLocks = attempt.locks.filter((l) => l.owner === rdSigner);
    const outcome = await atomOutcome(w, attempt, paladin);
    if (outcome !== undefined) return outcome;
    if (recoverable.includes(w.status) && engine.phase(attempt) === 'recovery') {
      if (!ownLocks.length) return end(w, 'CANCELLED', 'Past D_trade before anything was locked', attempt);
      await advance(pool, w.award_reference, 'RECOVERY_PENDING');
      return false;
    }

    if (w.status === 'PREPARING') {
      if (!engine.executable(attempt) && !ownLocks.length) return end(w, 'CANCELLED', 'Past D_trade before anything was locked', attempt);
      // BI's prepared DFABI leg, public on Noto: delegated to the atom, a bank canceller of the atom releases it (T16-B).
      await engine.track(attempt, { lock: { noto: series.noto, lockId: w.dfabi_lock!.lockId, owner: `bi.custodian@${biOrganizationId}`, amount: nominalRaw(w) } });
      let locked: { lockId: string } | undefined;
      const lock = await engine.submit(attempt, 'lock', async (key) => (locked = await paladin.lockNoto(key, rd.noto, rdSigner!, w.settlement_amount)).receipt);
      if (lock.status === 'pending') return wait(w, `the RD lock's outcome is unknown: ${lock.reason ?? 'submitted, not confirmed'}`);
      if (lock.status === 'failed') return end(w, 'FAILED', `The RD core hook refused the RD lock: ${lock.failure}`, attempt);
      locked ??= await paladin.lockNoto(keyOf(attempt, 'lock'), rd.noto, rdSigner!, w.settlement_amount);
      await engine.track(attempt, { lock: { noto: rd.noto, lockId: locked.lockId, owner: rdSigner!, amount: w.settlement_amount } });
      // BI's Treasury Wallet: the sandbox Wallet id of BI's `rd.treasury` function, on BI's node.
      const to = [{ to: `bi.rd.treasury@${biOrganizationId}`, amount: w.settlement_amount }];
      let leg: PreparedLock | undefined;
      const prepare = await engine.submit(attempt, 'prepare', async (key) => (leg = await paladin.prepareUnlock(key, rd.noto, rdSigner!, locked!.lockId, to)).receipt);
      if (prepare.status !== 'success') return wait(w, `the RD leg is not prepared: ${prepare.status === 'failed' ? prepare.failure : 'submitted, not confirmed'}; recovery returns the lock after D_trade`);
      leg ??= await paladin.prepareUnlock(keyOf(attempt, 'prepare'), rd.noto, rdSigner!, locked.lockId, to);
      await engine.track(attempt, { lock: { noto: rd.noto, lockId: leg.lockId, owner: rdSigner!, amount: w.settlement_amount, cancelCall: leg.cancelCall } });
      const executor = (await paladin.resolveSigningIdentity(bankAtom)).toLowerCase();
      const rdLock = { lockId: leg.lockId, spendCall: leg.spendCall, cancelCall: leg.cancelCall, spendOutputs: leg.spendOutputs };
      await transaction(pool, async (db) => {
        await advance(db, w.award_reference, 'PREPARED', { rd_lock: { ...rdLock, noto: rd.noto }, bank_executor: executor });
        await enqueueMessage(db, { messageType: 'award.prepared', recipientOrganizationId: biOrganizationId, correlationId: w.award_reference, schemaVersion: 1, payload: { awardReference: w.award_reference, ...rdLock, executor } });
      });
      return false;
    }

    if (w.status === 'PREPARED') {
      if (!w.atom) return false; // waits for BI's atom
      if (!engine.executable(attempt)) return wait(w, 'past D_trade; the bank does not delegate, recovery returns its lock');
      const holdingAddress = await paladin.resolveSigningIdentity(holding!);
      const problems = await verifyAtom(paladin, besu, w.atom, {
        receive: [{ noto: series.noto, owner: holdingAddress, amount: nominalRaw(w) }],
        give: [w.rd_lock!],
        identity: w.bank_executor!,
        factory,
        deployment: w.atom_transaction!,
        settlement: { kind: 'PRIMARY', seriesInstance: w.series_instance, rdInstance: w.rd_instance, deadline: deadlineSeconds(w), tradeCommitment: w.commitment, guard },
      });
      if (problems.length) return wait(w, `the bank does not delegate: ${problems.join('; ')}`);
      await engine.track(attempt, { atom: { address: w.atom, canceller: bankAtom } });
      await advance(pool, w.award_reference, 'DELEGATING');
      return true;
    }

    if (w.status === 'DELEGATING') {
      if (!engine.executable(attempt)) return wait(w, 'past D_trade; recovery cancels the atom');
      const sent = await engine.submit(attempt, 'delegate', (key) => paladin.delegateLock(key, rd.noto, rdSigner!, w.rd_lock!.lockId, w.atom!));
      if (sent.status !== 'success') return wait(w, `the bank's delegation is not confirmed: ${sent.status === 'failed' ? sent.failure : 'submitted, not confirmed'}`);
      const [dfabi, rdLock] = await Promise.all([paladin.notoLock(series.noto, w.dfabi_lock!.lockId), paladin.notoLock(rd.noto, w.rd_lock!.lockId)]);
      const toAtom = (l: typeof dfabi) => l.active && same(l.spender, w.atom!);
      if (!toAtom(dfabi) || !toAtom(rdLock)) return wait(w, "waits for BI's delegation on the ledger");
      await advance(pool, w.award_reference, 'DELEGATED');
      return true;
    }

    if (w.status === 'LEDGER_SETTLED') {
      const holdingAddress = await paladin.resolveSigningIdentity(holding!);
      const states = await paladin.notoStates(series.noto, w.dfabi_lock!.spendOutputs);
      if (!states.length || states.some((s) => !s.confirmed || !same(s.owner, holdingAddress))) return wait(w, 'the DFABI outputs are not confirmed on this node yet');
      await transaction(pool, async (db) => {
        await advance(db, w.award_reference, 'SETTLED');
        if (w.message_id) await markSettlementFinalized(db, biOrganizationId, w.message_id);
      });
      return false;
    }
    return false; // DELEGATED waits for BI's execution; RECOVERY_PENDING for the engine
  }

  async function run(paladin: PaladinAdapter) {
    if (bi) {
      if (!mockDetp) return;
      await mint(paladin);
      await discover(mockDetp);
      await burnInventory({ pool, paladin, custodian: custodian!, barrier, log });
    }
    const { rows } = await pool.query<{ award_reference: string }>(`SELECT award_reference FROM primary_award WHERE status NOT IN (${finalList}) ORDER BY created_at`);
    // ponytail: the engine runs its handlers one at a time in one backend per Organization; a second replica needs a per-Award lock.
    for (const { award_reference } of rows) {
      for (;;) {
        const w = (await pool.query<AwardRow>(`SELECT ${columns} FROM primary_award WHERE award_reference = $1`, [award_reference])).rows[0]!;
        if (finalStatuses.includes(w.status)) break;
        try {
          if (!(await (bi ? biStep(w, paladin) : bankStep(w, paladin)))) break;
        } catch (err) {
          await pool.query('UPDATE primary_award SET failure = $2, updated_at = now() WHERE award_reference = $1', [
            award_reference,
            `${w.status}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
          ]);
          log.warn({ errorCategory: 'primary-award-step-failed' }, 'Primary Award step failed; it is retried');
          break;
        }
      }
    }
  }

  return {
    start() {
      engine.register({
        operationType,
        async run() {
          if (paladin) await run(paladin);
        },
        /** Recovery returned every lock without a settlement: the Award ends CANCELLED. */
        async ended(attempt) {
          if (attempt.status !== 'CANCELLED') return;
          const w = (await pool.query<AwardRow>(`SELECT ${columns} FROM primary_award WHERE award_reference = $1`, [attempt.businessReference])).rows[0];
          if (w) await end(w, 'CANCELLED', 'Not settled by D_trade: recovery returned every lock to its owner', attempt);
        },
      });
    },
  };
}

const awardSchema = {
  type: 'object',
  required: ['awardReference', 'organizationId', 'auctionId', 'seriesCode', 'trancheReference', 'nominal', 'price', 'settlementAmount', 'settlementDate', 'status', 'history'],
  properties: {
    awardReference: { type: 'string' },
    organizationId: { type: 'string', description: 'The winning bank' },
    auctionId: { type: 'string', format: 'uuid' },
    seriesCode: { type: 'string' },
    trancheReference: { type: 'string' },
    nominal: { type: 'string', description: 'Rupiah' },
    price: { type: 'string', description: 'Percent of face' },
    settlementAmount: { type: 'string', description: 'RD, raw ledger units (scale 4)' },
    settlementDate: { type: 'string', format: 'date' },
    deadline: { type: 'string', format: 'date-time', description: 'D_trade: the atom deadline' },
    status: { type: 'string', enum: awardStatuses },
    history: { type: 'array', items: { type: 'object', required: ['status', 'at'], properties: { status: { type: 'string' }, at: { type: 'string' } } } },
    dfabiLockId: { type: ['string', 'null'] },
    rdLockId: { type: ['string', 'null'] },
    atom: { type: ['string', 'null'], description: 'The RestrictedAtom on Besu' },
    failure: { type: ['string', 'null'] },
    finality: { type: ['object', 'null'], properties: { atom: { type: 'string' }, transactionHash: { type: ['string', 'null'] }, blockNumber: { type: ['integer', 'null'] } } },
    attempt: {
      type: ['object', 'null'],
      properties: {
        attemptNumber: { type: 'integer' },
        status: { type: 'string' },
        deadline: { type: 'string', format: 'date-time' },
        escalatedAt: { type: ['string', 'null'] },
        locks: { type: 'array', items: { type: 'object', properties: { noto: { type: 'string' }, lockId: { type: 'string' }, amount: { type: 'string' } } } },
        transactions: { type: 'object', additionalProperties: { type: 'object', properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } } },
      },
    },
  },
} as const;

const balancesSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['seriesCode', 'noto'],
    properties: {
      seriesCode: { type: 'string' },
      noto: { type: 'string' },
      wallet: { type: 'string', description: "A bank's DFABI Holding Wallet" },
      balance: { type: 'string', description: "The bank's holding, raw ledger units" },
      issuerInventory: { type: 'string', description: "BI: what bi.custodian still holds, raw ledger units; never circulating supply" },
      circulatingSupply: { type: 'string', description: 'BI: canonical supply outside the Custodian Wallet, raw ledger units' },
    },
  },
} as const;

/** The Primary Awards this Organization settles, and DFABI balances from canonical Noto state on its own node. */
export async function primaryAwardRoutes(app: FastifyInstance, { pool, paladin, organization }: { pool: pg.Pool; paladin?: PaladinAdapter; organization: OrganizationConfig }) {
  const access = organization.role === 'bi' ? (['bi.operator', 'bi.approver', 'bi.supervisor'] as const) : (['bank.operator', 'bank.approver', 'bank.viewer'] as const);

  app.get(
    '/v1/primary-awards',
    {
      config: { access },
      schema: { summary: 'Primary Award settlements, newest first: status from the ledger, legs, atom and Settlement Attempt', response: { 200: { type: 'array', items: awardSchema }, ...errors } },
    },
    // ponytail: unpaged; a sandbox settles a handful of Awards per Tranche.
    async () => {
      const { rows } = await pool.query<AwardRow & { attempt: Attempt | null }>(
        `SELECT w.*, w.settlement_date::text AS settlement_date, w.nominal::text AS nominal, w.settlement_amount::text AS settlement_amount,
                (SELECT to_jsonb(a) FROM settlement_attempt a WHERE a.operation_type = $1 AND a.business_reference = w.award_reference ORDER BY attempt_number DESC LIMIT 1) AS attempt
           FROM primary_award w ORDER BY w.created_at DESC, w.award_reference`,
        [operationType],
      );
      return rows.map((w) => {
        const a = w.attempt as unknown as Record<string, unknown> | null;
        return {
          awardReference: w.award_reference,
          organizationId: w.organization_id,
          auctionId: w.auction_id,
          seriesCode: w.series_code,
          trancheReference: w.tranche_reference,
          nominal: w.nominal,
          price: w.price,
          settlementAmount: w.settlement_amount,
          settlementDate: w.settlement_date,
          deadline: w.deadline.toISOString(),
          status: w.status,
          history: w.history,
          dfabiLockId: w.dfabi_lock?.lockId ?? null,
          rdLockId: w.rd_lock?.lockId ?? null,
          atom: w.atom,
          failure: w.failure,
          finality: w.finality,
          attempt: a && {
            attemptNumber: a.attempt_number,
            status: a.status,
            deadline: new Date(a.deadline as string).toISOString(),
            escalatedAt: a.escalated_at ?? null,
            locks: a.locks,
            transactions: a.transactions,
          },
        };
      });
    },
  );

  if (organization.role === 'bank') {
    app.post<{ Params: { awardReference: string } }>(
      '/v1/primary-awards/:awardReference/cancel',
      {
        config: { access: ['bank.operator'] },
        schema: {
          summary: 'Cancel a Primary Award before its atom is final (T16-B): BI is told, and each side recovers its own lock',
          params: { type: 'object', required: ['awardReference'], properties: { awardReference: { type: 'string', maxLength: 100 } } },
          response: { 202: { type: 'object', required: ['awardReference', 'status'], properties: { awardReference: { type: 'string' }, status: { type: 'string' } } }, ...errors },
        },
      },
      async (request, reply) => {
        const ref = request.params.awardReference;
        const target = `primary-award ${ref}`;
        const reason = 'Cancelled by a Bank Operator';
        const stopped = await transaction(pool, async (db) => {
          if (!(await cancelling(db, ref, 'CANCELLED', reason, organization.id))) return false;
          await refusal(db, ref, reason);
          await audit(db, request, 'cancel-primary-award', 'allowed', target);
          return true;
        });
        if (!stopped) await refuse(pool, request, 'cancel-primary-award', target, new Problem(409, 'award-not-cancellable', 'Only a Primary Award whose atom is not final can be cancelled'));
        return reply.code(202).send({ awardReference: ref, status: 'CANCELLING' });
      },
    );
  }

  app.get(
    '/v1/dfabi/balances',
    {
      config: { access },
      schema: {
        summary: "DFABI per Series from canonical Noto state on this Organization's node: a bank's holding; for BI, issuer inventory and circulating supply",
        response: { 200: balancesSchema, ...errors, 503: problemResponse },
      },
    },
    async () => {
      if (!paladin) throw new Problem(503, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const { rows } = await pool.query<{ series_code: string; noto_address: string }>(
        // Held until redeemed (spec §5.11): a Series past its trading cutoff is still held; a RETIRED one holds nothing.
        `SELECT series_code, noto_address FROM registry_instance WHERE series_code <> 'RD' AND status IN ('ACTIVE', 'TRADING_CLOSED', 'MATURED') ORDER BY series_code`,
      );
      if (organization.role === 'bank') {
        const w = organization.wallets.find((x) => x.function === 'dfabi.holding')!;
        return Promise.all(rows.map(async (r) => ({ seriesCode: r.series_code, noto: r.noto_address, wallet: w.id, balance: await paladin.notoBalance(r.noto_address, w.signingIdentity) })));
      }
      const custodianName = organization.wallets.find((x) => x.function === 'custodian')!.signingIdentity;
      const custodianAddress = (await paladin.resolveSigningIdentity(custodianName)).toLowerCase();
      return Promise.all(
        rows.map(async (r) => {
          // Locked coins stay their owner's: an Award in flight is still issuer inventory until its atom executes.
          const supply = await paladin.notoSupply(r.noto_address);
          const inventory = BigInt(Object.entries(supply.balances).find(([owner]) => same(owner, custodianAddress))?.[1] ?? '0');
          return { seriesCode: r.series_code, noto: r.noto_address, issuerInventory: inventory.toString(), circulatingSupply: (BigInt(supply.total) - inventory).toString() };
        }),
      );
    },
  );
}
