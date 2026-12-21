// The RD payment queue on BI (ADR-0025). A bank that cannot pay at once signs the transfer and BI's operator queues it in the
// RD obligation module, which decides whose turn it is. This backend only starts payments: it asks the module for each
// payer's next entry and debits the payer by exactly that one (`transferFrom`). Every poll is also the trigger for a higher
// balance and for a new entry.
//
// - RECEIVED: the payer's signed entry arrived. Urgent only for the purposes BI allows (RD_URGENT_PURPOSES), and
//   never waiting past the RD service hours BI sets (RD_SERVICE_CLOSES).
// - WAITING: on the ledger. The payer is told why it waits, never what its payee holds or may hold.
// - SETTLED, REJECTED (its time ended, on Besu) or CANCELLED (with the payer's signature): the payer is told.
//
// The payee of a DvP that withdraws its acceptance of an RD lock after the deadline goes the same way.
import { id as keccakText } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Envelope } from './business-message.ts';
import { settlementWallet } from './config.ts';
import { transaction, tryLocked } from './db.ts';
import { rdInstance, rdSigningIdentities } from './instances.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { enqueueMessage } from './messaging.ts';
import { isLedgerRevert, type HookMethod, type PaladinAdapter } from './paladin.ts';
import { pollLoop } from './poll.ts';
import { errorResponses } from './problem.ts';
import { currentRdPolicy } from './rd-policy.ts';
import { purposeBytes, rdDigests, serviceEnd, transferKind, type DebitTerms } from './rd-terms.ts';

type Change = { kind: 'CANCEL'; signature: string } | { kind: 'ORDER'; urgent: boolean; priority: number; number: number; signature: string };

interface Row {
  payer: string;
  transfer_id: string;
  payee: string;
  debit_id: string | null;
  urgent: boolean;
  priority: number;
  amount: string;
  expiry: Date;
  purpose_code: string;
  contract_ref: string;
  nonce: string;
  signature: string;
  status: 'RECEIVED' | 'WAITING' | 'SETTLED' | 'REJECTED' | 'CANCELLED';
  reason: string | null;
  change: Change | null;
  paying: boolean;
  transaction_hash: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Held by whatever writes to the obligation module or compares two of them. */
export const queueLock = 'rd-debits';

/** What the module answers for good: the same signed bytes are never accepted later. */
const final = /NotWaiting|InvalidSignature|InvalidTerms|AlreadySubmitted|OutsideTransferLimit|UnknownPurpose/;
const submitRefusals: Record<string, string> = { OutsideTransferLimit: 'Outside the RD transfer limit', InvalidTerms: 'The payee or this bank has no Wallet that BI registered for RD' };
/** The error's name is in the message or in that of its cause, as the node gave it. */
const refusalOf = (err: unknown): string | undefined =>
  err instanceof Error && isLedgerRevert(err) ? (final.exec(err.message)?.[0] ?? refusalOf(err.cause)) : undefined;

const seconds = (at: Date) => Math.floor(at.getTime() / 1000);

/** Tells the payer, in the transaction that records it. */
const tell = (db: pg.PoolClient, r: Row, more: { change?: 'APPLIED' | 'REFUSED'; changeReason?: string } = {}) =>
  enqueueMessage(db, {
    messageType: 'rd.debit.status',
    recipientOrganizationId: r.payer,
    correlationId: r.transfer_id,
    schemaVersion: 1,
    payload: {
      transferId: r.transfer_id,
      status: r.status,
      urgent: r.urgent,
      priority: r.priority,
      reason: r.reason,
      ...more,
      ...(r.transaction_hash ? { transactionHash: r.transaction_hash } : {}),
    },
  });

export interface RdDebitsOptions {
  pool: pg.Pool;
  paladin: PaladinAdapter;
  chainId: number;
  /** The purpose codes a bank may make urgent; every one when absent. */
  urgentPurposes?: string[];
  /** When the RD service hours end (WIB, HH:MM), for every bank: no entry is queued past it. */
  serviceCloses?: string;
  now?: () => Date;
  pollMs: number;
  log: FastifyBaseLogger;
}

export function rdDebits({ pool, paladin, chainId, urgentPurposes, serviceCloses, now = () => new Date(), pollMs, log }: RdDebitsOptions) {
  type Rd = NonNullable<Awaited<ReturnType<typeof rdInstance>>>;
  const walletOf = async (bank: string) => (await paladin.resolveSigningIdentity(`${settlementWallet(bank)}@${bank}`)).toLowerCase();
  const mayBeUrgent = (purpose: string) => !urgentPurposes || urgentPurposes.includes(purpose);
  const write = (r: Row, step: string, rd: Rd, method: HookMethod, args: unknown[]) =>
    ledgerWrite(pool, `rd-debit/${r.debit_id}/${step}`, (key) => paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.operator, method, args));

  /** Records a change of the row and tells the payer, both or neither. */
  async function record(r: Row, set: Partial<Row>, more: Parameters<typeof tell>[2] = {}) {
    const names = Object.keys(set);
    await transaction(pool, async (db) => {
      await db.query(`UPDATE rd_debit SET updated_at = now()${names.map((n, i) => `, ${n} = $${i + 3}`).join('')} WHERE payer = $1 AND transfer_id = $2`, [r.payer, r.transfer_id, ...Object.values(set)]);
      await tell(db, { ...r, ...set }, more);
    });
    Object.assign(r, set);
  }
  const waitsFor = async (r: Row, reason: string) => {
    if (r.reason !== reason) await record(r, { reason });
  };

  async function queue(r: Row, rd: Rd) {
    if (r.expiry <= now()) return record(r, { status: 'REJECTED', reason: 'Its time ended before it was queued' });
    if (r.expiry > serviceEnd(now(), serviceCloses)) return record(r, { status: 'REJECTED', reason: 'Its time ends after the RD service hours' });
    if (r.urgent && !mayBeUrgent(r.purpose_code)) return record(r, { status: 'REJECTED', reason: `BI allows no urgent transfer for purpose ${r.purpose_code}` });
    const terms: DebitTerms = {
      kind: transferKind,
      urgent: r.urgent,
      priority: r.priority,
      payer: await walletOf(r.payer),
      payee: await walletOf(r.payee),
      amount: r.amount,
      notBefore: 0,
      expiry: seconds(r.expiry),
      purposeCode: purposeBytes(r.purpose_code),
      contractRef: r.contract_ref,
      nonce: r.nonce,
    };
    r.debit_id = rdDigests(rd.noto, chainId).debit(terms);
    try {
      await write(r, 'submit', rd, 'submitDebit', [terms, r.signature]);
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) throw err;
      return record(r, { status: 'REJECTED', reason: submitRefusals[refusal] ?? `The RD obligation module refused it: ${refusal}` });
    }
    // The payer hears of it as it is paid or has to wait, in this same run.
    await pool.query(`UPDATE rd_debit SET status = 'WAITING', debit_id = $3, updated_at = now() WHERE payer = $1 AND transfer_id = $2`, [r.payer, r.transfer_id, r.debit_id]);
    r.status = 'WAITING';
  }

  /** The payer's own change: withdrawn, or another place. */
  async function applyChange(r: Row, rd: Rd, change: Change) {
    const refused = (changeReason: string) => record(r, { change: null }, { change: 'REFUSED', changeReason });
    if (change.kind === 'ORDER' && change.urgent && !r.urgent && !mayBeUrgent(r.purpose_code)) return refused(`BI allows no urgent transfer for purpose ${r.purpose_code}`);
    try {
      if (change.kind === 'CANCEL') await write(r, 'cancel', rd, 'cancelDebit', [r.debit_id, change.signature, keccakText(r.transfer_id)]);
      else await write(r, `order-${change.number}-${change.signature.slice(-8)}`, rd, 'reorderDebit', [r.debit_id, change.urgent, change.priority, change.signature, keccakText(r.transfer_id)]);
    } catch (err) {
      const refusal = refusalOf(err);
      if (!refusal) throw err;
      return refused(`The RD obligation module refused the change: ${refusal}`);
    }
    if (change.kind === 'CANCEL') await record(r, { status: 'CANCELLED', change: null, reason: null }, { change: 'APPLIED' });
    else await record(r, { urgent: change.urgent, priority: change.priority, change: null }, { change: 'APPLIED' });
  }

  async function pay(r: Row, rd: Rd) {
    // Kept until the outcome is known: after a lost reply the module no longer has the entry, and the same key answers.
    await pool.query('UPDATE rd_debit SET paying = true WHERE payer = $1 AND transfer_id = $2', [r.payer, r.transfer_id]);
    r.paying = true;
    try {
      const { transactionHash } = await ledgerWrite(pool, `rd-debit/${r.debit_id}/pay`, (key) =>
        paladin.transferNotoFrom(key, rd.noto, rdSigningIdentities.operator, `${settlementWallet(r.payer)}@${r.payer}`, `${settlementWallet(r.payee)}@${r.payee}`, r.amount, r.debit_id!),
      );
      await record(r, { status: 'SETTLED', paying: false, reason: null, transaction_hash: transactionHash });
    } catch (err) {
      if (isLedgerRevert(err)) {
        await pool.query('UPDATE rd_debit SET paying = false WHERE payer = $1 AND transfer_id = $2', [r.payer, r.transfer_id]);
        await waitsFor(r, 'The ledger refused it for now; it is tried again');
      }
      throw err;
    }
  }

  /** One payer's queue: at most one payment a poll, the one the module names. */
  async function settle(entries: Row[], rd: Rd) {
    const under = entries.find((r) => r.paying);
    if (under) return pay(under, rd);
    const { payer } = entries[0]!;
    const address = await walletOf(payer);
    const { policy } = (await currentRdPolicy(pool, rd.instanceId))!;
    const turn = await paladin.rdDebitTurn(rd.group, rd.hook, address, seconds(now()), entries.map((r) => r.debit_id!));
    const own = (list: { organizationId: string; wallet: string }[]) => list.some((w) => w.organizationId === payer && w.wallet === settlementWallet(payer));
    const held = policy.paused
      ? 'RD is paused'
      : !policy.marketOpen
        ? 'The RD market is closed'
        : own(policy.frozenWallets)
          ? "This bank's Wallet is frozen"
          : own(policy.suspendedWallets)
            ? 'This bank is suspended'
            : !own(policy.eligibleWallets)
              ? "This bank's Wallet is not eligible"
              : undefined;
    const balance = async () => BigInt((await paladin.hookMirror(rd.group, rd.hook, [address])).balances[address]!) - BigInt(policy.limits.minimumBalance);
    let due: Row | undefined;
    for (const r of entries) {
      if (held) await waitsFor(r, held);
      else if (turn.refusedPayee.includes(r.debit_id!)) await waitsFor(r, 'Its payee cannot receive RD now; it holds up no other transfer');
      else if (r.debit_id !== turn.next) await waitsFor(r, 'Behind another transfer of this bank');
      else if (policy.limits.perTransfer !== '0' && BigInt(r.amount) > BigInt(policy.limits.perTransfer)) {
        await waitsFor(r, 'Above the RD transfer limit, which changed since; it holds up the others until it is cancelled or its time ends');
      } else if (BigInt(r.amount) > (await balance())) await waitsFor(r, 'Not enough RD');
      else due = r;
    }
    if (due) await pay(due, rd);
  }

  async function withdrawAcceptance(w: { payee: string; payer: string; amount: string; deadline: string; nonce: string; signature: string }, rd: Rd) {
    const acceptance = rdDigests(rd.noto, chainId).acceptance({ payer: await walletOf(w.payer), payee: await walletOf(w.payee), amount: w.amount, deadline: Number(w.deadline), nonce: w.nonce });
    const { openAmount, delegated } = await paladin.rdAcceptance(rd.group, rd.hook, acceptance);
    // An atom holds the lock: either bank ends that first.
    if (delegated) return;
    if (openAmount !== '0') {
      try {
        await ledgerWrite(pool, `rd-acceptance/${acceptance}/withdraw`, (key) => paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.operator, 'withdrawAcceptance', [acceptance, w.signature]));
      } catch (err) {
        if (!refusalOf(err)) throw err;
        log.warn({ acceptance }, 'The withdrawal of an RD acceptance was refused');
      }
    }
    await pool.query('UPDATE rd_acceptance_withdrawal SET done_at = now() WHERE payee = $1 AND nonce = $2', [w.payee, w.nonce]);
  }

  async function step() {
    // Looked for without the lock, so an idle poll holds no connection.
    const { rows: open } = await pool.query(
      `SELECT 1 FROM rd_debit WHERE status IN ('RECEIVED', 'WAITING') UNION ALL SELECT 1 FROM rd_acceptance_withdrawal WHERE done_at IS NULL AND deadline <= $1 LIMIT 1`,
      [seconds(now())],
    );
    const rd = open.length ? await rdInstance(pool) : undefined;
    if (!rd) return;
    await tryLocked(pool, queueLock, () => run(rd), () => undefined);
  }

  // ponytail: one write after another, each waiting for its receipt; a queue of many banks needs one lane per payer.
  async function run(rd: Rd) {
    const each = async (work: () => Promise<unknown>) =>
      work().catch((err: unknown) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'An RD payment queue step failed; it is retried'));
    const { rows } = await pool.query<Row>(`SELECT *, amount::text AS amount FROM rd_debit WHERE status IN ('RECEIVED', 'WAITING') ORDER BY created_at, transfer_id`);
    for (const r of rows) {
      if (r.status === 'RECEIVED') await each(() => queue(r, rd));
      if (r.status !== 'WAITING' || r.paying) continue;
      if (r.change) await each(() => applyChange(r, rd, r.change!));
      if (r.status === 'WAITING' && r.expiry <= now()) {
        await each(async () => {
          await write(r, 'reject', rd, 'rejectDebits', [seconds(r.expiry), [r.debit_id], keccakText(r.transfer_id)]);
          await record(r, { status: 'REJECTED', change: null, reason: 'Its time ended before it could be paid' }, r.change ? { change: 'REFUSED', changeReason: 'Its time ended first' } : {});
        });
      }
    }
    // One whose end Besu does not confirm yet is past paying all the same.
    const waiting = rows.filter((r) => r.status === 'WAITING' && (r.paying || r.expiry > now()));
    for (const payer of new Set(waiting.map((r) => r.payer))) await each(() => settle(waiting.filter((r) => r.payer === payer), rd));
    const { rows: withdrawals } = await pool.query(`SELECT *, amount::text AS amount, deadline::text AS deadline FROM rd_acceptance_withdrawal WHERE done_at IS NULL AND deadline <= $1 ORDER BY created_at`, [seconds(now())]);
    for (const w of withdrawals) await each(() => withdrawAcceptance(w, rd));
  }

  let stop: (() => Promise<void>) | undefined;
  return {
    start() {
      stop = pollLoop(step, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'The RD payment queue failed a run; it is retried'));
    },
    stop: async () => stop?.(),
  };
}

// ---- Business Messages from a bank ----

export async function receiveDebitSubmitted(db: pg.PoolClient, e: Envelope) {
  const p = e.payload as { transferId: string; payee: string; urgent: boolean; priority: number; amount: string; expiry: number; purposeCode: string; contractRef: string; nonce: string; signature: string };
  await db.query(
    `INSERT INTO rd_debit (payer, transfer_id, payee, urgent, priority, amount, expiry, purpose_code, contract_ref, nonce, signature)
     VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
    [e.senderOrganizationId, p.transferId, p.payee, p.urgent, p.priority, p.amount, p.expiry, p.purposeCode, p.contractRef, p.nonce, p.signature],
  );
}

async function receiveChange(db: pg.PoolClient, e: Envelope, change: Change) {
  const { transferId } = e.payload as { transferId: string };
  const { rows } = await db.query<Row>(`SELECT *, amount::text AS amount FROM rd_debit WHERE payer = $1 AND transfer_id = $2 FOR UPDATE`, [e.senderOrganizationId, transferId]);
  // Ahead of the entry it changes: the inbox retries it until that has arrived.
  if (!rows[0]) throw new Error('debit-not-received');
  if (rows[0].status === 'RECEIVED' || rows[0].status === 'WAITING') await db.query('UPDATE rd_debit SET change = $3, updated_at = now() WHERE payer = $1 AND transfer_id = $2', [e.senderOrganizationId, transferId, change]);
  else await tell(db, rows[0], { change: 'REFUSED', changeReason: 'It had ended already' });
}

export async function receiveDebitReordered(db: pg.PoolClient, e: Envelope) {
  const { urgent, priority, number, signature } = e.payload as { urgent: boolean; priority: number; number: number; signature: string };
  await receiveChange(db, e, { kind: 'ORDER', urgent, priority, number, signature });
}

export const receiveDebitCancelled = (db: pg.PoolClient, e: Envelope) => receiveChange(db, e, { kind: 'CANCEL', signature: (e.payload as { signature: string }).signature });

export async function receiveAcceptanceWithdrawn(db: pg.PoolClient, e: Envelope) {
  const p = e.payload as { payer: string; amount: string; deadline: number; nonce: string; signature: string };
  await db.query(
    `INSERT INTO rd_acceptance_withdrawal (payee, nonce, payer, amount, deadline, signature) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [e.senderOrganizationId, p.nonce, p.payer, p.amount, p.deadline, p.signature],
  );
}

// ---- API ----

/** BI-only: every bank's entries. A bank sees its own among its transfers. */
export async function rdDebitRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.get(
    '/v1/rd/queue',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor'] },
      schema: {
        summary: 'The RD payment queue: each bank’s waiting transfers in the order they are paid, then the latest 50 that ended',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              required: ['transferId', 'payer', 'payee', 'amount', 'urgent', 'priority', 'purposeCode', 'status', 'reason', 'expiresAt', 'transactionHash', 'createdAt'],
              properties: {
                transferId: { type: 'string', format: 'uuid' },
                payer: { type: 'string' },
                payee: { type: 'string' },
                amount: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
                urgent: { type: 'boolean' },
                priority: { type: 'integer', description: '1 goes first' },
                purposeCode: { type: 'string' },
                status: { type: 'string', enum: ['RECEIVED', 'WAITING', 'SETTLED', 'REJECTED', 'CANCELLED'] },
                reason: { type: ['string', 'null'], description: 'Why it waits or was rejected, as its payer was told' },
                expiresAt: { type: 'string', format: 'date-time' },
                transactionHash: { type: ['string', 'null'] },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
          },
          ...errorResponses,
        },
      },
    },
    async () => {
      const open = await pool.query<Row>(`SELECT *, amount::text AS amount FROM rd_debit WHERE status IN ('RECEIVED', 'WAITING') ORDER BY payer, urgent DESC, priority, created_at`);
      const ended = await pool.query<Row>(`SELECT *, amount::text AS amount FROM rd_debit WHERE status NOT IN ('RECEIVED', 'WAITING') ORDER BY updated_at DESC LIMIT 50`);
      return [...open.rows, ...ended.rows].map((r) => ({
        transferId: r.transfer_id,
        payer: r.payer,
        payee: r.payee,
        amount: r.amount,
        urgent: r.urgent,
        priority: r.priority,
        purposeCode: r.purpose_code,
        status: r.status,
        reason: r.reason,
        expiresAt: r.expiry.toISOString(),
        transactionHash: r.transaction_hash,
        createdAt: r.created_at.toISOString(),
      }));
    },
  );
}
