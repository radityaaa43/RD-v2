// RD transfer between banks (spec §5.3, FR-04, ADR-0007): a native Noto transfer in hooks mode, `<bank>.rd.settlement` →
// `<bank>.rd.settlement`, with no atom. A Bank Operator makes an `rd.transfer` Instruction and a Bank Approver approves it.
// The paying bank's backend enforces its own daily and counterparty limits before anything is submitted (spec §6.1 rule
// 5); the RD hook, on BI's notary, enforces BI's policy and reverts the whole Noto transfer when it refuses (T5).
//
// The transfer runs as a Settlement Attempt of the Recovery Engine (src/recovery.ts) under one fixed idempotency key: a
// timeout is UNKNOWN, the node is asked about the key on every poll, and canonical state decides the outcome. It is never
// sent again under a new key. SETTLED needs the transfer's Noto event in a confirmed block, never a receipt alone.
//
// A transfer that cannot be paid at once goes to the payment queue (ADR-0025, src/rd-debits.ts): the bank signs it with its
// RD Settlement Wallet, and BI debits the bank when its turn comes (QUEUED). That holds when RD is short, or when the bank
// has another transfer waiting that goes first; the ledger refuses a direct transfer that would pass one. "Settle or
// reject" never queues. A waiting transfer is moved or cancelled by two persons and a signature, like the transfer itself.
//
// The payee bank records the RD it received from canonical Noto state on its own node, after finality: the Noto events
// of RD in confirmed blocks, and the output states its node holds for its RD Settlement Wallet.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { notoDataCommitment } from './commitments.ts';
import type { Envelope } from './business-message.ts';
import { biOrganizationId, settlementWallet, type OrganizationConfig } from './config.ts';
import { isCompromised } from './integrity.ts';
import { ledgerListener, notoTransfersListener } from './ledger-events.ts';
import { enqueueMessage } from './messaging.ts';
import { pageQuerySchema, pageSchema, keysetPage } from './pagination.ts';
import type { NotoTransfer, PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { attemptStatuses, type AttemptStatus, type RecoveryEngine } from './recovery.ts';
import { debitRank, directTransferData, purposeBytes, rdDigests, transferKind } from './rd-terms.ts';
import { transaction, tryLocked } from './db.ts';

export const operationType = 'rd.transfer';
const statuses = ['PENDING', 'UNKNOWN', 'QUEUED', 'SETTLED', 'FAILED', 'REJECTED', 'CANCELLED'] as const;
type Status = (typeof statuses)[number];
/** An escalation limit only: a native transfer has no atom, so no D_trade and execution is never cut off. */
const escalationLimitMs = 15 * 60_000;
/** How long a transfer that shows this node no state is examined again for states that reach the node late (#82). */
const lateStatesWindowMs = 10 * 60_000;

export interface TransferPayload {
  recipient: string;
  amount: string;
  urgent?: boolean;
  /** 1 goes first. */
  priority?: number;
  purposeCode?: string;
  /** Never queued: paid at once, or not at all. */
  settleOrReject?: boolean;
}

const placeFields = {
  urgent: { type: 'boolean', description: 'Ahead of every transfer that is not; BI sets which purposes may be' },
  priority: { type: 'integer', minimum: 1, maximum: 9, description: '1 goes first among the urgent, or among the others' },
} as const;

export const transferPayload = {
  type: 'object',
  required: ['recipient', 'amount'],
  additionalProperties: false,
  properties: {
    recipient: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 50, description: 'The payee bank (Organization id); its RD Settlement Wallet receives' },
    amount: { type: 'string', pattern: '^[1-9][0-9]*00$', maxLength: 78, description: 'Raw ledger units (scale 4), decimal string, whole sen' },
    ...placeFields,
    purposeCode: { type: 'string', pattern: '^[A-Z0-9]{4}$', description: 'CASH when absent' },
    settleOrReject: { type: 'boolean', description: 'Never wait in the payment queue: paid at once, or rejected' },
  },
} as const;

export const reorderPayload = {
  type: 'object',
  required: ['transferId', 'urgent', 'priority'],
  additionalProperties: false,
  properties: { transferId: { type: 'string', format: 'uuid', description: 'A queued transfer of this bank' }, ...placeFields },
} as const;

export const cancelTransferPayload = {
  type: 'object',
  required: ['transferId', 'reason'],
  additionalProperties: false,
  properties: { transferId: { type: 'string', format: 'uuid', description: 'A queued transfer of this bank' }, reason: { type: 'string', minLength: 1, maxLength: 500 } },
} as const;

type PendingChange = ({ kind: 'CANCEL' } | { kind: 'ORDER'; urgent: boolean; priority: number }) & { sent?: boolean };

interface TransferRow {
  id: string;
  direction: 'OUTGOING' | 'INCOMING';
  wallet: string;
  counterparty: string | null;
  counterparty_wallet: string | null;
  amount: string;
  commitment: string | null;
  status: Status;
  failure: string | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  urgent: boolean;
  priority: number;
  purpose_code: string;
  settle_or_reject: boolean;
  debit_id: string | null;
  debit_expiry: Date | null;
  order_changes: number;
  pending_change: PendingChange | null;
  change_refusal: string | null;
  transaction_hash: string | null;
  created_at: Date;
  created_at_key: string;
  updated_at: Date;
}

const walletOf = (organization: OrganizationConfig) => organization.wallets.find((w) => w.function === 'rd.settlement')!;
const today = `(now() AT TIME ZONE 'Asia/Jakarta')::date`;

/** What the bank paid today (WIB business date), in all and to one counterparty; one that failed, was rejected or cancelled moved nothing. */
async function paidToday(db: pg.Pool | pg.PoolClient, counterparty: string | null) {
  const { rows } = await db.query<{ total: string; counterparty: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS total, coalesce(sum(amount) FILTER (WHERE counterparty = $1), 0)::text AS counterparty
       FROM rd_transfer WHERE direction = 'OUTGOING' AND status NOT IN ('FAILED', 'REJECTED', 'CANCELLED') AND business_date = ${today}`,
    [counterparty],
  );
  return { total: BigInt(rows[0]!.total), counterparty: BigInt(rows[0]!.counterparty) };
}

/**
 * The bank's own limits (spec §6.1 rule 5): it pays only the counterparties its configuration lists, within each one's
 * daily limit and its daily limit in all. Refuses with a Problem; nothing reaches the ledger.
 */
export async function checkTransfer(db: pg.Pool | pg.PoolClient, payload: TransferPayload, organization: OrganizationConfig) {
  const limits = organization.rdTransferLimits;
  const counterpartyLimit = limits?.counterparties?.[payload.recipient];
  if (payload.recipient === organization.id || counterpartyLimit === undefined) {
    throw new Problem(409, 'counterparty-not-allowed', 'Not one of this bank’s RD transfer counterparties');
  }
  const amount = BigInt(payload.amount);
  const paid = await paidToday(db, payload.recipient);
  if (counterpartyLimit !== '0' && paid.counterparty + amount > BigInt(counterpartyLimit)) {
    throw new Problem(409, 'counterparty-limit-exceeded', 'Above what this bank’s daily limit for this counterparty leaves today');
  }
  if (limits?.daily && paid.total + amount > BigInt(limits.daily)) {
    throw new Problem(409, 'daily-limit-exceeded', 'Above what this bank’s daily RD transfer limit leaves today');
  }
}

/**
 * On approval, in the approval's transaction: checks the limits again, one approval at a time, then records the transfer
 * with its NotoData commitment. The handler submits it.
 */
export async function approveTransfer(db: pg.PoolClient, instruction: { id: string; payload: object }, organization: OrganizationConfig, chainId: number) {
  const payload = instruction.payload as TransferPayload;
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('rd-transfer-limits'))`);
  await checkTransfer(db, payload, organization);
  const counterpartyWallet = settlementWallet(payload.recipient);
  const salt = `0x${randomBytes(32).toString('hex')}`;
  const commitment = notoDataCommitment(chainId, { operationType, reference: instruction.id, wallet: counterpartyWallet, amount: payload.amount, salt });
  await db.query(
    `INSERT INTO rd_transfer (id, direction, wallet, counterparty, counterparty_wallet, amount, business_date, salt, commitment, status, urgent, priority, purpose_code, settle_or_reject)
     VALUES ($1, 'OUTGOING', $2, $3, $4, $5, ${today}, $6, $7, 'PENDING', $8, $9, $10, $11)`,
    [instruction.id, walletOf(organization).id, payload.recipient, counterpartyWallet, payload.amount, salt, commitment, payload.urgent ?? false, payload.priority ?? 5, payload.purposeCode ?? 'CASH', payload.settleOrReject ?? false],
  );
}

/** A transfer in the queue that no earlier change is still under way for; an urgent one stays urgent. */
export async function checkQueued(db: pg.Pool | pg.PoolClient, { transferId, urgent }: { transferId: string; urgent?: boolean }, lock = false) {
  const { rows } = await db.query<TransferRow>(`SELECT * FROM rd_transfer WHERE id = $1 AND direction = 'OUTGOING'${lock ? ' FOR UPDATE' : ''}`, [transferId]);
  const t = rows[0];
  if (!t) throw new Problem(404, 'transfer-not-found', 'No such RD transfer of this bank');
  if (t.status !== 'QUEUED' || t.transaction_hash) throw new Problem(409, 'transfer-not-queued', 'Only a transfer that waits in the payment queue is changed');
  if (t.pending_change) throw new Problem(409, 'change-pending', 'BI has not answered the last change of this transfer yet');
  if (t.urgent && urgent === false) throw new Problem(409, 'transfer-stays-urgent', 'An urgent transfer stays urgent');
}

/** On approval, in its transaction: the handler signs the change and sends it to BI. */
export async function approveChange(db: pg.PoolClient, transferId: string, change: PendingChange) {
  await checkQueued(db, { transferId, urgent: change.kind === 'ORDER' ? change.urgent : undefined }, true);
  await db.query('UPDATE rd_transfer SET pending_change = $2, change_refusal = NULL, updated_at = now() WHERE id = $1', [transferId, change]);
}

/** Today's end of the RD service hours (WIB, HH:MM; midnight when not set), or tomorrow's once it has passed. */
export function serviceEnd(now: Date, closes = '24:00') {
  const [h, m] = closes.split(':').map(Number) as [number, number];
  const wib = 7 * 3_600_000;
  const day = 24 * 3_600_000;
  const end = Math.floor((now.getTime() + wib) / day) * day - wib + (h * 60 + m) * 60_000;
  return new Date(end > now.getTime() ? end : end + day);
}

/** RD's Noto as this bank knows it from AssetRegistry, with the block its Noto events are read from. */
async function rdNoto(db: pg.Pool) {
  const { rows } = await db.query<{ noto_address: string; registered_block: string }>(
    `SELECT noto_address, registered_block FROM registry_instance WHERE series_code = 'RD' AND status = 'ACTIVE' AND registered_block IS NOT NULL`,
  );
  return rows[0] && { noto: rows[0].noto_address, startBlock: Number(rows[0].registered_block) };
}

export interface TransfersOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  paladin?: PaladinAdapter;
  organization: OrganizationConfig;
  chainId: number;
  /** When the RD service hours end (WIB, HH:MM): a queued transfer not paid by then is rejected. */
  serviceCloses?: string;
  now?: () => Date;
  pollMs: number;
  log: FastifyBaseLogger;
}

/** A bank's RD transfers: the Recovery Engine's `rd.transfer` handler and the listener for RD's Noto events. */
export function transfers({ pool, engine, paladin, organization, chainId, serviceCloses, now = () => new Date(), pollMs, log }: TransfersOptions) {
  const wallet = walletOf(organization);
  const listener = paladin
    ? ledgerListener<NotoTransfer>({
        pool,
        pollMs,
        log,
        source: async () => {
          const rd = await rdNoto(pool);
          return rd ? { listener: notoTransfersListener(rd.noto), startBlock: rd.startBlock, read: (from) => paladin.notoTransfers(rd.noto, from) } : null;
        },
      })
    : undefined;

  const update = (db: pg.Pool | pg.PoolClient, id: string, status: Status, failure: string | null, finality: object | null = null) =>
    db.query('UPDATE rd_transfer SET status = $2, failure = $3, finality = coalesce($4, finality), updated_at = now() WHERE id = $1', [
      id,
      status,
      failure?.slice(0, 500) ?? null,
      finality,
    ]);

  const addressOf = async (signingIdentity: string, paladin: PaladinAdapter) => (await paladin.resolveSigningIdentity(signingIdentity)).toLowerCase();

  /** Signs the transfer for the payment queue and sends it to BI. From here on this bank never pays it itself. */
  async function enqueue(t: TransferRow, noto: string, paladin: PaladinAdapter, why: string) {
    const expiry = serviceEnd(now(), serviceCloses);
    const entry = {
      urgent: t.urgent,
      priority: t.priority,
      amount: t.amount,
      expiry: Math.floor(expiry.getTime() / 1000),
      contractRef: t.commitment!,
      nonce: `0x${randomBytes(32).toString('hex')}`,
    };
    const debit = rdDigests(noto, chainId).debit({
      ...entry,
      kind: transferKind,
      payer: await addressOf(wallet.signingIdentity, paladin),
      payee: await addressOf(`${t.counterparty_wallet}@${t.counterparty}`, paladin),
      notBefore: 0,
      purposeCode: purposeBytes(t.purpose_code),
    });
    const signature = await paladin.signDigest(wallet.signingIdentity, debit);
    await transaction(pool, async (db) => {
      await db.query(`UPDATE rd_transfer SET status = 'QUEUED', failure = $2, debit_id = $3, debit_expiry = $4, updated_at = now() WHERE id = $1`, [t.id, why, debit, expiry]);
      await enqueueMessage(db, {
        messageType: 'rd.debit.submitted',
        recipientOrganizationId: biOrganizationId,
        correlationId: t.id,
        schemaVersion: 1,
        payload: { transferId: t.id, payee: t.counterparty!, purposeCode: t.purpose_code, signature, ...entry },
      });
    });
  }

  /** What a transfer not sent yet has to wait for, if anything. The ledger decides again when it is paid directly. */
  async function waitsFor(t: TransferRow, noto: string, paladin: PaladinAdapter) {
    if (BigInt(t.amount) > BigInt(await paladin.notoBalance(noto, wallet.signingIdentity))) return 'Not enough RD';
    const { rows } = await pool.query<TransferRow>(`SELECT urgent, priority FROM rd_transfer WHERE status = 'QUEUED'`);
    if (!t.settle_or_reject && rows.some((q) => debitRank(q.urgent, q.priority) <= debitRank(t.urgent, t.priority))) return 'Behind another transfer of this bank';
    return undefined;
  }

  /** Signs an approved change of a queued transfer and sends it to BI. */
  async function sendChange(t: TransferRow, noto: string, paladin: PaladinAdapter) {
    const change = t.pending_change!;
    const digests = rdDigests(noto, chainId);
    const number = t.order_changes + 1;
    const digest = change.kind === 'CANCEL' ? digests.cancellation(t.debit_id!) : digests.order(t.debit_id!, change.urgent, change.priority, number);
    const signature = await paladin.signDigest(wallet.signingIdentity, digest);
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`UPDATE rd_transfer SET pending_change = pending_change || '{"sent": true}' WHERE id = $1 AND status = 'QUEUED' AND pending_change IS NOT NULL`, [t.id]);
      if (!rowCount) return;
      await enqueueMessage(db, {
        messageType: change.kind === 'CANCEL' ? 'rd.debit.cancelled' : 'rd.debit.reordered',
        recipientOrganizationId: biOrganizationId,
        correlationId: t.id,
        schemaVersion: 1,
        payload: { transferId: t.id, signature, ...(change.kind === 'ORDER' ? { urgent: change.urgent, priority: change.priority, number } : {}) },
      });
    });
  }

  /** BI says it debited this bank: SETTLED once this bank's own node shows the payment in a confirmed block, for the signed amount. */
  async function confirmDebit(t: TransferRow, noto: string, paladin: PaladinAdapter) {
    const { rows } = await pool.query<{ event: NotoTransfer }>('SELECT event FROM ledger_event WHERE listener = $1 AND transaction_hash = $2', [notoTransfersListener(noto), t.transaction_hash]);
    const e = rows[0]?.event;
    if (!e) return;
    const own = await addressOf(wallet.signingIdentity, paladin);
    const states = (await paladin.notoStates(noto, [...e.inputs, ...e.outputs])).filter((s) => s.owner === own);
    const sum = (ids: string[]) => states.filter((s) => ids.includes(s.id)).reduce((total, s) => total + BigInt(s.amount), 0n);
    const paid = sum(e.inputs) - sum(e.outputs);
    if (paid !== BigInt(t.amount)) return update(pool, t.id, 'QUEUED', `BI's payment took ${paid} from this bank's Wallet as its node shows it, not the amount signed`);
    await update(pool, t.id, 'SETTLED', null, { transactionHash: e.transactionHash, blockNumber: e.blockNumber });
  }

  /** Submits the transfer once under its fixed key, or asks the node about it; ends it from canonical state. */
  async function settle(t: TransferRow & { salt: string }, noto: string, paladin: PaladinAdapter) {
    const key = `rd-transfer/${t.id}`;
    if (t.status === 'PENDING' && !(await paladin.transaction(key)) && !(await isCompromised(pool, noto))) {
      const why = await waitsFor(t, noto, paladin);
      if (why) return t.settle_or_reject ? update(pool, t.id, 'REJECTED', why) : enqueue(t, noto, paladin, why);
    }
    const attempt = await engine.open({
      operationType,
      businessReference: t.id,
      parties: [organization.id, t.counterparty!],
      signingIdentities: [wallet.signingIdentity],
      idempotencyKeys: { transfer: key },
      deadline: new Date(t.created_at.getTime() + escalationLimitMs),
    });
    // This bank's own integrity check, or BI's notice, holds a transfer not yet sent (§5.11); one already sent is read to its end.
    const { rowCount: queued } = await pool.query(`SELECT 1 FROM rd_transfer WHERE status = 'QUEUED' LIMIT 1`);
    // Its place is named only while the bank has others waiting: the payee reads the data too.
    const data = queued ? directTransferData(t.commitment!, t.urgent, t.priority) : t.commitment!;
    const sent = await engine.submit(
      attempt,
      'transfer',
      (key) => paladin.transferNoto(key, noto, wallet.signingIdentity, `${t.counterparty_wallet}@${t.counterparty}`, t.amount, data),
      { holdWhile: async () => ((await isCompromised(pool, noto)) ? 'the COMPROMISED RD Asset Instance' : undefined) },
    );
    if (sent.status === 'pending' && sent.held) return update(pool, t.id, 'PENDING', `the transfer is ${sent.reason}`);
    if (sent.status === 'pending') return update(pool, t.id, 'UNKNOWN', sent.reason ?? 'submitted; the outcome is not known yet');
    if (sent.status === 'failed') {
      await engine.mark(attempt, 'FAILED');
      // Refused for what changed since it was looked at: another transfer goes first, or the RD is gone.
      if (/NotNext|PD200005/.test(sent.failure)) return t.settle_or_reject ? update(pool, t.id, 'REJECTED', sent.failure) : enqueue(t, noto, paladin, sent.failure);
      return update(pool, t.id, 'FAILED', sent.failure);
    }
    const { rows } = await pool.query<{ block_number: string }>('SELECT block_number FROM ledger_event WHERE listener = $1 AND transaction_hash = $2', [
      notoTransfersListener(noto),
      sent.receipt.transactionHash,
    ]);
    if (!rows[0]) return update(pool, t.id, 'PENDING', null); // final only once a confirmed block shows it
    const finality = { transactionHash: sent.receipt.transactionHash, blockNumber: Number(rows[0].block_number) };
    await transaction(pool, async (db) => {
      await update(db, t.id, 'SETTLED', null, finality);
      await engine.mark(attempt, 'SETTLED', finality, db);
    });
  }

  /**
   * Records the RD other banks paid to this bank's RD Settlement Wallet: each RD Noto transfer in a confirmed block whose
   * outputs this node holds for the Wallet. A mint (no inputs) is an RD Issuance; a transfer spending this Wallet's own
   * states is its own payment, and its change is not income.
   */
  async function receive(noto: string, paladin: PaladinAdapter) {
    const checkpoint = `rd-incoming:${noto.toLowerCase()}`;
    const { rows: at } = await pool.query<{ next_block: string }>('SELECT next_block FROM ledger_checkpoint WHERE listener = $1', [checkpoint]);
    const fromBlock = Number(at[0]?.next_block ?? 0);
    const { rows } = await pool.query<{ event: NotoTransfer; recent: boolean }>(
      `SELECT event, received_at > now() - make_interval(secs => $3) AS recent FROM ledger_event
        WHERE listener = $1 AND block_number >= $2 ORDER BY block_number, log_index`,
      [notoTransfersListener(noto), fromBlock, lateStatesWindowMs / 1000],
    );
    if (!rows.length) return;
    const own = (await paladin.resolveSigningIdentity(wallet.signingIdentity)).toLowerCase();
    // A payee's states can reach its node after the block is indexed (Paladin distributes them on its own): a recent
    // transfer that shows this node nothing keeps the checkpoint at its block, so it is examined again until it is older
    // than the window. The node cannot tell "not ours" from "not here yet".
    // ponytail: every other bank's transfer is asked about again for the whole window; a Paladin receipt listener on
    // received states would avoid that if the event volume grows.
    let unresolved: number | undefined;
    for (const { event: e, recent } of rows) {
      if (!e.inputs.length) continue;
      const states = await paladin.notoStates(noto, [...e.inputs, ...e.outputs]);
      if (states.some((s) => e.inputs.includes(s.id) && s.owner === own)) continue;
      const received = states.filter((s) => e.outputs.includes(s.id) && s.owner === own && s.confirmed).reduce((sum, s) => sum + BigInt(s.amount), 0n);
      if (!received) {
        if (recent) unresolved ??= e.blockNumber;
        continue;
      }
      await pool.query(
        `INSERT INTO rd_transfer (id, direction, wallet, amount, business_date, status, finality, transaction_hash)
         VALUES ($1, 'INCOMING', $2, $3, ${today}, 'SETTLED', $4, $5)
         ON CONFLICT (transaction_hash) WHERE direction = 'INCOMING' DO NOTHING`,
        [randomUUID(), wallet.id, received.toString(), { transactionHash: e.transactionHash, blockNumber: e.blockNumber }, e.transactionHash],
      );
    }
    // The last block is examined again next time, like the listener's checkpoint: an insert is idempotent.
    const next = unresolved ?? Math.max(fromBlock, ...rows.map((r) => r.event.blockNumber));
    await pool.query(
      `INSERT INTO ledger_checkpoint (listener, next_block) VALUES ($1, $2)
       ON CONFLICT (listener) DO UPDATE SET next_block = greatest(ledger_checkpoint.next_block, excluded.next_block)`,
      [checkpoint, next],
    );
  }

  /** One run per transfer at a time, across every replica. */
  async function exclusively(id: string, work: () => Promise<unknown>) {
    await tryLocked(pool, `rd-transfer:${id}`, work, () => undefined);
  }

  return {
    start() {
      listener?.start();
      engine.register({
        operationType,
        async run() {
          const rd = paladin && (await rdNoto(pool));
          if (!paladin || !rd) return;
          const { rows } = await pool.query<TransferRow & { salt: string }>(
            `SELECT *, amount::text AS amount FROM rd_transfer WHERE direction = 'OUTGOING' AND (status IN ('PENDING', 'UNKNOWN')
                OR (status = 'QUEUED' AND (transaction_hash IS NOT NULL OR (pending_change IS NOT NULL AND NOT pending_change ? 'sent')))) ORDER BY created_at`,
          );
          for (const t of rows) {
            await exclusively(t.id, () => (t.status !== 'QUEUED' ? settle : t.transaction_hash ? confirmDebit : sendChange)(t, rd.noto, paladin)).catch((err: unknown) => {
              log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'RD transfer step failed; it is retried');
              return pool.query('UPDATE rd_transfer SET failure = $2, updated_at = now() WHERE id = $1', [t.id, String(err instanceof Error ? err.message : err).slice(0, 500)]);
            });
          }
          await receive(rd.noto, paladin);
        },
      });
    },
    async stop() {
      await listener?.stop();
    },
  };
}

/** rd.debit.status on the payer: why its transfer waits, or how it ended. One that ended, or that BI paid, changes no more. */
export async function receiveDebitStatus(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== biOrganizationId) {
    console.error(JSON.stringify({ alert: 'debit-status-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const p = e.payload as { transferId: string; status: 'WAITING' | 'SETTLED' | 'REJECTED' | 'CANCELLED'; urgent: boolean; priority: number; reason: string | null; change?: 'APPLIED' | 'REFUSED'; changeReason?: string; transactionHash?: string };
  await db.query(
    `UPDATE rd_transfer SET status = $2, failure = $3, transaction_hash = $4, urgent = $5, priority = $6, updated_at = now(),
            order_changes = order_changes + CASE WHEN $7 = 'APPLIED' AND pending_change->>'kind' = 'ORDER' THEN 1 ELSE 0 END,
            pending_change = CASE WHEN $7::text IS NULL AND $2 = 'QUEUED' THEN pending_change END,
            change_refusal = CASE WHEN $7::text IS NULL THEN change_refusal ELSE $8 END
      WHERE id = $1 AND status = 'QUEUED' AND transaction_hash IS NULL`,
    // SETTLED waits for this bank's own node.
    [p.transferId, p.status === 'WAITING' || p.status === 'SETTLED' ? 'QUEUED' : p.status, p.reason, p.transactionHash?.toLowerCase() ?? null, p.urgent, p.priority, p.change ?? null, p.changeReason ?? null],
  );
}

const transferSchema = {
  type: 'object',
  required: ['id', 'direction', 'counterparty', 'wallet', 'counterpartyWallet', 'amount', 'commitment', 'status', 'failure', 'ledger', 'attempt', 'urgent', 'priority', 'purposeCode', 'settleOrReject', 'expiresAt', 'changePending', 'changeRefusal', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    direction: { type: 'string', enum: ['OUTGOING', 'INCOMING'] },
    counterparty: { type: ['string', 'null'], description: 'The payee bank of an outgoing transfer; null on an incoming one: the ledger does not show the payer' },
    wallet: { type: 'string', description: "This bank's RD Settlement Wallet" },
    counterpartyWallet: { type: ['string', 'null'] },
    amount: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
    commitment: { type: ['string', 'null'], description: 'The NotoData commitment, the only data the transfer carries on the ledger' },
    status: { type: 'string', enum: statuses },
    failure: { type: ['string', 'null'], description: 'Why the transfer waits or ended unpaid, or why the last step stopped' },
    ledger: {
      type: ['object', 'null'],
      description: 'The transfer in a confirmed block: finality evidence',
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
    attempt: {
      type: ['object', 'null'],
      description: 'The Settlement Attempt an outgoing transfer runs as',
      required: ['status', 'idempotencyKeys'],
      properties: { status: { type: 'string', enum: attemptStatuses }, idempotencyKeys: { type: 'object', additionalProperties: { type: 'string' } } },
    },
    urgent: { type: 'boolean' },
    priority: { type: 'integer', description: '1 goes first' },
    purposeCode: { type: 'string' },
    settleOrReject: { type: 'boolean', description: 'Never queued' },
    expiresAt: { type: ['string', 'null'], format: 'date-time', description: 'Of a transfer that was queued: rejected when not paid by then' },
    changePending: { type: 'boolean', description: 'BI has not answered a change of order or a cancellation yet' },
    changeRefusal: { type: ['string', 'null'], description: 'Why BI refused the last change' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

type Listed = TransferRow & { attempt_status: AttemptStatus | null; idempotency_keys: Record<string, string> | null };

const toTransfer = (t: Listed) => ({
  id: t.id,
  direction: t.direction,
  counterparty: t.counterparty,
  wallet: t.wallet,
  counterpartyWallet: t.counterparty_wallet,
  amount: t.amount,
  commitment: t.commitment,
  status: t.status,
  failure: t.failure,
  ledger: t.finality,
  attempt: t.attempt_status && { status: t.attempt_status, idempotencyKeys: t.idempotency_keys! },
  urgent: t.urgent,
  priority: t.priority,
  purposeCode: t.purpose_code,
  settleOrReject: t.settle_or_reject,
  expiresAt: t.debit_expiry?.toISOString() ?? null,
  // Paid while a change was on its way, it is answered by the payment.
  changePending: t.status === 'QUEUED' && t.pending_change !== null,
  changeRefusal: t.change_refusal,
  createdAt: t.created_at.toISOString(),
  updatedAt: t.updated_at.toISOString(),
});

const readers = ['bank.operator', 'bank.approver', 'bank.viewer'] as const;
const amountSchema = { type: 'string', description: 'Raw ledger units (scale 4), decimal string' } as const;

/** A bank's RD transfers, outgoing and incoming, and what its own limits leave today. */
export async function transferRoutes(app: FastifyInstance, { pool, organization }: { pool: pg.Pool; organization: OrganizationConfig }) {
  if (organization.role !== 'bank') return;

  app.get<{ Querystring: { limit: number; cursor?: string; status?: string } }>(
    '/v1/rd/transfers',
    {
      config: { access: readers },
      schema: {
        summary: 'RD transfers of this bank, oldest first',
        querystring: { ...pageQuerySchema, properties: { ...pageQuerySchema.properties, status: { type: 'string', enum: statuses } } },
        response: { 200: pageSchema(transferSchema), ...errors },
      },
    },
    async (request) =>
      keysetPage<Listed>(
        pool,
        request.query,
        `SELECT t.*, t.amount::text AS amount, t.created_at::text AS created_at_key, a.status AS attempt_status, a.idempotency_keys
           FROM rd_transfer t
           LEFT JOIN settlement_attempt a ON a.operation_type = '${operationType}' AND a.business_reference = t.id::text AND a.attempt_number = 1
          WHERE ($1::timestamptz IS NULL OR (t.created_at, t.id) > ($1::timestamptz, $2::uuid)) AND ($4::text IS NULL OR t.status = $4)
          ORDER BY t.created_at, t.id LIMIT $3`,
        toTransfer,
        (r) => [r.created_at_key, r.id],
        [request.query.status ?? null],
      ),
  );

  app.get(
    '/v1/rd/transfer-limits',
    {
      config: { access: readers },
      schema: {
        summary: "This bank's own RD transfer limits and what it paid against them today (WIB business date)",
        response: {
          200: {
            type: 'object',
            required: ['daily', 'counterparties'],
            properties: {
              daily: { type: ['object', 'null'], required: ['limit', 'used'], properties: { limit: amountSchema, used: amountSchema } },
              counterparties: {
                type: 'array',
                description: 'The only banks this bank pays; a limit of 0 means no limit of its own',
                items: { type: 'object', required: ['organizationId', 'limit', 'used'], properties: { organizationId: { type: 'string' }, limit: amountSchema, used: amountSchema } },
              },
            },
          },
          ...errors,
        },
      },
    },
    async () => {
      const limits = organization.rdTransferLimits;
      const total = await paidToday(pool, null);
      const counterparties = [];
      for (const [organizationId, limit] of Object.entries(limits?.counterparties ?? {})) {
        counterparties.push({ organizationId, limit, used: (await paidToday(pool, organizationId)).counterparty.toString() });
      }
      return { daily: limits?.daily ? { limit: limits.daily, used: total.total.toString() } : null, counterparties };
    },
  );
}
