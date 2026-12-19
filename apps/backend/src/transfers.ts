// RD transfer between banks (spec §5.3, FR-04, ADR-0007): a native Noto transfer in hooks mode, `<bank>.rd.settlement` →
// `<bank>.rd.settlement`, with no atom. A Bank Operator makes an `rd.transfer` Instruction and a Bank Approver approves it.
// The paying bank's backend enforces its own daily and counterparty limits before anything is submitted (spec §6.1 rule
// 5); the RD hook, on BI's notary, enforces BI's policy and reverts the whole Noto transfer when it refuses (T5).
//
// The transfer runs as a Settlement Attempt of the Recovery Engine (src/recovery.ts) under one fixed idempotency key: a
// timeout is UNKNOWN, the node is asked about the key on every poll, and canonical state decides the outcome. It is never
// sent again under a new key. SETTLED needs the transfer's Noto event in a confirmed block, never a receipt alone.
//
// The payee bank records the RD it received from canonical Noto state on its own node, after finality: the Noto events
// of RD in confirmed blocks, and the output states its node holds for its RD Settlement Wallet.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { notoDataCommitment } from './commitments.ts';
import type { OrganizationConfig } from './config.ts';
import { ledgerListener, notoTransfersListener } from './ledger-events.ts';
import { pageQuerySchema, pageSchema, keysetPage } from './pagination.ts';
import type { NotoTransfer, PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { attemptStatuses, type AttemptStatus, type RecoveryEngine } from './recovery.ts';
import { transaction, tryLocked } from './db.ts';

export const operationType = 'rd.transfer';
const statuses = ['PENDING', 'UNKNOWN', 'SETTLED', 'FAILED'] as const;
type Status = (typeof statuses)[number];
/** An escalation limit only: a native transfer has no atom, so no D_trade and execution is never cut off. */
const escalationLimitMs = 15 * 60_000;
/** How long a transfer that shows this node no state is examined again for states that reach the node late (#82). */
const lateStatesWindowMs = 10 * 60_000;

export interface TransferPayload {
  recipient: string;
  amount: string;
}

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
  created_at: Date;
  created_at_key: string;
  updated_at: Date;
}

const settlementWallet = (bank: string) => `${bank}.rd.settlement`;
const walletOf = (organization: OrganizationConfig) => organization.wallets.find((w) => w.function === 'rd.settlement')!;
const today = `(now() AT TIME ZONE 'Asia/Jakarta')::date`;

/** What the bank paid today (WIB business date), in all and to one counterparty; a FAILED transfer moved nothing. */
async function paidToday(db: pg.Pool | pg.PoolClient, counterparty: string | null) {
  const { rows } = await db.query<{ total: string; counterparty: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS total, coalesce(sum(amount) FILTER (WHERE counterparty = $1), 0)::text AS counterparty
       FROM rd_transfer WHERE direction = 'OUTGOING' AND status <> 'FAILED' AND business_date = ${today}`,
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
    `INSERT INTO rd_transfer (id, direction, wallet, counterparty, counterparty_wallet, amount, business_date, salt, commitment, status)
     VALUES ($1, 'OUTGOING', $2, $3, $4, $5, ${today}, $6, $7, 'PENDING')`,
    [instruction.id, walletOf(organization).id, payload.recipient, counterpartyWallet, payload.amount, salt, commitment],
  );
}

/** RD's Noto as this bank knows it from AssetRegistry, with the block its Noto events are read from. */
async function rdNoto(db: pg.Pool) {
  const { rows } = await db.query<{ noto_address: string; registered_block: string; integrity_status: string }>(
    `SELECT noto_address, registered_block, integrity_status FROM registry_instance WHERE series_code = 'RD' AND status = 'ACTIVE' AND registered_block IS NOT NULL`,
  );
  return rows[0] && { noto: rows[0].noto_address, startBlock: Number(rows[0].registered_block), compromised: rows[0].integrity_status === 'COMPROMISED' };
}

export interface TransfersOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  paladin?: PaladinAdapter;
  organization: OrganizationConfig;
  pollMs: number;
  log: FastifyBaseLogger;
}

/** A bank's RD transfers: the Recovery Engine's `rd.transfer` handler and the listener for RD's Noto events. */
export function transfers({ pool, engine, paladin, organization, pollMs, log }: TransfersOptions) {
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

  /** Submits the transfer once under its fixed key, or asks the node about it; ends it from canonical state. */
  async function settle(t: TransferRow & { salt: string }, noto: string, compromised: boolean, paladin: PaladinAdapter) {
    const attempt = await engine.open({
      operationType,
      businessReference: t.id,
      parties: [organization.id, t.counterparty!],
      signingIdentities: [wallet.signingIdentity],
      idempotencyKeys: { transfer: `rd-transfer/${t.id}` },
      deadline: new Date(t.created_at.getTime() + escalationLimitMs),
    });
    // This bank's own integrity check, or BI's notice, holds a transfer not yet sent (§5.11); one already sent is read to its end.
    const sent = await engine.submit(
      attempt,
      'transfer',
      (key) => paladin.transferNoto(key, noto, wallet.signingIdentity, `${t.counterparty_wallet}@${t.counterparty}`, t.amount, t.commitment!),
      { holdWhile: async () => (compromised ? 'the COMPROMISED RD Asset Instance' : undefined) },
    );
    if (sent.status === 'pending' && sent.held) return update(pool, t.id, 'PENDING', `the transfer is ${sent.reason}`);
    if (sent.status === 'pending') return update(pool, t.id, 'UNKNOWN', sent.reason ?? 'submitted; the outcome is not known yet');
    if (sent.status === 'failed') {
      await engine.mark(attempt, 'FAILED');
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
            `SELECT *, amount::text AS amount FROM rd_transfer WHERE direction = 'OUTGOING' AND status IN ('PENDING', 'UNKNOWN') ORDER BY created_at`,
          );
          for (const t of rows) {
            await exclusively(t.id, () => settle(t, rd.noto, rd.compromised, paladin)).catch((err: unknown) => {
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

const transferSchema = {
  type: 'object',
  required: ['id', 'direction', 'counterparty', 'wallet', 'counterpartyWallet', 'amount', 'commitment', 'status', 'failure', 'ledger', 'attempt', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    direction: { type: 'string', enum: ['OUTGOING', 'INCOMING'] },
    counterparty: { type: ['string', 'null'], description: 'The payee bank of an outgoing transfer; null on an incoming one: the ledger does not show the payer' },
    wallet: { type: 'string', description: "This bank's RD Settlement Wallet" },
    counterpartyWallet: { type: ['string', 'null'] },
    amount: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
    commitment: { type: ['string', 'null'], description: 'The NotoData commitment, the only data the transfer carries on the ledger' },
    status: { type: 'string', enum: statuses },
    failure: { type: ['string', 'null'], description: 'Why the transfer failed, or why the last step stopped' },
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
  createdAt: t.created_at.toISOString(),
  updatedAt: t.updated_at.toISOString(),
});

const readers = ['bank.operator', 'bank.approver', 'bank.viewer'] as const;
const amountSchema = { type: 'string', description: 'Raw ledger units (scale 4), decimal string' } as const;

/** A bank's RD transfers, outgoing and incoming, and what its own limits leave today. */
export async function transferRoutes(app: FastifyInstance, { pool, organization }: { pool: pg.Pool; organization: OrganizationConfig }) {
  if (organization.role !== 'bank') return;

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/rd/transfers',
    {
      config: { access: readers },
      schema: { summary: 'RD transfers of this bank, oldest first', querystring: pageQuerySchema, response: { 200: pageSchema(transferSchema), ...errors } },
    },
    async (request) =>
      keysetPage<Listed>(
        pool,
        request.query,
        `SELECT t.*, t.amount::text AS amount, t.created_at::text AS created_at_key, a.status AS attempt_status, a.idempotency_keys
           FROM rd_transfer t
           LEFT JOIN settlement_attempt a ON a.operation_type = '${operationType}' AND a.business_reference = t.id::text AND a.attempt_number = 1
          WHERE $1::timestamptz IS NULL OR (t.created_at, t.id) > ($1::timestamptz, $2::uuid)
          ORDER BY t.created_at, t.id LIMIT $3`,
        toTransfer,
        (r) => [r.created_at_key, r.id],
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
