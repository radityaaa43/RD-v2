// Secondary Settlement (spec §5.7, §5.8, ADR-0009): two banks agree a trade by signed Business Messages that BI never sees,
// then settle it FoP (one plain Noto transfer `<seller>.dfabi.holding` → `<buyer>.dfabi.holding`, no atom, no RD leg) or
// DvP (one RestrictedAtom: DFABI seller → buyer against RD buyer → seller, both legs or neither).
//
// - Agreement: the seller's Bank Operator makes a `trade.proposal` Instruction and its Bank Approver approves it; the seller
//   sends the signed trade.proposal (one version, with its TradeProposal commitment and the Business Calendar version in
//   effect on the settlement date) to the buyer only. Each change of terms is a new version: an acceptance of an earlier
//   one never covers it. The buyer checks the commitment, the Asset Instance in AssetRegistry and the calendar version (and
//   for DvP recomputes the amounts from the Series terms on its own IPFS node), then its Bank Operator and Bank Approver
//   accept (trade.acceptance, binding the version and its commitment) or reject it.
// - DvP amounts are computed off-ledger in exact arithmetic (src/trade-pricing.ts): Nominal × clean price / 100 plus
//   accrued interest; both sides must hold exactly the same Settlement Amount before acceptance (AC-09.1). A Series with
//   coupons is priced cum-coupon: its trade deadline D_trade, set by the seller, may not pass the next Record Date
//   checkpoint, and the buyer verifies that before accepting and again, through the atom's guard deadline, before it
//   delegates (AC-09.3). Past it the trade ends; the parties renegotiate as a new version.
// - FoP settlement: the seller's backend creates the transfer only after verifying the acceptance against its current
//   version, and never at or after the FoP trade deadline (EXPIRED). On BI's notary the DFABI hook and the public
//   settlement guard check the Series' trading cutoff and freeze window on Besu time in the same transaction; a revert
//   ends the trade FAILED. PROPOSED → ACCEPTED → TRANSFER_PENDING → LEDGER_SETTLED (receipt) → SETTLED (confirmed block).
//   The seller then sends trade.transfer; the buyer checks the outputs it holds on its own node before it records SETTLED.
// - DvP settlement, one Settlement Attempt per side (Recovery Engine handler `dfabi.secondary-dvp`): the seller locks the
//   Nominal and prepares it to the buyer, then sends its leg, its per-atom identity and its signed acceptance of the RD
//   until D_trade, without which the RD hook refuses the buyer's lock (trade.prepared). The buyer checks the
//   prepared DFABI outputs addressed to it on its own node (T15), locks the Settlement Amount and prepares it to the
//   seller (trade.prepared back). The seller checks the RD leg on its own node, creates the atom (settlement guard
//   SECONDARY with D_trade, DFABI spendLock, RD spendLock; executors seller, buyer and BI; cancellers seller and buyer
//   only), verifies it and sends it (trade.atom). Each side verifies the atom before it delegates its own lock; once both
//   are delegated the seller executes. The guard refuses execution at or after D_effective = min(D_trade, cutoff, freeze)
//   and inside a freeze window. Either bank may cancel (CANCELLING; trade.cancellation tells the other): its engine cancels
//   the atom and returns its own lock. Past D_trade plus the grace period each engine returns what was not settled
//   (RECOVERY_PENDING → CANCELLED). Nothing locked: EXPIRED past the deadline, FAILED when a check or the hook refuses.
import { randomBytes } from 'node:crypto';
import { percentUnits } from '@rd-v2/convention';
import { hexlify, ZeroHash } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { atomSigningIdentity, verifyAtom } from './atoms.ts';
import type { BesuAdapter } from './besu.ts';
import { audit } from './audit.ts';
import type { Envelope } from './business-message.ts';
import { isBusinessDay, versionInEffect, type CalendarVersion } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { notoDataCommitment, tradeCommitment } from './commitments.ts';
import { biOrganizationId, holdingWallet, ledgerUnitsPerRupiah, settlementWallet, type OrganizationConfig } from './config.ts';
import { transaction } from './db.ts';
import { assertOperable } from './integrity.ts';
import type { IpfsAdapter } from './ipfs.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import { lockPurposes, type PaladinAdapter, type PreparedLock } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { acceptanceData, rdDigests } from './rd-terms.ts';
import { defaultRecoveryGracePeriodMs, type Attempt, type RecoveryEngine } from './recovery.ts';
import { cumCouponBound, seriesTerms, tradeAmounts } from './trade-pricing.ts';

export const tradeStatuses = [
  'PROPOSED',
  'ACCEPTED',
  'TRANSFER_PENDING',
  'PREPARING',
  'PREPARED',
  'DELEGATING',
  'DELEGATED',
  'EXECUTING',
  'LEDGER_SETTLED',
  'SETTLED',
  'REJECTED',
  'EXPIRED',
  'CANCELLING',
  'RECOVERY_PENDING',
  'CANCELLED',
  'FAILED',
] as const;
type TradeStatus = (typeof tradeStatuses)[number];
const finalStatuses: TradeStatus[] = ['SETTLED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'FAILED'];
const finalList = finalStatuses.map((s) => `'${s}'`).join(', ');
/** The seller changes its proposal only before anything is transferred or locked. */
const revisable: TradeStatus[] = ['PROPOSED', 'ACCEPTED', 'REJECTED'];
/** DvP: what either bank may still cancel, and what recovery past D_trade may still end without a settlement. */
const cancellable: TradeStatus[] = ['ACCEPTED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'RECOVERY_PENDING'];
const cancellableList = cancellable.map((s) => `'${s}'`).join(', ');

const fopOperation = 'dfabi.secondary-fop';
const dvpOperation = 'dfabi.secondary-dvp';

type Leg = Pick<PreparedLock, 'lockId' | 'spendCall' | 'cancelCall' | 'spendOutputs'>;

interface TradeRow {
  trade_id: string;
  side: 'SELL' | 'BUY';
  seller: string;
  buyer: string;
  series_code: string;
  series_instance: string;
  settlement_mode: 'FOP' | 'DVP';
  version: number;
  nominal: string;
  settlement_date: string;
  calendar_version: number;
  deadline: Date;
  salt: string;
  /** The NotoData commitment's own salt, set once the transfer is about to be created. */
  noto_data_salt: string | null;
  commitment: string;
  status: TradeStatus;
  history: { status: TradeStatus; version: number; at: string }[];
  acceptance: { version: number; commitment: string; messageId?: string } | null;
  failure: string | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  /** DvP only. */
  rd_instance: string | null;
  clean_price: string | null;
  accrued_interest: string | null;
  settlement_amount: string | null;
  dfabi_lock: Leg | null;
  rd_lock: Leg | null;
  /** The seller's acceptance of the RD on its way to it, until D_trade (ADR-0025). */
  rd_acceptance: { nonce: string; signature: string } | null;
  seller_executor: string | null;
  buyer_executor: string | null;
  atom: string | null;
  atom_transaction: string | null;
  created_at: Date;
}

const columns = `*, settlement_date::text AS settlement_date, nominal::text AS nominal, clean_price::text AS clean_price,
  accrued_interest::text AS accrued_interest, settlement_amount::text AS settlement_amount`;
const nominalRaw = (nominal: string) => (BigInt(nominal) * ledgerUnitsPerRupiah).toString();
const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** One trade version, one atom: the per-atom Signing Identities of both banks and BI are named after it. */
const atomRef = (t: Pick<TradeRow, 'trade_id' | 'version'>) => `${t.trade_id}-${t.version}`;

const commitmentOf = (
  chainId: number,
  t: Pick<TradeRow, 'trade_id' | 'version' | 'seller' | 'buyer' | 'series_instance' | 'settlement_mode' | 'nominal' | 'settlement_date' | 'deadline' | 'calendar_version' | 'salt'> &
    Partial<Pick<TradeRow, 'rd_instance' | 'clean_price' | 'accrued_interest' | 'settlement_amount'>>,
) =>
  tradeCommitment(chainId, {
    tradeId: t.trade_id,
    version: t.version,
    seller: t.seller,
    buyer: t.buyer,
    seriesInstance: t.series_instance,
    rdInstance: t.rd_instance ?? ZeroHash,
    settlementMode: t.settlement_mode,
    nominal: nominalRaw(t.nominal),
    cleanPrice: t.clean_price ? percentUnits(t.clean_price).toString() : '0',
    accruedInterest: t.accrued_interest ?? '0',
    settlementAmount: t.settlement_amount ?? '0',
    settlementDate: t.settlement_date,
    deadline: seconds(t.deadline),
    calendarVersion: t.calendar_version,
    salt: t.salt,
  });

/**
 * Moves a trade to `status`, recording it with its version in the history; progress clears the last failure. An ended trade
 * never moves again, and a CANCELLING one only to its end or to the settlement of an atom that went final anyway: a step that
 * read the trade before a cancellation landed never overwrites it (T27-B). Whether the trade moved.
 */
async function advance(db: pg.Pool | pg.PoolClient, tradeId: string, status: TradeStatus, set: Record<string, unknown> = {}) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'version', version, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE trade_id = $1 AND status NOT IN (${finalList})
        AND (status <> 'CANCELLING' OR $2 IN ('CANCELLED', 'FAILED', 'EXPIRED', 'LEDGER_SETTLED'))`,
    [tradeId, status, ...Object.values(set)],
  );
  return !!rowCount;
}

/** An active Asset Instance as AssetRegistry shows it to this bank. */
async function registered(db: pg.Pool | pg.PoolClient, seriesCode: string) {
  const { rows } = await db.query<{ instance_id: string; noto_address: string; terms_manifest_cid: string }>(
    `SELECT instance_id, noto_address, terms_manifest_cid FROM registry_instance WHERE series_code = $1 AND status = 'ACTIVE'`,
    [seriesCode],
  );
  return rows[0] && { instanceId: rows[0].instance_id.toLowerCase(), noto: rows[0].noto_address, termsManifestCid: rows[0].terms_manifest_cid };
}

const findTrade = async (db: pg.Pool | pg.PoolClient, tradeId: string, side: 'SELL' | 'BUY', lock = false) =>
  (await db.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1 AND side = $2${lock ? ' FOR UPDATE' : ''}`, [tradeId, side])).rows[0];

/**
 * What a DvP must agree on, from the Series terms this bank reads from its own IPFS node (spec §5.8): the RD Asset Instance,
 * accrued interest and Settlement Amount. Refuses a price that is not whole sen, a settlement date past the next coupon's
 * Record Date and, for a trade priced cum-coupon, a deadline past that Record Date's checkpoint.
 */
async function dvpTerms(
  db: pg.Pool | pg.PoolClient,
  ipfs: IpfsAdapter | undefined,
  calendar: CalendarVersion,
  p: { termsManifestCid: string; settlementDate: string; nominal: string; cleanPrice: string; deadline: Date },
) {
  const rd = await registered(db, 'RD');
  if (!rd) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance in AssetRegistry');
  if (!ipfs) throw new Problem(409, 'terms-unavailable', 'This bank has no IPFS node to read the Series terms from');
  const terms = await seriesTerms(ipfs, p.termsManifestCid).catch((err: unknown) => {
    throw new Problem(502, 'terms-unverified', `The Series terms could not be read and verified: ${err instanceof Error ? err.message : String(err)}`);
  });
  const amounts = tradeAmounts(terms, p.settlementDate, p.nominal, p.cleanPrice);
  if (!amounts) throw new Problem(422, 'price-not-whole-sen', 'Nominal × clean price / 100 is not whole sen: agree another price');
  const bound = cumCouponBound(terms, calendar, p.settlementDate);
  if (bound === 'ex-coupon') throw new Problem(409, 'settlement-ex-coupon', 'The settlement date is past the next Record Date: a trade priced cum-coupon cannot settle ex-coupon');
  if (bound && p.deadline > bound.checkpoint) {
    throw new Problem(409, 'deadline-crosses-record-date', `A trade priced cum-coupon must settle before the Record Date checkpoint at ${bound.checkpoint.toISOString()}`);
  }
  return { rdInstance: rd.instanceId, ...amounts };
}

// ---- Instructions (operations.ts) ----

export interface ProposalPayload {
  /** Absent for a new trade; present, a new version of that trade. */
  tradeId?: string;
  buyer: string;
  seriesCode: string;
  settlementMode: 'FOP' | 'DVP';
  nominal: string;
  /** DvP only: percent of face. */
  cleanPrice?: string;
  settlementDate: string;
  deadline: string;
}

export const proposalPayload = {
  type: 'object',
  required: ['buyer', 'seriesCode', 'settlementMode', 'nominal', 'settlementDate', 'deadline'],
  additionalProperties: false,
  properties: {
    tradeId: { type: 'string', format: 'uuid', description: 'A trade of this bank to propose again as a new version; absent for a new trade' },
    buyer: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 50, description: 'The buying bank (Organization id); its DFABI Holding Wallet receives' },
    seriesCode: { type: 'string', minLength: 1, maxLength: 100 },
    settlementMode: { type: 'string', enum: ['FOP', 'DVP'] },
    nominal: { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Rupiah' },
    cleanPrice: { type: 'string', pattern: '^[0-9]{1,3}(\\.[0-9]{1,5})?$', description: 'DvP only: the agreed clean price, percent of face, at most five decimals' },
    settlementDate: { type: 'string', format: 'date' },
    deadline: { type: 'string', format: 'date-time', description: 'The trade deadline: no FoP transfer at or after it; for DvP, D_trade, the atom deadline' },
  },
} as const;

export const responsePayload = (reason: boolean) =>
  ({
    type: 'object',
    required: ['tradeId', 'version', ...(reason ? ['reason'] : [])],
    additionalProperties: false,
    properties: {
      tradeId: { type: 'string', format: 'uuid' },
      version: { type: 'integer', minimum: 1, description: 'The proposal version answered: never a later one' },
      ...(reason ? { reason: { type: 'string', minLength: 1, maxLength: 500 } } : {}),
    },
  }) as const;

/** What a Trade Proposal needs before it may leave: another bank, an operable active Series, a business day, a future deadline; DvP its agreed amounts. */
export async function checkProposal(db: pg.Pool | pg.PoolClient, p: ProposalPayload, organization: OrganizationConfig, now: Date, ipfs?: IpfsAdapter, lock = false) {
  if (p.buyer === organization.id || p.buyer === biOrganizationId) throw new Problem(409, 'counterparty-not-allowed', 'A Trade Proposal goes to another bank, never to this bank or BI');
  if (p.settlementMode === 'DVP' && !p.cleanPrice) throw new Problem(422, 'clean-price-required', 'A DvP Trade Proposal names its clean price');
  await assertOperable(db, p.seriesCode);
  const series = await registered(db, p.seriesCode);
  if (!series) throw new Problem(409, 'series-not-active', 'The Series has no active Asset Instance in AssetRegistry');
  if (new Date(p.deadline) <= now) throw new Problem(409, 'trade-deadline-passed', 'The trade deadline has passed');
  const calendar = versionInEffect(await heldVersions(db), p.settlementDate);
  if (!calendar) throw new Problem(409, 'no-calendar-version', 'This bank holds no Business Calendar version in effect on the settlement date');
  if (!isBusinessDay(calendar, p.settlementDate)) throw new Problem(409, 'not-a-business-day', 'The settlement date is not a business day');
  const dvp =
    p.settlementMode === 'DVP'
      ? await dvpTerms(db, ipfs, calendar, { termsManifestCid: series.termsManifestCid, settlementDate: p.settlementDate, nominal: p.nominal, cleanPrice: p.cleanPrice!, deadline: new Date(p.deadline) })
      : undefined;
  let previous: TradeRow | undefined;
  if (p.tradeId) {
    previous = await findTrade(db, p.tradeId, 'SELL', lock);
    if (!previous || previous.buyer !== p.buyer || previous.series_code !== p.seriesCode || !revisable.includes(previous.status)) {
      throw new Problem(409, 'trade-not-revisable', 'Only a trade of this bank with the same buyer and Series, not yet transferred or locked, takes a new version');
    }
  }
  return { series, calendar, previous, dvp };
}

/** On approval: records the version and puts the signed trade.proposal in the outbox, both or neither. */
export async function approveProposal(db: pg.PoolClient, instruction: { id: string; payload: object }, organization: OrganizationConfig, chainId: number, now: Date, ipfs?: IpfsAdapter) {
  const p = instruction.payload as ProposalPayload;
  const { series, calendar, previous, dvp } = await checkProposal(db, p, organization, now, ipfs, true);
  const t = {
    trade_id: p.tradeId ?? instruction.id,
    version: (previous?.version ?? 0) + 1,
    seller: organization.id,
    buyer: p.buyer,
    series_instance: series.instanceId,
    settlement_mode: p.settlementMode,
    nominal: p.nominal,
    settlement_date: p.settlementDate,
    deadline: new Date(p.deadline),
    calendar_version: calendar.version,
    salt: hexlify(randomBytes(32)),
    rd_instance: dvp?.rdInstance ?? null,
    clean_price: dvp ? p.cleanPrice! : null,
    accrued_interest: dvp?.accruedInterest ?? null,
    settlement_amount: dvp?.settlementAmount ?? null,
  };
  const commitment = commitmentOf(chainId, t);
  await db.query(
    `INSERT INTO secondary_trade (trade_id, side, seller, buyer, series_code, series_instance, settlement_mode, version, nominal, settlement_date, calendar_version, deadline, salt, commitment,
       status, history, rd_instance, clean_price, accrued_interest, settlement_amount)
     VALUES ($1, 'SELL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PROPOSED', jsonb_build_array(jsonb_build_object('status', 'PROPOSED', 'version', $7::int, 'at', now())), $14, $15, $16, $17)
     ON CONFLICT (trade_id) DO UPDATE SET version = excluded.version, settlement_mode = excluded.settlement_mode, nominal = excluded.nominal, settlement_date = excluded.settlement_date,
       calendar_version = excluded.calendar_version, deadline = excluded.deadline, salt = excluded.salt, commitment = excluded.commitment, status = 'PROPOSED',
       rd_instance = excluded.rd_instance, clean_price = excluded.clean_price, accrued_interest = excluded.accrued_interest, settlement_amount = excluded.settlement_amount,
       acceptance = NULL, failure = NULL, history = secondary_trade.history || excluded.history, updated_at = now()`,
    [
      t.trade_id,
      t.seller,
      t.buyer,
      p.seriesCode,
      t.series_instance,
      t.settlement_mode,
      t.version,
      t.nominal,
      t.settlement_date,
      t.calendar_version,
      t.deadline,
      t.salt,
      commitment,
      t.rd_instance,
      t.clean_price,
      t.accrued_interest,
      t.settlement_amount,
    ],
  );
  await enqueueMessage(db, {
    messageType: 'trade.proposal',
    recipientOrganizationId: t.buyer,
    correlationId: t.trade_id,
    schemaVersion: 1,
    payload: {
      tradeId: t.trade_id,
      version: t.version,
      seller: t.seller,
      buyer: t.buyer,
      seriesCode: p.seriesCode,
      seriesInstance: t.series_instance,
      rdInstance: t.rd_instance ?? ZeroHash,
      settlementMode: t.settlement_mode,
      nominal: t.nominal,
      cleanPrice: t.clean_price ?? '0',
      accruedInterest: t.accrued_interest ?? '0',
      settlementAmount: t.settlement_amount ?? '0',
      settlementDate: t.settlement_date,
      calendarVersion: t.calendar_version,
      deadline: seconds(t.deadline),
      salt: t.salt,
      commitment,
    },
  });
}

/** The buyer answers only the proposal's current version, while it is open and before its deadline. */
export async function checkResponse(db: pg.Pool | pg.PoolClient, p: { tradeId: string; version: number }, now: Date, lock = false) {
  const t = await findTrade(db, p.tradeId, 'BUY', lock);
  if (!t) throw new Problem(404, 'trade-not-found', 'No Trade Proposal with this trade id reached this bank');
  if (t.version !== p.version) throw new Problem(409, 'proposal-superseded', `The seller changed the proposal: version ${t.version} is current`);
  if (t.status !== 'PROPOSED') throw new Problem(409, 'trade-not-open', `The trade is ${t.status}`);
  if (t.deadline <= now) throw new Problem(409, 'trade-deadline-passed', 'The trade deadline has passed');
  return t;
}

/** On approval of the buyer's acceptance or rejection: the trade's status and the signed answer, both or neither. */
export async function approveResponse(db: pg.PoolClient, instruction: { payload: object }, accept: boolean, now: Date) {
  const p = instruction.payload as { tradeId: string; version: number; reason?: string };
  const t = await checkResponse(db, p, now, true);
  if (accept) {
    await advance(db, t.trade_id, 'ACCEPTED', { acceptance: { version: t.version, commitment: t.commitment } });
    await enqueueMessage(db, { messageType: 'trade.acceptance', recipientOrganizationId: t.seller, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, commitment: t.commitment } });
  } else {
    await advance(db, t.trade_id, 'REJECTED');
    await db.query('UPDATE secondary_trade SET failure = $2 WHERE trade_id = $1', [t.trade_id, `Rejected by this bank: ${p.reason}`.slice(0, 500)]);
    await enqueueMessage(db, { messageType: 'trade.rejection', recipientOrganizationId: t.seller, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, reason: p.reason! } });
  }
}

// ---- Business Messages (messaging.ts) ----

/** Negotiation is bank to bank only (spec §5.8): BI's backend takes no trade message. */
const notForBi = (m: Messaging, e: Envelope) => {
  if (m.organizationId !== biOrganizationId) return false;
  console.error(JSON.stringify({ alert: 'trade-message-at-bi', messageType: e.messageType, senderOrganizationId: e.senderOrganizationId }));
  return true;
};

/**
 * trade.proposal on the buyer: a later version replaces the earlier one, which an acceptance no longer covers. A proposal
 * this bank cannot verify (for DvP: amounts it does not compute the same, a deadline past the Record Date checkpoint) is
 * recorded REJECTED and answered with trade.rejection.
 */
export async function receiveTradeProposal(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const p = e.payload as {
    tradeId: string;
    version: number;
    seller: string;
    buyer: string;
    seriesCode: string;
    seriesInstance: string;
    rdInstance: string;
    settlementMode: 'FOP' | 'DVP';
    nominal: string;
    cleanPrice: string;
    accruedInterest: string;
    settlementAmount: string;
    settlementDate: string;
    calendarVersion: number;
    deadline: number;
    salt: string;
    commitment: string;
  };
  if (p.seller !== e.senderOrganizationId || p.buyer !== m.organizationId) {
    console.error(JSON.stringify({ alert: 'trade-proposal-misaddressed', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const previous = (await db.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1 FOR UPDATE`, [p.tradeId])).rows[0];
  if (previous && (previous.side !== 'BUY' || previous.seller !== p.seller || previous.version >= p.version || !revisable.includes(previous.status))) return;
  const dvp = p.settlementMode === 'DVP';
  const t = {
    trade_id: p.tradeId,
    version: p.version,
    seller: p.seller,
    buyer: p.buyer,
    series_instance: p.seriesInstance.toLowerCase(),
    settlement_mode: p.settlementMode,
    nominal: p.nominal,
    settlement_date: p.settlementDate,
    deadline: new Date(p.deadline * 1000),
    calendar_version: p.calendarVersion,
    salt: p.salt,
    rd_instance: dvp ? p.rdInstance.toLowerCase() : null,
    clean_price: dvp ? p.cleanPrice : null,
    accrued_interest: dvp ? p.accruedInterest : null,
    settlement_amount: dvp ? p.settlementAmount : null,
  };
  let problem: string | undefined;
  const series = await registered(db, p.seriesCode);
  if (!same(commitmentOf(m.chainId, t), p.commitment)) problem = 'The commitment does not match the proposed terms';
  else if (series?.instanceId !== t.series_instance) problem = 'The Asset Instance is not the active one of the Series in AssetRegistry';
  else if ((await checkCalendarVersion(m, { calendarVersion: p.calendarVersion, businessDate: p.settlementDate })) === 'mismatch') {
    problem = `The proposal names Business Calendar version ${p.calendarVersion}, not the one in effect on ${p.settlementDate}`;
  } else if (dvp) {
    // AC-09.1: this bank computes the amounts itself, from the terms on its own IPFS node, and holds exactly the proposal's.
    try {
      const calendar = versionInEffect(await heldVersions(db), p.settlementDate)!;
      const agreed = await dvpTerms(db, m.ipfs, calendar, { termsManifestCid: series.termsManifestCid, settlementDate: p.settlementDate, nominal: p.nominal, cleanPrice: p.cleanPrice, deadline: t.deadline });
      if (agreed.rdInstance !== t.rd_instance) problem = 'The RD Asset Instance is not the active one in AssetRegistry';
      else if (agreed.accruedInterest !== p.accruedInterest || agreed.settlementAmount !== p.settlementAmount) {
        problem = `This bank computes accrued interest ${agreed.accruedInterest} and Settlement Amount ${agreed.settlementAmount}, not the proposal's ${p.accruedInterest} and ${p.settlementAmount}`;
      }
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      problem = err.message;
    }
  }
  const status: TradeStatus = problem ? 'REJECTED' : 'PROPOSED';
  await db.query(
    `INSERT INTO secondary_trade (trade_id, side, seller, buyer, series_code, series_instance, settlement_mode, version, nominal, settlement_date, calendar_version, deadline, salt, commitment,
       status, history, failure, rd_instance, clean_price, accrued_interest, settlement_amount)
     VALUES ($1, 'BUY', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, jsonb_build_array(jsonb_build_object('status', $14::text, 'version', $7::int, 'at', now())), $15, $16, $17, $18, $19)
     ON CONFLICT (trade_id) DO UPDATE SET version = excluded.version, settlement_mode = excluded.settlement_mode, nominal = excluded.nominal, settlement_date = excluded.settlement_date,
       calendar_version = excluded.calendar_version, deadline = excluded.deadline, salt = excluded.salt, commitment = excluded.commitment, status = excluded.status,
       rd_instance = excluded.rd_instance, clean_price = excluded.clean_price, accrued_interest = excluded.accrued_interest, settlement_amount = excluded.settlement_amount,
       dfabi_lock = NULL, seller_executor = NULL, rd_acceptance = NULL, acceptance = NULL, failure = excluded.failure, history = secondary_trade.history || excluded.history, updated_at = now()`,
    [
      t.trade_id,
      t.seller,
      t.buyer,
      p.seriesCode,
      t.series_instance,
      t.settlement_mode,
      t.version,
      t.nominal,
      t.settlement_date,
      t.calendar_version,
      t.deadline,
      t.salt,
      p.commitment,
      status,
      problem?.slice(0, 500) ?? null,
      t.rd_instance,
      t.clean_price,
      t.accrued_interest,
      t.settlement_amount,
    ],
  );
  if (problem) {
    await enqueueMessage(db, { messageType: 'trade.rejection', recipientOrganizationId: t.seller, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, reason: problem.slice(0, 500) } });
  }
}

/** trade.acceptance on the seller: taken only from the buyer, for the current version and its exact commitment. */
export async function receiveTradeAcceptance(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const a = e.payload as { tradeId: string; version: number; commitment: string };
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET status = 'ACCEPTED', acceptance = $5, failure = NULL, updated_at = now(),
            history = history || jsonb_build_array(jsonb_build_object('status', 'ACCEPTED', 'version', version, 'at', now()))
      WHERE trade_id = $1 AND side = 'SELL' AND buyer = $2 AND status = 'PROPOSED' AND version = $3 AND lower(commitment) = lower($4)`,
    [a.tradeId, e.senderOrganizationId, a.version, a.commitment, { version: a.version, commitment: a.commitment.toLowerCase(), messageId: e.messageId }],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-acceptance-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** trade.rejection on the seller: the buyer's answer to the current version ends the trade REJECTED. */
export async function receiveTradeRejection(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const r = e.payload as { tradeId: string; version: number; reason: string };
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET status = 'REJECTED', failure = $4, updated_at = now(),
            history = history || jsonb_build_array(jsonb_build_object('status', 'REJECTED', 'version', version, 'at', now()))
      WHERE trade_id = $1 AND side = 'SELL' AND buyer = $2 AND status = 'PROPOSED' AND version = $3`,
    [r.tradeId, e.senderOrganizationId, r.version, `Rejected by the buyer: ${r.reason}`.slice(0, 500)],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-rejection-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** trade.transfer on the buyer: the seller's transfer, which the buyer then checks on its own node. */
export async function receiveTradeTransfer(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const x = e.payload as { tradeId: string; version: number; transactionHash: string; blockNumber: number };
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET status = 'LEDGER_SETTLED', finality = $4, failure = NULL, updated_at = now(),
            history = history || jsonb_build_array(jsonb_build_object('status', 'LEDGER_SETTLED', 'version', version, 'at', now()))
      WHERE trade_id = $1 AND side = 'BUY' AND seller = $2 AND status = 'ACCEPTED' AND version = $3 AND settlement_mode = 'FOP'`,
    [x.tradeId, e.senderOrganizationId, x.version, { transactionHash: x.transactionHash.toLowerCase(), blockNumber: x.blockNumber }],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-transfer-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/**
 * trade.prepared, DvP: a counterparty's prepared leg and per-atom identity, taken once for the current version. From the
 * seller (its DFABI leg) while the buyer has accepted; from the buyer (its RD leg) while the seller waits for it.
 */
export async function receiveTradePrepared(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const p = e.payload as { tradeId: string; version: number; lockId: string; spendCall: string; cancelCall: string; spendOutputs: string[]; executor: string; rdAcceptance?: { nonce: string; signature: string } };
  const leg = { lockId: p.lockId.toLowerCase(), spendCall: p.spendCall, cancelCall: p.cancelCall, spendOutputs: p.spendOutputs };
  const values = [p.tradeId, e.senderOrganizationId, p.version, leg, p.executor.toLowerCase()];
  const fromSeller = await db.query(
    `UPDATE secondary_trade SET dfabi_lock = $4, seller_executor = $5, rd_acceptance = $6, updated_at = now()
      WHERE trade_id = $1 AND side = 'BUY' AND seller = $2 AND version = $3 AND settlement_mode = 'DVP' AND status = 'ACCEPTED' AND dfabi_lock IS NULL`,
    [...values, p.rdAcceptance ?? null],
  );
  const fromBuyer = await db.query(
    `UPDATE secondary_trade SET rd_lock = $4, buyer_executor = $5, updated_at = now()
      WHERE trade_id = $1 AND side = 'SELL' AND buyer = $2 AND version = $3 AND settlement_mode = 'DVP' AND status = 'PREPARING' AND dfabi_lock IS NOT NULL AND rd_lock IS NULL`,
    values,
  );
  if (!fromSeller.rowCount && !fromBuyer.rowCount) console.error(JSON.stringify({ alert: 'trade-prepared-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** trade.atom on the buyer: the seller's atom, taken once; the buyer's own check decides whether it delegates. */
export async function receiveTradeAtom(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const a = e.payload as { tradeId: string; version: number; atom: string; transactionHash: string };
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET atom = $4, atom_transaction = $5, updated_at = now()
      WHERE trade_id = $1 AND side = 'BUY' AND seller = $2 AND version = $3 AND status = 'PREPARED' AND atom IS NULL`,
    [a.tradeId, e.senderOrganizationId, a.version, a.atom.toLowerCase(), a.transactionHash],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-atom-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

/** trade.cancellation, DvP: the counterparty cancels; this bank then returns its own lock (CANCELLING). */
export async function receiveTradeCancellation(db: pg.PoolClient, e: Envelope, m: Messaging) {
  if (notForBi(m, e)) return;
  const c = e.payload as { tradeId: string; version: number; reason: string };
  const { rowCount } = await db.query(
    `UPDATE secondary_trade SET status = 'CANCELLING', failure = $4, updated_at = now(),
            history = history || jsonb_build_array(jsonb_build_object('status', 'CANCELLING', 'version', version, 'at', now()))
      WHERE trade_id = $1 AND version = $3 AND settlement_mode = 'DVP' AND status IN (${cancellableList})
        AND ((side = 'SELL' AND buyer = $2) OR (side = 'BUY' AND seller = $2))`,
    [c.tradeId, e.senderOrganizationId, c.version, `Cancelled by ${e.senderOrganizationId}: ${c.reason}`.slice(0, 500)],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-cancellation-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

// ---- Settlement (the Recovery Engine's handlers) ----

export interface SecondaryTradesOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  organization: OrganizationConfig;
  chainId: number;
  paladin?: PaladinAdapter;
  /** The RestrictedAtomFactory the seller creates a DvP atom with; both banks check it deployed the atom. */
  factory?: string;
  /** The settlement guard every atom must call first; both banks check it. */
  guard?: string;
  /** This bank's Besu node, where it reads the atom's code before it delegates. */
  besu?: BesuAdapter;
  recoveryGracePeriodMs?: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

/** A bank's secondary trade handlers: `dfabi.secondary-fop` (the seller's transfer, the buyer's check) and `dfabi.secondary-dvp`. */
export function secondaryTrades({ pool, engine, organization, chainId, paladin, besu, factory, guard, recoveryGracePeriodMs = defaultRecoveryGracePeriodMs, now = () => new Date(), log }: SecondaryTradesOptions) {
  const holding = organization.wallets.find((w) => w.function === 'dfabi.holding')!.signingIdentity;
  const rdSigner = organization.wallets.find((w) => w.function === 'rd.settlement')!.signingIdentity;

  const wait = async (t: TradeRow, why: string) => {
    // Only while the trade is still where this step read it: a cancellation that landed meanwhile keeps its reason.
    await pool.query('UPDATE secondary_trade SET failure = $2, updated_at = now() WHERE trade_id = $1 AND status = $3', [t.trade_id, `${t.status}: ${why}`.slice(0, 500), t.status]);
    return false;
  };
  /** Ends a trade that never settled, once; nothing of this bank's may be left locked. */
  const end = async (t: TradeRow, status: 'EXPIRED' | 'FAILED' | 'CANCELLED', reason: string, attempt?: Attempt, tell?: string) => {
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`SELECT 1 FROM secondary_trade WHERE trade_id = $1 AND status NOT IN (${finalList}) FOR UPDATE`, [t.trade_id]);
      if (!rowCount) return;
      await advance(db, t.trade_id, status);
      await db.query('UPDATE secondary_trade SET failure = $2 WHERE trade_id = $1', [t.trade_id, reason.slice(0, 500)]);
      if (attempt && (attempt.status === 'PENDING' || attempt.status === 'UNKNOWN')) await engine.mark(attempt, status === 'CANCELLED' ? 'CANCELLED' : 'FAILED', null, db);
      const counterparty = t.side === 'SELL' ? t.buyer : t.seller;
      if (tell) await enqueueMessage(db, { messageType: 'trade.cancellation', recipientOrganizationId: counterparty, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, reason: tell.slice(0, 500) } });
    });
    return false;
  };

  // -- FoP --

  /** The transfer's attempt: an escalation limit at the trade deadline; a native transfer has no atom to recover. */
  const openFopAttempt = (t: TradeRow) =>
    engine.open({
      operationType: fopOperation,
      businessReference: t.trade_id,
      parties: [t.seller, t.buyer],
      signingIdentities: [holding],
      idempotencyKeys: { transfer: `${fopOperation}/${t.trade_id}/${t.version}` },
      deadline: t.deadline,
    });

  /** AC-08.1 / AC-09.1: the acceptance binds this version and its commitment, and the commitment these terms. */
  const acceptanceVerified = (t: TradeRow) => t.acceptance?.version === t.version && same(t.acceptance.commitment, t.commitment) && same(commitmentOf(chainId, t), t.commitment);

  /**
   * ACCEPTED → `next`, only for the version accepted: a new version approved meanwhile leaves the row. A FoP transfer's
   * NotoData commitment gets its own fresh salt here (spec §2.8).
   */
  const startSettlement = async (t: TradeRow, next: TradeStatus, notoDataSalt: string | null = null) => {
    const { rowCount } = await pool.query(
      `UPDATE secondary_trade SET status = $3, failure = NULL, updated_at = now(), noto_data_salt = $4,
              history = history || jsonb_build_array(jsonb_build_object('status', $3::text, 'version', version, 'at', now()))
        WHERE trade_id = $1 AND status = 'ACCEPTED' AND version = $2`,
      [t.trade_id, t.version, next, notoDataSalt],
    );
    return rowCount === 1;
  };

  async function fopSellerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
    const series = await registered(pool, t.series_code);
    if (!series || series.instanceId !== t.series_instance) return wait(t, 'the Series is not active in AssetRegistry');

    if (t.status === 'ACCEPTED') {
      if (!acceptanceVerified(t)) return end(t, 'FAILED', 'The Trade Acceptance does not bind the current proposal version and commitment: no transfer');
      if (now() >= t.deadline) return end(t, 'EXPIRED', 'Past the FoP trade deadline before the transfer was created');
      return startSettlement(t, 'TRANSFER_PENDING', hexlify(randomBytes(32)));
    }

    const attempt = await openFopAttempt(t);
    if (t.status === 'TRANSFER_PENDING') {
      const raw = nominalRaw(t.nominal);
      const data = notoDataCommitment(chainId, { operationType: fopOperation, reference: t.trade_id, wallet: holdingWallet(t.buyer), amount: raw, salt: t.noto_data_salt! });
      const sent = await engine.submit(attempt, 'transfer', (key) => paladin.transferNoto(key, series.noto, holding, `${holdingWallet(t.buyer)}@${t.buyer}`, raw, data));
      if (sent.status === 'pending') return wait(t, `the transfer's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      if (sent.status === 'failed') return end(t, 'FAILED', `The DFABI core hook or the settlement guard refused the transfer: ${sent.failure}`, attempt);
      await advance(pool, t.trade_id, 'LEDGER_SETTLED', { finality: { transactionHash: sent.receipt.transactionHash, blockNumber: sent.receipt.blockNumber } });
      return true;
    }

    if (t.status === 'LEDGER_SETTLED') {
      // SETTLED once the transfer is in a confirmed block this node indexed (spec §7.4), never on a receipt alone.
      const final = (await paladin.notoTransfers(series.noto, t.finality!.blockNumber)).find((x) => same(x.transactionHash, t.finality!.transactionHash));
      if (!final) return wait(t, 'the transfer is not in a confirmed block yet');
      const finality = { transactionHash: final.transactionHash, blockNumber: final.blockNumber };
      await transaction(pool, async (db) => {
        await advance(db, t.trade_id, 'SETTLED', { finality });
        await engine.mark(attempt, 'SETTLED', finality, db);
        await enqueueMessage(db, { messageType: 'trade.transfer', recipientOrganizationId: t.buyer, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, ...finality } });
      });
      return false;
    }
    return false;
  }

  /** The buyer records SETTLED only once its own node holds the transfer's outputs for its DFABI Holding Wallet. */
  async function fopBuyerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
    const series = await registered(pool, t.series_code);
    if (!series) return wait(t, 'the Series is not active in AssetRegistry');
    const transfer = (await paladin.notoTransfers(series.noto, t.finality!.blockNumber)).find((x) => same(x.transactionHash, t.finality!.transactionHash));
    if (!transfer) return wait(t, 'the transfer is not in a confirmed block on this node yet');
    const own = await paladin.resolveSigningIdentity(holding);
    const received = (await paladin.notoStates(series.noto, transfer.outputs)).filter((s) => same(s.owner, own) && s.confirmed).reduce((sum, s) => sum + BigInt(s.amount), 0n);
    if (received.toString() !== nominalRaw(t.nominal)) return wait(t, `the transfer pays ${received} to this bank's DFABI Holding Wallet on its node, not the trade Nominal`);
    await advance(pool, t.trade_id, 'SETTLED');
    return false;
  }

  // -- DvP --

  const sellerSide = (t: TradeRow) => t.side === 'SELL';
  const ownAtomIdentity = (t: TradeRow) => atomSigningIdentity(organization.id, atomRef(t));
  /** The trade's attempt: D_trade as its execution deadline, so recovery may return what was not settled by then. */
  const openDvpAttempt = (t: TradeRow) =>
    engine.open({
      operationType: dvpOperation,
      businessReference: t.trade_id,
      parties: [t.seller, t.buyer],
      signingIdentities: [sellerSide(t) ? holding : rdSigner, ownAtomIdentity(t)],
      // Named by this bank: a key never collides with the counterparty's for the same trade.
      idempotencyKeys: Object.fromEntries(['lock', 'atom', 'delegate', 'execute'].map((step) => [step, `${dvpOperation}/${organization.id}/${t.trade_id}/${t.version}/${step}`])),
      deadline: t.deadline,
      dTradeMs: Math.max(1, t.deadline.getTime() - t.created_at.getTime()),
    });
  const keyOf = (a: Attempt, step: string) => a.idempotencyKeys[step]!;
  const settlementOf = (t: TradeRow) => ({ kind: 'SECONDARY' as const, seriesInstance: t.series_instance, rdInstance: t.rd_instance!, deadline: seconds(t.deadline), tradeCommitment: t.commitment });

  /** The atom on the ledger is final: LEDGER_SETTLED, and the attempt SETTLED with the canonical evidence. */
  async function ledgerSettled(t: TradeRow, attempt: Attempt, receipt?: { transactionHash: string; blockNumber: number }) {
    const finality = receipt ?? (attempt.transactions.execute ? { transactionHash: attempt.transactions.execute.transactionHash, blockNumber: attempt.transactions.execute.blockNumber } : null);
    await transaction(pool, async (db) => {
      await advance(db, t.trade_id, 'LEDGER_SETTLED', { finality });
      await engine.mark(attempt, 'SETTLED', { atom: t.atom, status: 'EXECUTED' }, db);
    });
    return true;
  }

  /** Locks `amount` in this bank's Wallet with its spend prepared to the counterparty; records the leg for recovery. */
  async function prepareLeg(t: TradeRow, attempt: Attempt, noto: string, from: string, amount: string, to: string): Promise<Leg | string> {
    let leg: PreparedLock | undefined;
    // A Series' hook asks what the lock is for; RD's for the payee's acceptance.
    const data = sellerSide(t) ? lockPurposes.DVP : acceptanceData(seconds(t.deadline), t.rd_acceptance!.nonce, t.rd_acceptance!.signature);
    const make = async (key: string) => (leg = await paladin!.createTransferLock(key, noto, from, [{ to, amount }], data)).receipt;
    const lock = await engine.submit(attempt, 'lock', make);
    if (lock.status === 'pending') return `the lock's outcome is unknown: ${lock.reason ?? 'submitted, not confirmed'}`;
    if (lock.status === 'failed') {
      await end(t, 'FAILED', `The core hook refused the lock: ${lock.failure}`, attempt, `The ${sellerSide(t) ? 'seller' : 'buyer'}'s lock was refused: ${lock.failure}`);
      return 'ended';
    }
    if (!leg) await make(keyOf(attempt, 'lock'));
    leg = leg!;
    await engine.track(attempt, { lock: { noto, lockId: leg.lockId, owner: from, amount, cancelCall: leg.cancelCall } });
    return { lockId: leg.lockId, spendCall: leg.spendCall, cancelCall: leg.cancelCall, spendOutputs: leg.spendOutputs };
  }

  /** What both sides do the same way: a final atom, cancellation, recovery past D_trade, delegation and settlement evidence. */
  async function commonStep(t: TradeRow, attempt: Attempt, series: { noto: string }, rd: { noto: string }, paladin: PaladinAdapter): Promise<boolean | undefined> {
    if (t.atom && t.status !== 'LEDGER_SETTLED' && (await paladin.atom(t.atom)).status === 'EXECUTED') return ledgerSettled(t, attempt);
    if (t.status === 'CANCELLING') {
      if (!attempt.locks.length && !attempt.atom) return end(t, 'CANCELLED', t.failure ?? 'Cancelled before anything was locked', attempt);
      const outcome = await engine.recover(attempt.id);
      if (outcome === 'cancelled') return end(t, 'CANCELLED', t.failure ?? 'Cancelled: every lock returned to its owner', attempt);
      if (outcome === 'settled') return ledgerSettled(t, attempt);
      return wait(t, `cancellation in progress: recovery ${outcome ?? 'running'}`);
    }
    if (cancellable.includes(t.status) && t.status !== 'RECOVERY_PENDING' && engine.phase(attempt) === 'recovery') {
      if (!attempt.locks.length) return end(t, 'EXPIRED', 'Past D_trade before anything was locked', attempt);
      await advance(pool, t.trade_id, 'RECOVERY_PENDING');
      return false;
    }
    if (t.status === 'DELEGATING') {
      if (!engine.executable(attempt)) return wait(t, 'past D_trade before both legs were delegated; recovery cancels the atom');
      const [noto, own] = sellerSide(t) ? [series.noto, t.dfabi_lock!] : [rd.noto, t.rd_lock!];
      const sent = await engine.submit(attempt, 'delegate', (key) => paladin.delegateLock(key, noto, sellerSide(t) ? holding : rdSigner, own.lockId, t.atom!));
      if (sent.status !== 'success') return wait(t, `the delegation is not confirmed: ${sent.status === 'failed' ? sent.failure : 'submitted, not confirmed'}`);
      const [dfabi, rdLock] = await Promise.all([paladin.notoLock(series.noto, t.dfabi_lock!.lockId), paladin.notoLock(rd.noto, t.rd_lock!.lockId)]);
      const toAtom = (l: typeof dfabi) => l.active && same(l.spender, t.atom!);
      if (!toAtom(dfabi) || !toAtom(rdLock)) return wait(t, "waits for the counterparty's delegation on the ledger");
      await advance(pool, t.trade_id, 'DELEGATED');
      return true;
    }
    if (t.status === 'LEDGER_SETTLED') {
      // SETTLED once this node's canonical state shows the leg this bank receives: confirmed outputs it owns, both locks ended.
      const [noto, received, wallet] = sellerSide(t) ? [rd.noto, t.rd_lock!, rdSigner] : [series.noto, t.dfabi_lock!, holding];
      const [dfabi, rdLock] = await Promise.all([paladin.notoLock(series.noto, t.dfabi_lock!.lockId), paladin.notoLock(rd.noto, t.rd_lock!.lockId)]);
      const own = await paladin.resolveSigningIdentity(wallet);
      const states = await paladin.notoStates(noto, received.spendOutputs);
      if (dfabi.active || rdLock.active || !states.length || states.some((s) => !s.confirmed || !same(s.owner, own))) return wait(t, 'the received leg is not confirmed on this node yet');
      await advance(pool, t.trade_id, 'SETTLED');
      return false;
    }
    return undefined;
  }

  /** The RD this bank agrees to have on its way to it, by the payer's lock. Two persons approved the trade. */
  const acceptanceOf = async (t: TradeRow, nonce: string, paladin: PaladinAdapter) => ({
    payer: await paladin.resolveSigningIdentity(`${settlementWallet(t.buyer)}@${t.buyer}`),
    payee: await paladin.resolveSigningIdentity(rdSigner),
    amount: t.settlement_amount!,
    deadline: seconds(t.deadline),
    nonce,
  });
  async function acceptRd(t: TradeRow, rdNoto: string, paladin: PaladinAdapter) {
    const nonce = hexlify(randomBytes(32));
    return { nonce, signature: await paladin.signDigest(rdSigner, rdDigests(rdNoto, chainId).acceptance(await acceptanceOf(t, nonce, paladin))) };
  }

  /**
   * The buyer's engine returns its lock a grace period after D_trade. One more, and this bank no longer expects that RD:
   * were the lock still there, it would take from what this bank may hold. BI looks whether it is, and only then writes.
   */
  async function withdrawAcceptances(paladin: PaladinAdapter) {
    const { rows } = await pool.query<TradeRow>(
      `SELECT ${columns} FROM secondary_trade WHERE side = 'SELL' AND rd_acceptance IS NOT NULL AND NOT rd_acceptance_withdrawn AND deadline < $1 AND status NOT IN ('LEDGER_SETTLED', 'SETTLED')`,
      [new Date(now().getTime() - 2 * recoveryGracePeriodMs)],
    );
    const rd = rows.length ? await registered(pool, 'RD') : undefined;
    if (!rd) return;
    for (const t of rows) {
      const { nonce } = t.rd_acceptance!;
      const digests = rdDigests(rd.noto, chainId);
      const signature = await paladin.signDigest(rdSigner, digests.withdrawal(digests.acceptance(await acceptanceOf(t, nonce, paladin))));
      await transaction(pool, async (db) => {
        await db.query('UPDATE secondary_trade SET rd_acceptance_withdrawn = true, updated_at = now() WHERE trade_id = $1', [t.trade_id]);
        await enqueueMessage(db, {
          messageType: 'rd.acceptance.withdrawn',
          recipientOrganizationId: biOrganizationId,
          correlationId: t.trade_id,
          schemaVersion: 1,
          payload: { payer: t.buyer, amount: t.settlement_amount!, deadline: seconds(t.deadline), nonce, signature },
        });
      });
    }
  }

  async function dvpSellerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
    const [series, rd] = [await registered(pool, t.series_code), await registered(pool, 'RD')];
    if (!series || series.instanceId !== t.series_instance || !rd || rd.instanceId !== t.rd_instance) return wait(t, 'the Series or RD is not the active Asset Instance in AssetRegistry');

    if (t.status === 'ACCEPTED') {
      if (!acceptanceVerified(t)) return end(t, 'FAILED', 'The Trade Acceptance does not bind the current proposal version and commitment: nothing locked', undefined, 'The acceptance does not bind the current version');
      if (now() >= t.deadline) return end(t, 'EXPIRED', 'Past D_trade before anything was locked', undefined, 'Past D_trade before anything was locked');
      return startSettlement(t, 'PREPARING');
    }

    const attempt = await openDvpAttempt(t);
    const common = await commonStep(t, attempt, series, rd, paladin);
    if (common !== undefined) return common;
    const sellerAtom = ownAtomIdentity(t);

    if (t.status === 'PREPARING' && !t.dfabi_lock) {
      if (!engine.executable(attempt) && !attempt.locks.length) return end(t, 'EXPIRED', 'Past D_trade before anything was locked', attempt, 'Past D_trade before anything was locked');
      const leg = await prepareLeg(t, attempt, series.noto, holding, nominalRaw(t.nominal), `${holdingWallet(t.buyer)}@${t.buyer}`);
      if (typeof leg === 'string') return leg === 'ended' ? false : wait(t, leg);
      const executor = (await paladin.resolveSigningIdentity(sellerAtom)).toLowerCase();
      const rdAcceptance = await acceptRd(t, rd.noto, paladin);
      await transaction(pool, async (db) => {
        await db.query('UPDATE secondary_trade SET dfabi_lock = $2, seller_executor = $3, rd_acceptance = $4, failure = NULL, updated_at = now() WHERE trade_id = $1', [t.trade_id, leg, executor, rdAcceptance]);
        await enqueueMessage(db, { messageType: 'trade.prepared', recipientOrganizationId: t.buyer, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, ...leg, executor, rdAcceptance } });
      });
      return false;
    }

    if (t.status === 'PREPARING' && t.rd_lock) {
      // The buyer's RD leg as this bank's own node shows it: locked, prepared, paying the Settlement Amount to its RD Settlement Wallet.
      const on = await paladin.notoLock(rd.noto, t.rd_lock.lockId);
      if (!on.active || !on.prepared) return wait(t, "the buyer's RD lock is not prepared on the ledger yet");
      const own = await paladin.resolveSigningIdentity(rdSigner);
      const paid = (await paladin.notoStates(rd.noto, t.rd_lock.spendOutputs)).filter((s) => same(s.owner, own)).reduce((sum, s) => sum + BigInt(s.amount), 0n);
      if (paid !== BigInt(t.settlement_amount!)) return wait(t, `the RD leg pays ${paid} to this bank's RD Settlement Wallet, not the Settlement Amount`);
      await engine.track(attempt, { lock: { noto: rd.noto, lockId: t.rd_lock.lockId, owner: `${settlementWallet(t.buyer)}@${t.buyer}`, amount: t.settlement_amount!, cancelCall: t.rd_lock.cancelCall } });
      await advance(pool, t.trade_id, 'PREPARED');
      return true;
    }

    if (t.status === 'PREPARED') {
      if (!engine.executable(attempt)) return wait(t, 'past D_trade without an atom; recovery returns the legs');
      if (!factory) return wait(t, 'no RestrictedAtomFactory is configured (ATOM_FACTORY_ADDRESS)');
      // AC-09.2: executors are both banks and BI, each through its per-atom identity; only the two banks cancel.
      const biExecutor = (await paladin.resolveSigningIdentity(`${atomSigningIdentity(biOrganizationId, atomRef(t))}@${biOrganizationId}`)).toLowerCase();
      const banks = [t.seller_executor!, t.buyer_executor!];
      const legs = [
        { ...t.dfabi_lock!, noto: series.noto },
        { ...t.rd_lock!, noto: rd.noto },
      ];
      let created: { atom: string; transactionHash: string } | undefined;
      const create = async (key: string) => {
        const r = await paladin.createAtom(key, factory, sellerAtom, settlementOf(t), legs, [...banks, biExecutor], banks);
        created = { atom: r.atom, transactionHash: r.receipt.transactionHash };
        return r.receipt;
      };
      const sent = await engine.submit(attempt, 'atom', create);
      if (sent.status === 'pending') return wait(t, `the atom's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      if (sent.status === 'failed') return wait(t, `the atom was refused: ${sent.failure}; recovery returns the legs after D_trade`);
      if (!created) await create(keyOf(attempt, 'atom'));
      const { atom, transactionHash } = created!;
      await engine.track(attempt, { atom: { address: atom, canceller: sellerAtom } });
      const problems = await verifyAtom(paladin, besu, atom, {
        receive: [{ noto: rd.noto, owner: await paladin.resolveSigningIdentity(rdSigner), amount: t.settlement_amount! }],
        give: [legs[0]!],
        identity: t.seller_executor!,
        executors: [...banks, biExecutor],
        cancellers: banks,
        factory,
        deployment: transactionHash,
        settlement: { ...settlementOf(t), guard },
      });
      if (problems.length) return wait(t, `this bank does not delegate: ${problems.join('; ')}`);
      await transaction(pool, async (db) => {
        if (!(await advance(db, t.trade_id, 'DELEGATING', { atom, atom_transaction: transactionHash }))) return;
        await enqueueMessage(db, { messageType: 'trade.atom', recipientOrganizationId: t.buyer, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, atom, transactionHash } });
      });
      return true;
    }

    if (t.status === 'DELEGATED') {
      if (!engine.executable(attempt)) return wait(t, 'past D_trade; recovery cancels the atom');
      await advance(pool, t.trade_id, 'EXECUTING');
      return true;
    }

    if (t.status === 'EXECUTING') {
      if (!engine.executable(attempt)) return wait(t, 'past D_trade; the atom is not executed: recovery cancels it');
      // ponytail: one execution under one key; a guard refusal (freeze window, cutoff) waits for cancellation or recovery,
      // never a second execution. Retry under a new key if a refusal that later clears ever matters within one D_trade.
      const sent = await engine.submit(attempt, 'execute', (key) => paladin.executeAtom(key, t.atom!, sellerAtom));
      if (sent.status === 'pending') return wait(t, `the execution's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      if ((await paladin.atom(t.atom!)).status === 'EXECUTED') return ledgerSettled(t, attempt, sent.status === 'success' ? sent.receipt : undefined);
      return wait(t, `the settlement guard or the atom refused the execution${sent.status === 'failed' ? `: ${sent.failure}` : ''}; cancel the trade, or recovery cancels it after D_trade`);
    }
    return false; // PREPARING waits for the buyer's leg; DELEGATING is common; RECOVERY_PENDING waits for the engine
  }

  /** What the buyer checks before it locks anything (spec §5.8, T15): never the seller's message alone. */
  async function validate(t: TradeRow, paladin: PaladinAdapter, series: { noto: string }) {
    const problems: string[] = [];
    if (!acceptanceVerified(t)) problems.push('the trade is not the version this bank accepted');
    const own = await paladin.resolveSigningIdentity(holding);
    const states = await paladin.notoStates(series.noto, t.dfabi_lock!.spendOutputs);
    const receive = states.filter((s) => same(s.owner, own) && !s.spent).reduce((sum, s) => sum + BigInt(s.amount), 0n);
    if (receive.toString() !== nominalRaw(t.nominal)) problems.push(`the prepared DFABI outputs pay ${receive} to this bank's DFABI Holding Wallet, not the trade Nominal`);
    return problems;
  }

  async function dvpBuyerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
    const [series, rd] = [await registered(pool, t.series_code), await registered(pool, 'RD')];
    if (!series || series.instanceId !== t.series_instance || !rd || rd.instanceId !== t.rd_instance) return wait(t, 'the Series or RD is not the active Asset Instance in AssetRegistry');

    if (t.status === 'ACCEPTED') {
      if (now() >= t.deadline) return end(t, 'EXPIRED', 'Past D_trade before this bank locked anything');
      if (!t.dfabi_lock) return false; // waits for the seller's leg
      if (!t.rd_acceptance) return end(t, 'FAILED', "The seller's leg came without its acceptance of the RD: nothing locked", undefined, "The seller's acceptance of the RD is missing");
      const problems = await validate(t, paladin, series);
      if (problems.length) return end(t, 'FAILED', `This bank refused the seller's leg before locking anything: ${problems.join('; ')}`, undefined, `The buyer refused the seller's leg: ${problems.join('; ')}`);
      return startSettlement(t, 'PREPARING');
    }

    const attempt = await openDvpAttempt(t);
    const common = await commonStep(t, attempt, series, rd, paladin);
    if (common !== undefined) return common;
    const buyerAtom = ownAtomIdentity(t);

    if (t.status === 'PREPARING') {
      if (!engine.executable(attempt) && !attempt.locks.length) return end(t, 'EXPIRED', 'Past D_trade before this bank locked anything', attempt, 'Past D_trade before the buyer locked anything');
      // The seller's lock, tracked so this bank's engine sees a delegated leg and may cancel the atom (spec §9.3).
      await engine.track(attempt, { lock: { noto: series.noto, lockId: t.dfabi_lock!.lockId, owner: `${holdingWallet(t.seller)}@${t.seller}`, amount: nominalRaw(t.nominal), cancelCall: t.dfabi_lock!.cancelCall } });
      const leg = await prepareLeg(t, attempt, rd.noto, rdSigner, t.settlement_amount!, `${settlementWallet(t.seller)}@${t.seller}`);
      if (typeof leg === 'string') return leg === 'ended' ? false : wait(t, leg);
      const executor = (await paladin.resolveSigningIdentity(buyerAtom)).toLowerCase();
      await transaction(pool, async (db) => {
        if (!(await advance(db, t.trade_id, 'PREPARED', { rd_lock: leg, buyer_executor: executor }))) return;
        await enqueueMessage(db, { messageType: 'trade.prepared', recipientOrganizationId: t.seller, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, ...leg, executor } });
      });
      return false;
    }

    if (t.status === 'PREPARED') {
      if (!t.atom) return false; // waits for the seller's atom
      if (!engine.executable(attempt)) return wait(t, 'past D_trade; this bank does not delegate, recovery returns its lock');
      // AC-09.3: the atom's guard deadline is no later than the D_trade this bank verified against the Record Date checkpoint.
      const biExecutor = (await paladin.resolveSigningIdentity(`${atomSigningIdentity(biOrganizationId, atomRef(t))}@${biOrganizationId}`)).toLowerCase();
      const banks = [t.seller_executor!, t.buyer_executor!];
      const problems = await verifyAtom(paladin, besu, t.atom, {
        receive: [{ noto: series.noto, owner: await paladin.resolveSigningIdentity(holding), amount: nominalRaw(t.nominal) }],
        give: [{ ...t.rd_lock!, noto: rd.noto }],
        identity: t.buyer_executor!,
        executors: [...banks, biExecutor],
        cancellers: banks,
        factory,
        deployment: t.atom_transaction!,
        settlement: { ...settlementOf(t), guard },
      });
      if (problems.length) return wait(t, `this bank does not delegate: ${problems.join('; ')}`);
      await engine.track(attempt, { atom: { address: t.atom, canceller: buyerAtom } });
      await advance(pool, t.trade_id, 'DELEGATING');
      return true;
    }
    return false; // DELEGATED waits for the seller's execution; RECOVERY_PENDING for the engine
  }

  async function run(paladin: PaladinAdapter, mode: 'FOP' | 'DVP') {
    const { rows } = await pool.query<{ trade_id: string }>(
      mode === 'FOP'
        ? `SELECT trade_id FROM secondary_trade WHERE settlement_mode = 'FOP' AND ((side = 'SELL' AND status IN ('ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED')) OR (side = 'BUY' AND status = 'LEDGER_SETTLED')) ORDER BY created_at`
        : `SELECT trade_id FROM secondary_trade WHERE settlement_mode = 'DVP' AND status NOT IN ('PROPOSED', ${finalList}) ORDER BY created_at`,
    );
    // ponytail: the engine runs its handlers one at a time in one backend per Organization; a second replica needs a per-trade lock.
    for (const { trade_id } of rows) {
      for (;;) {
        const t = (await pool.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1`, [trade_id])).rows[0]!;
        if (finalStatuses.includes(t.status)) break;
        try {
          const step = mode === 'FOP' ? (t.side === 'SELL' ? fopSellerStep : fopBuyerStep) : t.side === 'SELL' ? dvpSellerStep : dvpBuyerStep;
          if (!(await step(t, paladin))) break;
        } catch (err) {
          await wait(t, err instanceof Error ? err.message : String(err));
          log.warn({ errorCategory: 'secondary-trade-step-failed' }, 'Secondary trade step failed; it is retried');
          break;
        }
      }
    }
  }

  return {
    start() {
      engine.register({
        operationType: fopOperation,
        async run() {
          if (paladin) await run(paladin, 'FOP');
        },
      });
      engine.register({
        operationType: dvpOperation,
        async run() {
          if (!paladin) return;
          await run(paladin, 'DVP');
          await withdrawAcceptances(paladin);
        },
        /** Recovery returned every lock without a settlement: the trade ends CANCELLED. */
        async ended(attempt) {
          if (attempt.status !== 'CANCELLED') return;
          const t = (await pool.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1`, [attempt.businessReference])).rows[0];
          if (t) await end(t, 'CANCELLED', 'Not settled by D_trade: recovery returned every lock to its owner', attempt);
        },
      });
    },
  };
}

// ---- API ----

const tradeSchema = {
  type: 'object',
  required: ['tradeId', 'version', 'side', 'seller', 'buyer', 'seriesCode', 'settlementMode', 'nominal', 'settlementDate', 'calendarVersion', 'deadline', 'commitment', 'status', 'history'],
  properties: {
    tradeId: { type: 'string', format: 'uuid' },
    version: { type: 'integer', description: 'The current Trade Proposal version' },
    side: { type: 'string', enum: ['SELL', 'BUY'] },
    seller: { type: 'string' },
    buyer: { type: 'string' },
    seriesCode: { type: 'string' },
    settlementMode: { type: 'string', enum: ['FOP', 'DVP'] },
    nominal: { type: 'string', description: 'Rupiah' },
    cleanPrice: { type: ['string', 'null'], description: 'DvP: percent of face' },
    accruedInterest: { type: ['string', 'null'], description: 'DvP: RD, raw ledger units (scale 4)' },
    settlementAmount: { type: ['string', 'null'], description: 'DvP: RD, raw ledger units (scale 4)' },
    settlementDate: { type: 'string', format: 'date' },
    calendarVersion: { type: 'integer' },
    deadline: { type: 'string', format: 'date-time', description: 'The trade deadline: FoP, no transfer at or after it; DvP, D_trade' },
    commitment: { type: 'string', description: "The current version's TradeProposal commitment" },
    status: { type: 'string', enum: tradeStatuses },
    history: { type: 'array', items: { type: 'object', required: ['status', 'version', 'at'], properties: { status: { type: 'string' }, version: { type: 'integer' }, at: { type: 'string' } } } },
    acceptance: { type: ['object', 'null'], properties: { version: { type: 'integer' }, commitment: { type: 'string' } } },
    failure: { type: ['string', 'null'] },
    ledger: { type: ['object', 'null'], description: 'The transfer or the atom execution: finality evidence', properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } },
    dfabiLockId: { type: ['string', 'null'] },
    rdLockId: { type: ['string', 'null'] },
    atom: { type: ['string', 'null'], description: 'DvP: the RestrictedAtom on Besu' },
    attempt: { type: ['object', 'null'], properties: { status: { type: 'string' }, deadline: { type: 'string' }, idempotencyKeys: { type: 'object', additionalProperties: { type: 'string' } } } },
  },
} as const;

/** A bank's trades, both sides, and its cancellation of a DvP. BI sees Secondary Settlements only as ledger movements (#107). */
export async function secondaryTradeRoutes(
  app: FastifyInstance,
  { pool, organization, now = () => new Date() }: { pool: pg.Pool; organization: OrganizationConfig; now?: () => Date },
) {
  if (organization.role !== 'bank') return;
  app.get(
    '/v1/secondary-trades',
    {
      config: { access: ['bank.operator', 'bank.approver', 'bank.viewer'] },
      schema: { summary: 'Secondary trades of this bank, as seller or buyer, newest first: the current proposal version, its acceptance, the legs and atom or transfer', response: { 200: { type: 'array', items: tradeSchema }, ...errors } },
    },
    // ponytail: unpaged; a sandbox bank holds a handful of trades.
    async () => {
      const { rows } = await pool.query<TradeRow & { attempt_status: string | null; attempt_deadline: Date | null; idempotency_keys: Record<string, string> | null }>(
        `SELECT t.*, t.settlement_date::text AS settlement_date, t.nominal::text AS nominal, t.clean_price::text AS clean_price, t.accrued_interest::text AS accrued_interest,
                t.settlement_amount::text AS settlement_amount, a.status AS attempt_status, a.deadline AS attempt_deadline, a.idempotency_keys
           FROM secondary_trade t
           LEFT JOIN settlement_attempt a ON a.operation_type = CASE t.settlement_mode WHEN 'DVP' THEN '${dvpOperation}' ELSE '${fopOperation}' END
                AND a.business_reference = t.trade_id::text AND a.attempt_number = 1
          ORDER BY t.created_at DESC, t.trade_id`,
      );
      return rows.map((t) => ({
        tradeId: t.trade_id,
        version: t.version,
        side: t.side,
        seller: t.seller,
        buyer: t.buyer,
        seriesCode: t.series_code,
        settlementMode: t.settlement_mode,
        nominal: t.nominal,
        cleanPrice: t.clean_price,
        accruedInterest: t.accrued_interest,
        settlementAmount: t.settlement_amount,
        settlementDate: t.settlement_date,
        calendarVersion: t.calendar_version,
        deadline: t.deadline.toISOString(),
        commitment: t.commitment,
        status: t.status,
        history: t.history,
        acceptance: t.acceptance && { version: t.acceptance.version, commitment: t.acceptance.commitment },
        failure: t.failure,
        ledger: t.finality,
        dfabiLockId: t.dfabi_lock?.lockId ?? null,
        rdLockId: t.rd_lock?.lockId ?? null,
        atom: t.atom,
        attempt: t.attempt_status && { status: t.attempt_status, deadline: t.attempt_deadline!.toISOString(), idempotencyKeys: t.idempotency_keys! },
      }));
    },
  );

  app.post<{ Params: { tradeId: string }; Body: { reason: string } }>(
    '/v1/secondary-trades/:tradeId/cancel',
    {
      config: { access: ['bank.operator'] },
      schema: {
        summary:
          'Cancel a DvP trade of this bank, as seller or buyer, before D_trade and before its atom executes: the counterparty is told, each bank returns its own lock. Past D_trade it is a recovery action: settlement-attempt.recover in the Recovery Console',
        params: { type: 'object', required: ['tradeId'], properties: { tradeId: { type: 'string', format: 'uuid' } } },
        body: { type: 'object', required: ['reason'], additionalProperties: false, properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } } },
        response: { 202: { type: 'object', properties: { status: { type: 'string' } } }, ...errors },
      },
    },
    async (request, reply) => {
      await transaction(pool, async (db) => {
        const t = (await db.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1 FOR UPDATE`, [request.params.tradeId])).rows[0];
        if (!t) throw new Problem(404, 'trade-not-found', 'This bank has no trade with this id');
        if (t.settlement_mode !== 'DVP' || !cancellable.includes(t.status)) throw new Problem(409, 'trade-not-cancellable', `A ${t.settlement_mode} trade that is ${t.status} cannot be cancelled`);
        // ADR-0024: a single Bank Operator cancels only through the trade's designed path, before D_trade, while both banks
        // are still the atom's cancellers and nothing binds either. Past it, returning the locks is recovery: the Recovery
        // Console, under maker-checker (settlement-attempt.recover), or the Recovery Engine after the grace period.
        if (t.status === 'RECOVERY_PENDING' || now() >= t.deadline) {
          throw new Problem(409, 'trade-in-recovery', 'Past D_trade the trade is in recovery', 'Request settlement-attempt.recover in the Recovery Console');
        }
        await advance(db, t.trade_id, 'CANCELLING');
        await db.query('UPDATE secondary_trade SET failure = $2 WHERE trade_id = $1', [t.trade_id, `Cancelled by this bank: ${request.body.reason}`.slice(0, 500)]);
        await enqueueMessage(db, {
          messageType: 'trade.cancellation',
          recipientOrganizationId: t.side === 'SELL' ? t.buyer : t.seller,
          correlationId: t.trade_id,
          schemaVersion: 1,
          payload: { tradeId: t.trade_id, version: t.version, reason: request.body.reason },
        });
        await audit(db, request, 'cancel-secondary-trade', 'allowed', t.trade_id);
      });
      return reply.code(202).send({ status: 'CANCELLING' });
    },
  );
}
