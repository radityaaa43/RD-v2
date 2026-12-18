// Secondary FoP settlement (spec §5.7, §5.8 agreement, ADR-0009): two banks agree a trade by signed Business Messages that
// BI never sees, and the seller's backend settles it as one plain Noto transfer `<seller>.dfabi.holding` →
// `<buyer>.dfabi.holding`, with no atom and no RD leg.
//
// - Agreement: the seller's Bank Operator makes a `trade.proposal` Instruction and its Bank Approver approves it; the seller
//   sends the signed trade.proposal (one version, with its TradeProposal commitment and the Business Calendar version in
//   effect on the settlement date) to the buyer only. Each change of terms is a new version: an acceptance of an earlier
//   one never covers it. The buyer checks the commitment, the Asset Instance in AssetRegistry and the calendar version, then
//   its Bank Operator and Bank Approver accept (trade.acceptance, binding the version and its commitment) or reject it.
// - Settlement: the seller's backend creates the transfer only after verifying the acceptance against its current version,
//   and never at or after the FoP trade deadline (EXPIRED). On BI's notary the DFABI hook and the public settlement guard
//   check the Series' trading cutoff and freeze window on Besu time in the same transaction; a revert ends the trade FAILED.
//   The transfer runs as a Settlement Attempt under one fixed key: PROPOSED → ACCEPTED → TRANSFER_PENDING → LEDGER_SETTLED
//   (receipt) → SETTLED (in a confirmed block). The seller then sends trade.transfer; the buyer checks the outputs it holds
//   on its own node before it records SETTLED.
import { randomBytes } from 'node:crypto';
import { hexlify } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Envelope } from './business-message.ts';
import { isBusinessDay, versionInEffect } from './business-calendar.ts';
import { checkCalendarVersion, heldVersions } from './calendar.ts';
import { notoDataCommitment, tradeCommitment } from './commitments.ts';
import { biOrganizationId, type OrganizationConfig } from './config.ts';
import { transaction } from './conversions.ts';
import { assertOperable } from './integrity.ts';
import { enqueueMessage, type Messaging } from './messaging.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { Attempt, RecoveryEngine } from './recovery.ts';

export const tradeStatuses = ['PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED', 'SETTLED', 'REJECTED', 'EXPIRED', 'FAILED'] as const;
type TradeStatus = (typeof tradeStatuses)[number];
const finalStatuses: TradeStatus[] = ['SETTLED', 'REJECTED', 'EXPIRED', 'FAILED'];
/** The seller changes its proposal only before the transfer exists. */
const revisable: TradeStatus[] = ['PROPOSED', 'ACCEPTED', 'REJECTED'];

const operationType = 'dfabi.secondary-fop';
const ledgerUnitsPerRupiah = 10_000n; // ADR-0003

interface TradeRow {
  trade_id: string;
  side: 'SELL' | 'BUY';
  seller: string;
  buyer: string;
  series_code: string;
  series_instance: string;
  settlement_mode: 'FOP';
  version: number;
  nominal: string;
  settlement_date: string;
  calendar_version: number;
  deadline: Date;
  salt: string;
  commitment: string;
  status: TradeStatus;
  history: { status: TradeStatus; version: number; at: string }[];
  acceptance: { version: number; commitment: string; messageId?: string } | null;
  failure: string | null;
  finality: { transactionHash: string; blockNumber: number } | null;
}

const columns = `*, settlement_date::text AS settlement_date, nominal::text AS nominal`;
const nominalRaw = (nominal: string) => (BigInt(nominal) * ledgerUnitsPerRupiah).toString();
const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const holdingOf = (bank: string) => `${bank}.dfabi.holding`;

const commitmentOf = (chainId: number, t: Pick<TradeRow, 'trade_id' | 'version' | 'seller' | 'buyer' | 'series_instance' | 'settlement_mode' | 'nominal' | 'settlement_date' | 'deadline' | 'calendar_version' | 'salt'>) =>
  tradeCommitment(chainId, {
    tradeId: t.trade_id,
    version: t.version,
    seller: t.seller,
    buyer: t.buyer,
    seriesInstance: t.series_instance,
    settlementMode: t.settlement_mode,
    nominal: nominalRaw(t.nominal),
    settlementAmount: '0',
    settlementDate: t.settlement_date,
    deadline: seconds(t.deadline),
    calendarVersion: t.calendar_version,
    salt: t.salt,
  });

/** Moves a trade to `status`, recording it with its version in the history; progress clears the last failure. */
async function advance(db: pg.Pool | pg.PoolClient, tradeId: string, status: TradeStatus, set: Record<string, unknown> = {}) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  await db.query(
    `UPDATE secondary_trade SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'version', version, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE trade_id = $1`,
    [tradeId, status, ...Object.values(set)],
  );
}

/** An active Asset Instance as AssetRegistry shows it to this bank. */
async function registered(db: pg.Pool | pg.PoolClient, seriesCode: string) {
  const { rows } = await db.query<{ instance_id: string; noto_address: string }>(`SELECT instance_id, noto_address FROM registry_instance WHERE series_code = $1 AND status = 'ACTIVE'`, [seriesCode]);
  return rows[0] && { instanceId: rows[0].instance_id.toLowerCase(), noto: rows[0].noto_address };
}

const findTrade = async (db: pg.Pool | pg.PoolClient, tradeId: string, side: 'SELL' | 'BUY', lock = false) =>
  (await db.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1 AND side = $2${lock ? ' FOR UPDATE' : ''}`, [tradeId, side])).rows[0];

// ---- Instructions (operations.ts) ----

export interface ProposalPayload {
  /** Absent for a new trade; present, a new version of that trade. */
  tradeId?: string;
  buyer: string;
  seriesCode: string;
  settlementMode: 'FOP';
  nominal: string;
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
    settlementMode: { type: 'string', enum: ['FOP'] },
    nominal: { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Rupiah' },
    settlementDate: { type: 'string', format: 'date' },
    deadline: { type: 'string', format: 'date-time', description: 'The FoP trade deadline: no transfer is created at or after it' },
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

/** What a Trade Proposal needs before it may leave: another bank, an operable active Series, a business day, a future deadline. */
export async function checkProposal(db: pg.Pool | pg.PoolClient, p: ProposalPayload, organization: OrganizationConfig, now: Date, lock = false) {
  if (p.buyer === organization.id || p.buyer === biOrganizationId) throw new Problem(409, 'counterparty-not-allowed', 'A Trade Proposal goes to another bank, never to this bank or BI');
  await assertOperable(db, p.seriesCode);
  const series = await registered(db, p.seriesCode);
  if (!series) throw new Problem(409, 'series-not-active', 'The Series has no active Asset Instance in AssetRegistry');
  if (new Date(p.deadline) <= now) throw new Problem(409, 'trade-deadline-passed', 'The trade deadline has passed');
  const calendar = versionInEffect(await heldVersions(db), p.settlementDate);
  if (!calendar) throw new Problem(409, 'no-calendar-version', 'This bank holds no Business Calendar version in effect on the settlement date');
  if (!isBusinessDay(calendar, p.settlementDate)) throw new Problem(409, 'not-a-business-day', 'The settlement date is not a business day');
  if (p.tradeId) {
    const t = await findTrade(db, p.tradeId, 'SELL', lock);
    if (!t || t.buyer !== p.buyer || t.series_code !== p.seriesCode || !revisable.includes(t.status)) {
      throw new Problem(409, 'trade-not-revisable', 'Only a trade of this bank with the same buyer and Series, not yet transferred, takes a new version');
    }
    return { series, calendar, previous: t };
  }
  return { series, calendar, previous: undefined };
}

/** On approval: records the version and puts the signed trade.proposal in the outbox, both or neither. */
export async function approveProposal(db: pg.PoolClient, instruction: { id: string; payload: object }, organization: OrganizationConfig, chainId: number, now: Date) {
  const p = instruction.payload as ProposalPayload;
  const { series, calendar, previous } = await checkProposal(db, p, organization, now, true);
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
  };
  const commitment = commitmentOf(chainId, t);
  await db.query(
    `INSERT INTO secondary_trade (trade_id, side, seller, buyer, series_code, series_instance, settlement_mode, version, nominal, settlement_date, calendar_version, deadline, salt, commitment, status, history)
     VALUES ($1, 'SELL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PROPOSED', jsonb_build_array(jsonb_build_object('status', 'PROPOSED', 'version', $7::int, 'at', now())))
     ON CONFLICT (trade_id) DO UPDATE SET version = excluded.version, nominal = excluded.nominal, settlement_date = excluded.settlement_date,
       calendar_version = excluded.calendar_version, deadline = excluded.deadline, salt = excluded.salt, commitment = excluded.commitment, status = 'PROPOSED',
       acceptance = NULL, failure = NULL, history = secondary_trade.history || excluded.history, updated_at = now()`,
    [t.trade_id, t.seller, t.buyer, p.seriesCode, t.series_instance, t.settlement_mode, t.version, t.nominal, t.settlement_date, t.calendar_version, t.deadline, t.salt, commitment],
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
      settlementMode: t.settlement_mode,
      nominal: t.nominal,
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
 * this bank cannot verify is recorded REJECTED and answered with trade.rejection.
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
    settlementMode: 'FOP';
    nominal: string;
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
  };
  let problem: string | undefined;
  if (!same(commitmentOf(m.chainId, t), p.commitment)) problem = 'The commitment does not match the proposed terms';
  else if ((await registered(db, p.seriesCode))?.instanceId !== t.series_instance) problem = 'The Asset Instance is not the active one of the Series in AssetRegistry';
  else if ((await checkCalendarVersion(m, { calendarVersion: p.calendarVersion, businessDate: p.settlementDate })) === 'mismatch') {
    problem = `The proposal names Business Calendar version ${p.calendarVersion}, not the one in effect on ${p.settlementDate}`;
  }
  const status: TradeStatus = problem ? 'REJECTED' : 'PROPOSED';
  await db.query(
    `INSERT INTO secondary_trade (trade_id, side, seller, buyer, series_code, series_instance, settlement_mode, version, nominal, settlement_date, calendar_version, deadline, salt, commitment, status, history, failure)
     VALUES ($1, 'BUY', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, jsonb_build_array(jsonb_build_object('status', $14::text, 'version', $7::int, 'at', now())), $15)
     ON CONFLICT (trade_id) DO UPDATE SET version = excluded.version, nominal = excluded.nominal, settlement_date = excluded.settlement_date,
       calendar_version = excluded.calendar_version, deadline = excluded.deadline, salt = excluded.salt, commitment = excluded.commitment, status = excluded.status,
       acceptance = NULL, failure = excluded.failure, history = secondary_trade.history || excluded.history, updated_at = now()`,
    [t.trade_id, t.seller, t.buyer, p.seriesCode, t.series_instance, t.settlement_mode, t.version, t.nominal, t.settlement_date, t.calendar_version, t.deadline, t.salt, p.commitment, status, problem ?? null],
  );
  if (problem) {
    await enqueueMessage(db, { messageType: 'trade.rejection', recipientOrganizationId: t.seller, correlationId: t.trade_id, schemaVersion: 1, payload: { tradeId: t.trade_id, version: t.version, reason: problem } });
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
      WHERE trade_id = $1 AND side = 'BUY' AND seller = $2 AND status = 'ACCEPTED' AND version = $3`,
    [x.tradeId, e.senderOrganizationId, x.version, { transactionHash: x.transactionHash.toLowerCase(), blockNumber: x.blockNumber }],
  );
  if (!rowCount) console.error(JSON.stringify({ alert: 'trade-transfer-unmatched', senderOrganizationId: e.senderOrganizationId }));
}

// ---- Settlement (the Recovery Engine's handler) ----

export interface SecondaryTradesOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  organization: OrganizationConfig;
  chainId: number;
  paladin?: PaladinAdapter;
  now?: () => Date;
  log: FastifyBaseLogger;
}

/** A bank's `dfabi.secondary-fop` handler: the seller's transfer, and the buyer's check of what it received. */
export function secondaryTrades({ pool, engine, organization, chainId, paladin, now = () => new Date(), log }: SecondaryTradesOptions) {
  const holding = organization.wallets.find((w) => w.function === 'dfabi.holding')!.signingIdentity;

  const wait = async (t: TradeRow, why: string) => {
    await pool.query('UPDATE secondary_trade SET failure = $2, updated_at = now() WHERE trade_id = $1', [t.trade_id, `${t.status}: ${why}`.slice(0, 500)]);
    return false;
  };
  const end = async (t: TradeRow, status: 'EXPIRED' | 'FAILED', reason: string, attempt?: Attempt) => {
    await transaction(pool, async (db) => {
      await advance(db, t.trade_id, status);
      await db.query('UPDATE secondary_trade SET failure = $2 WHERE trade_id = $1', [t.trade_id, reason.slice(0, 500)]);
      if (attempt) await engine.mark(attempt, 'FAILED', null, db);
    });
    return false;
  };

  /** The transfer's attempt: an escalation limit at the trade deadline; a native transfer has no atom to recover. */
  const openAttempt = (t: TradeRow) =>
    engine.open({
      operationType,
      businessReference: t.trade_id,
      parties: [t.seller, t.buyer],
      signingIdentities: [holding],
      idempotencyKeys: { transfer: `${operationType}/${t.trade_id}/${t.version}` },
      deadline: t.deadline,
    });

  async function sellerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
    const series = await registered(pool, t.series_code);
    if (!series || series.instanceId !== t.series_instance) return wait(t, 'the Series is not active in AssetRegistry');

    if (t.status === 'ACCEPTED') {
      // AC-08.1: the acceptance binds this version and its commitment, and the commitment these terms.
      const verified = t.acceptance?.version === t.version && same(t.acceptance.commitment, t.commitment) && same(commitmentOf(chainId, t), t.commitment);
      if (!verified) return end(t, 'FAILED', 'The Trade Acceptance does not bind the current proposal version and commitment: no transfer');
      if (now() >= t.deadline) return end(t, 'EXPIRED', 'Past the FoP trade deadline before the transfer was created');
      // A new version approved meanwhile leaves the row: the transfer is never created for terms no longer accepted.
      const { rowCount } = await pool.query(
        `UPDATE secondary_trade SET status = 'TRANSFER_PENDING', failure = NULL, updated_at = now(),
                history = history || jsonb_build_array(jsonb_build_object('status', 'TRANSFER_PENDING', 'version', version, 'at', now()))
          WHERE trade_id = $1 AND status = 'ACCEPTED' AND version = $2`,
        [t.trade_id, t.version],
      );
      return rowCount === 1;
    }

    const attempt = await openAttempt(t);
    if (t.status === 'TRANSFER_PENDING') {
      const raw = nominalRaw(t.nominal);
      const data = notoDataCommitment(chainId, { operationType, reference: t.trade_id, wallet: holdingOf(t.buyer), amount: raw, salt: t.salt });
      const sent = await engine.submit(attempt, 'transfer', (key) => paladin.transferNoto(key, series.noto, holding, `${holdingOf(t.buyer)}@${t.buyer}`, raw, data));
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
  async function buyerStep(t: TradeRow, paladin: PaladinAdapter): Promise<boolean> {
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

  async function run(paladin: PaladinAdapter) {
    const { rows } = await pool.query<{ trade_id: string }>(
      `SELECT trade_id FROM secondary_trade WHERE (side = 'SELL' AND status IN ('ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED')) OR (side = 'BUY' AND status = 'LEDGER_SETTLED') ORDER BY created_at`,
    );
    // ponytail: the engine runs its handlers one at a time in one backend per Organization; a second replica needs a per-trade lock.
    for (const { trade_id } of rows) {
      for (;;) {
        const t = (await pool.query<TradeRow>(`SELECT ${columns} FROM secondary_trade WHERE trade_id = $1`, [trade_id])).rows[0]!;
        if (finalStatuses.includes(t.status)) break;
        try {
          if (!(await (t.side === 'SELL' ? sellerStep(t, paladin) : buyerStep(t, paladin)))) break;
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
        operationType,
        async run() {
          if (paladin) await run(paladin);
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
    settlementMode: { type: 'string', enum: ['FOP'] },
    nominal: { type: 'string', description: 'Rupiah' },
    settlementDate: { type: 'string', format: 'date' },
    calendarVersion: { type: 'integer' },
    deadline: { type: 'string', format: 'date-time', description: 'The FoP trade deadline' },
    commitment: { type: 'string', description: "The current version's TradeProposal commitment" },
    status: { type: 'string', enum: tradeStatuses },
    history: { type: 'array', items: { type: 'object', required: ['status', 'version', 'at'], properties: { status: { type: 'string' }, version: { type: 'integer' }, at: { type: 'string' } } } },
    acceptance: { type: ['object', 'null'], properties: { version: { type: 'integer' }, commitment: { type: 'string' } } },
    failure: { type: ['string', 'null'] },
    ledger: { type: ['object', 'null'], description: 'The transfer: finality evidence', properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } },
    attempt: { type: ['object', 'null'], properties: { status: { type: 'string' }, idempotencyKeys: { type: 'object', additionalProperties: { type: 'string' } } } },
  },
} as const;

const settlementSchema = {
  type: 'object',
  required: ['seriesCode', 'from', 'to', 'nominal', 'ledger'],
  properties: {
    seriesCode: { type: 'string' },
    from: { type: 'string', description: "The seller: the bank whose DFABI Holding Wallet paid" },
    to: { type: 'string', description: "The buyer: the bank whose DFABI Holding Wallet received" },
    nominal: { type: 'string', description: 'Rupiah' },
    ledger: { type: 'object', required: ['transactionHash', 'blockNumber'], properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } },
  },
} as const;

/** A bank's trades, both sides; BI's view of Secondary Settlements as they reached the ledger, never their terms. */
export async function secondaryTradeRoutes(app: FastifyInstance, { pool, paladin, organization, peers }: { pool: pg.Pool; paladin?: PaladinAdapter; organization: OrganizationConfig; peers?: PeerDirectory }) {
  if (organization.role === 'bank') {
    app.get(
      '/v1/secondary-trades',
      {
        config: { access: ['bank.operator', 'bank.approver', 'bank.viewer'] },
        schema: { summary: 'Secondary trades of this bank, as seller or buyer, newest first: the current proposal version, its acceptance and the transfer', response: { 200: { type: 'array', items: tradeSchema }, ...errors } },
      },
      // ponytail: unpaged; a sandbox bank holds a handful of trades.
      async () => {
        const { rows } = await pool.query<TradeRow & { attempt_status: string | null; idempotency_keys: Record<string, string> | null }>(
          `SELECT t.*, t.settlement_date::text AS settlement_date, t.nominal::text AS nominal, a.status AS attempt_status, a.idempotency_keys
             FROM secondary_trade t
             LEFT JOIN settlement_attempt a ON a.operation_type = '${operationType}' AND a.business_reference = t.trade_id::text AND a.attempt_number = 1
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
          settlementDate: t.settlement_date,
          calendarVersion: t.calendar_version,
          deadline: t.deadline.toISOString(),
          commitment: t.commitment,
          status: t.status,
          history: t.history,
          acceptance: t.acceptance && { version: t.acceptance.version, commitment: t.acceptance.commitment },
          failure: t.failure,
          ledger: t.finality,
          attempt: t.attempt_status && { status: t.attempt_status, idempotencyKeys: t.idempotency_keys! },
        }));
      },
    );
    return;
  }

  app.get(
    '/v1/secondary-settlements',
    {
      config: { access: ['bi.supervisor'] },
      schema: {
        summary: "DFABI transfers between banks' DFABI Holding Wallets, as BI's notary node sees them on the ledger; BI never sees the negotiation",
        response: { 200: { type: 'array', items: settlementSchema }, ...errors, 503: problemResponse },
      },
    },
    async () => {
      if (!paladin) throw new Problem(503, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const holdings = new Map<string, string>();
      for (const bank of (peers?.organizationIds() ?? []).filter((id) => id !== biOrganizationId)) {
        holdings.set((await paladin.resolveSigningIdentity(`${holdingOf(bank)}@${bank}`)).toLowerCase(), bank);
      }
      const { rows } = await pool.query<{ series_code: string; noto_address: string; registered_block: string | null }>(
        `SELECT series_code, noto_address, registered_block FROM registry_instance WHERE series_code <> 'RD' ORDER BY series_code`,
      );
      const found = [];
      // ponytail: reads every Noto transfer of every Series on each call; keep a checkpointed projection if this grows.
      for (const r of rows) {
        for (const x of await paladin.notoTransfers(r.noto_address, Number(r.registered_block ?? 0))) {
          if (!x.inputs.length) continue; // a mint
          const states = await paladin.notoStates(r.noto_address, [...x.inputs, ...x.outputs]);
          const from = holdings.get(states.find((s) => x.inputs.includes(s.id))?.owner.toLowerCase() ?? '');
          if (!from) continue;
          for (const out of states.filter((s) => x.outputs.includes(s.id))) {
            const to = holdings.get(out.owner.toLowerCase());
            if (!to || to === from) continue;
            found.push({ seriesCode: r.series_code, from, to, nominal: (BigInt(out.amount) / ledgerUnitsPerRupiah).toString(), ledger: { transactionHash: x.transactionHash, blockNumber: x.blockNumber } });
          }
        }
      }
      return found.reverse();
    },
  );
}
