// RD Issuance (spec §5.2, ADR-0007): funding first, mint second. The bank asks with a signed conversion.request after its
// maker-checker approval; BI's backend runs the saga ISSUANCE_REQUESTED → FUNDING_PENDING → FUNDED → MINT_PENDING → ISSUED,
// one recorded step at a time, so a restart resumes it; every ledger write carries a Paladin idempotency key and every
// Mock RTGS movement the Conversion Reference. ISSUED needs the mint's Noto event in a confirmed block, never a receipt
// alone; only then does BI answer with conversion.result.
//
// Failure (#80, spec §9.1 to §9.3): the issuance runs as a Settlement Attempt whose keys are fixed when it opens. A mint
// whose outcome is unknown is UNKNOWN: the node is asked about its key before anything is sent again, and canonical state
// decides it. Past the conversion settlement time limit the conversion escalates; that is never proof of failure.
// Compensation is void-before-compensate, each step under maker-checker: VOID_PENDING → VOIDED (the hook's private
// state shows the reference voided, so no mint can land) → REVERSAL_PENDING → COMPENSATED (Mock RTGS reversed the debit).
// If the mint wins the race with the void, the void reverts and the issuance settles as ISSUED.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Envelope } from './business-message.ts';
import { conversionReferenceCommitment, conversionTypes } from './commitments.ts';
import type { OrganizationConfig } from './config.ts';
import { rdSigningIdentities } from './deployments.ts';
import { ledgerListener } from './ledger-events.ts';
import { enqueueMessage, markSettlementFinalized } from './messaging.ts';
import { MockRtgsRefusal, type Confirmation, type MockRtgsAdapter } from './mock-rtgs.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import type { HookGroup, LedgerReceipt, NotoTransfer, PaladinAdapter } from './paladin.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import { conversionsLock, currentPause } from './reconciliation.ts';

const statuses = [
  'ISSUANCE_REQUESTED',
  'FUNDING_PENDING',
  'FUNDED',
  'MINT_PENDING',
  'ISSUED',
  'REJECTED',
  'VOID_PENDING',
  'VOIDED',
  'REVERSAL_PENDING',
  'COMPENSATED',
] as const;
type Status = (typeof statuses)[number];
const finalStatuses: readonly Status[] = ['ISSUED', 'REJECTED', 'COMPENSATED'];
const finalList = finalStatuses.map((s) => `'${s}'`).join(', ');

const attemptStatuses = ['PENDING', 'UNKNOWN', 'SETTLED', 'FAILED', 'CANCELLED'] as const;
type AttemptStatus = (typeof attemptStatuses)[number];

/** The Settlement Attempt an RD Issuance runs as (spec §2.9); one per Conversion Reference here. */
interface AttemptRow {
  id: string;
  attempt_number: number;
  signing_identities: string[];
  idempotency_keys: { rtgsDebit: string; register: string; mint: string; void: string; rtgsReversal: string };
  transactions: Partial<Record<'register' | 'mint' | 'void', LedgerReceipt>>;
  deadline: Date;
  status: AttemptStatus;
  finality: { transactionHash: string; blockNumber: number } | null;
}

const operationType = 'rd.issuance';

interface ConversionRow {
  id: string;
  organization_id: string;
  request_id: string;
  conversion_type: 'ISSUANCE';
  wallet: string;
  amount: string;
  status: Status;
  history: { status: Status; at: string }[];
  reference: string | null;
  salt: string | null;
  commitment: string | null;
  request_message_id: string | null;
  rtgs_confirmation: Confirmation | null;
  reversal_confirmation: Confirmation | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
  overdue_at: Date | null;
  created_at: Date;
  created_at_key: string;
  updated_at: Date;
}

const columns = '*, amount::text AS amount, created_at::text AS created_at_key';

/** The RD Settlement Wallet of a bank (spec §2.3): the only destination of its RD Issuance. */
const settlementWallet = (bank: string) => `${bank}.rd.settlement`;

/**
 * The Wallet on the bank's node, as the ledger names an owner there. In this sandbox a Wallet's id is also the name of its
 * Signing Identity (infra/local/organizations), and a node is named after its Organization.
 */
const walletOnLedger = (c: Pick<ConversionRow, 'wallet' | 'organization_id'>) => `${c.wallet}@${c.organization_id}`;

/** Moves a conversion to its next status, recording it in its history; a step that succeeds clears the last failure. */
async function advance(db: pg.Pool | pg.PoolClient, id: string, status: Status, set: Record<string, unknown> = {}) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  await db.query(
    `UPDATE conversion
        SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE id = $1`,
    [id, status, ...Object.values(set)],
  );
}

/** On a bank, when a Bank Approver approves an `rd.issuance` Instruction: records the request and sends it to BI. */
export async function requestIssuance(db: pg.PoolClient, instruction: { id: string; payload: { amount: string } }, organization: OrganizationConfig) {
  const wallet = organization.wallets.find((w) => w.function === 'rd.settlement')!.id;
  const request = { requestId: instruction.id, conversionType: 'ISSUANCE', wallet, amount: instruction.payload.amount };
  await db.query('INSERT INTO conversion (organization_id, request_id, conversion_type, wallet, amount) VALUES ($1, $2, $3, $4, $5)', [
    organization.id,
    request.requestId,
    request.conversionType,
    wallet,
    request.amount,
  ]);
  await enqueueMessage(db, { messageType: 'conversion.request', recipientOrganizationId: 'bi', correlationId: request.requestId, schemaVersion: 1, payload: request });
}

const resultOf = (c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount'>, outcome: Record<string, unknown>) => ({
  messageType: 'conversion.result',
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: 'ISSUANCE', wallet: c.wallet, amount: c.amount, ...outcome },
});

/**
 * conversion.request on BI (spec §5.2 step 2): creates the Conversion Reference. The same requestId keeps its reference;
 * the requestId reused with another Wallet or amount is refused and changes nothing.
 */
export async function receiveConversionRequest(db: pg.PoolClient, e: Envelope) {
  if (e.recipientOrganizationId !== 'bi' || e.senderOrganizationId === 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-request-misrouted', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const request = e.payload as { requestId: string; conversionType: 'ISSUANCE'; wallet: string; amount: string };
  const reference = `CR-${randomUUID()}`;
  const salt = `0x${randomBytes(32).toString('hex')}`;
  const commitment = conversionReferenceCommitment({ reference, conversionType: 'ISSUANCE', wallet: request.wallet, amount: request.amount, salt });
  const { rows } = await db.query<ConversionRow>(
    `INSERT INTO conversion (organization_id, request_id, conversion_type, wallet, amount, reference, salt, commitment, request_message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (organization_id, conversion_type, request_id) DO NOTHING RETURNING id`,
    [e.senderOrganizationId, request.requestId, request.conversionType, request.wallet, request.amount, reference, salt, commitment, e.messageId],
  );
  if (rows[0]) return;
  const { rows: known } = await db.query<ConversionRow>(
    `SELECT ${columns} FROM conversion WHERE organization_id = $1 AND conversion_type = $2 AND request_id = $3`,
    [e.senderOrganizationId, request.conversionType, request.requestId],
  );
  if (known[0]!.wallet === request.wallet && known[0]!.amount === request.amount) return; // the same request: no new effect
  await enqueueMessage(db, {
    ...resultOf({ request_id: request.requestId, wallet: request.wallet, amount: request.amount }, { status: 'REJECTED', reason: 'requestId already used with another Wallet or amount' }),
    recipientOrganizationId: e.senderOrganizationId,
  });
}

/** A conversion.status about the conversion: what the bank sees of it before its outcome. */
const statusOf = (c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount' | 'reference' | 'organization_id'>, status: 'OVERDUE' | 'VOIDED') => ({
  messageType: 'conversion.status',
  recipientOrganizationId: c.organization_id,
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: 'ISSUANCE', wallet: c.wallet, amount: c.amount, conversionReference: c.reference, status },
});

/**
 * conversion.status on a bank. OVERDUE only marks the escalation; VOIDED moves a conversion without an outcome. Either may
 * arrive after the outcome, which it never overrides.
 */
export async function receiveConversionStatus(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-status-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const n = e.payload as { requestId: string; wallet: string; amount: string; conversionReference: string; status: 'OVERDUE' | 'VOIDED' };
  const change =
    n.status === 'OVERDUE'
      ? 'overdue_at = coalesce(overdue_at, now())'
      : `status = 'VOIDED', history = history || jsonb_build_array(jsonb_build_object('status', 'VOIDED', 'at', now()))`;
  await db.query(
    `UPDATE conversion SET ${change}, reference = $4, updated_at = now()
      WHERE conversion_type = 'ISSUANCE' AND request_id = $1 AND wallet = $2 AND amount = $3 AND status NOT IN (${finalList})`,
    [n.requestId, n.wallet, n.amount, n.conversionReference],
  );
}

/** conversion.result on a bank: BI's outcome for the bank's own request, matched on its requestId, Wallet and amount. */
export async function receiveConversionResult(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-result-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const result = e.payload as { requestId: string; wallet: string; amount: string; status: 'ISSUED' | 'REJECTED' | 'COMPENSATED'; conversionReference?: string; reason?: string; ledger?: object };
  await db.query(
    `UPDATE conversion
        SET status = $4, history = history || jsonb_build_array(jsonb_build_object('status', $4::text, 'at', now())),
            reference = $5, finality = $6, failure = $7, updated_at = now()
      WHERE conversion_type = 'ISSUANCE' AND request_id = $1 AND wallet = $2 AND amount = $3 AND status NOT IN (${finalList})`,
    [result.requestId, result.wallet, result.amount, result.status, result.conversionReference ?? null, result.ledger ?? null, result.reason ?? null],
  );
}

/** BI's active RD Asset Instance, as its deployment saga recorded it. */
export async function rdInstance(db: pg.Pool | pg.PoolClient) {
  const { rows } = await db.query<{ group_id: string; group_address: string; hook_address: string; noto_address: string; noto_block: string }>(
    `SELECT g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address, n.receipt->>'blockNumber' AS noto_block
       FROM asset_instance a
       JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
       JOIN deployment_step n ON n.asset_instance_id = a.id AND n.step = 'deploy-noto'
      WHERE a.series_code = 'RD' AND a.status = 'ACTIVE'`,
  );
  const r = rows[0];
  return r && { group: { id: r.group_id, address: r.group_address } satisfies HookGroup, hook: r.hook_address, noto: r.noto_address, notoBlock: Number(r.noto_block) };
}

const transfersOf = (noto: string) => `noto-transfer:${noto.toLowerCase()}`;

/** A Mock RTGS confirmation id (a UUID) as the hook's `bytes32 rtgsConfirmation`: its 16 bytes, left-padded. */
const confirmationBytes32 = (confirmationId: string) => `0x${confirmationId.replaceAll('-', '').padStart(64, '0')}`;

/** The default conversion settlement time limit (spec §6.2): 15 minutes, an escalation limit. */
export const defaultConversionTimeLimitMs = 15 * 60_000;

export interface IssuancesOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  mockRtgs?: MockRtgsAdapter;
  pollMs: number;
  /** The conversion settlement time limit: past it a conversion escalates. */
  timeLimitMs?: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

const attemptOf = async (db: pg.Pool | pg.PoolClient, reference: string) =>
  (await db.query<AttemptRow>('SELECT * FROM settlement_attempt WHERE operation_type = $1 AND business_reference = $2 AND attempt_number = 1', [operationType, reference]))
    .rows[0];

/** BI's RD Issuance saga, the Recovery Engine's RD Issuance path, and the listener for RD's Noto events it waits on. */
export function issuances({ pool, paladin, mockRtgs, pollMs, timeLimitMs = defaultConversionTimeLimitMs, now = () => new Date(), log }: IssuancesOptions) {
  const ids = rdSigningIdentities;

  const listener = paladin
    ? ledgerListener<NotoTransfer>({
        pool,
        pollMs,
        log,
        source: async () => {
          const rd = await rdInstance(pool);
          return rd ? { listener: transfersOf(rd.noto), startBlock: rd.notoBlock, read: (from) => paladin.notoTransfers(rd.noto, from) } : null;
        },
      })
    : undefined;

  /** Opens the conversion's Settlement Attempt once, fixing its idempotency keys and deadline. */
  async function openAttempt(c: ConversionRow): Promise<AttemptRow> {
    const keys: AttemptRow['idempotency_keys'] = {
      rtgsDebit: c.reference!,
      register: `conversion/${c.id}/register`,
      mint: `conversion/${c.id}/mint`,
      void: `conversion/${c.id}/void`,
      rtgsReversal: c.reference!,
    };
    await pool.query(
      `INSERT INTO settlement_attempt (operation_type, business_reference, signing_identities, idempotency_keys, deadline)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [operationType, c.reference, [ids.conversionRegistrar, ids.minter], keys, new Date(c.created_at.getTime() + timeLimitMs)],
    );
    return (await attemptOf(pool, c.reference!))!;
  }

  const setAttempt = (a: AttemptRow, status: AttemptStatus, transactions: AttemptRow['transactions'] = {}) =>
    pool.query('UPDATE settlement_attempt SET status = $2, transactions = transactions || $3, updated_at = now() WHERE id = $1', [a.id, status, transactions]);

  /** Records what the attempt waits on, with its reason in the same write; the conversion keeps its status and the next poll looks again. */
  async function wait(c: ConversionRow, a: AttemptRow, status: AttemptStatus, why: string) {
    await transaction(pool, async (db) => {
      await db.query('UPDATE settlement_attempt SET status = $2, updated_at = now() WHERE id = $1', [a.id, status]);
      await db.query('UPDATE conversion SET failure = $2, updated_at = now() WHERE id = $1', [c.id, `${c.status}: ${why}`.slice(0, 500)]);
    });
    return false;
  }

  /** Pre-validation (spec §5.2 step 3): refuses what policy refuses; the hook still validates the mint itself. */
  async function precheck(c: ConversionRow): Promise<string | null> {
    if (c.wallet !== settlementWallet(c.organization_id)) return 'The wallet is not the RD Settlement Wallet of the requesting bank';
    if (!(await rdInstance(pool))) return 'RD has no active Asset Instance';
    if ((await currentPause(pool))?.paused) return 'RD conversions are paused';
    return null;
  }

  /** Refuses the conversion before anything was debited, and tells the bank why. */
  async function reject(c: ConversionRow, reason: string, attempt?: AttemptRow) {
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'REJECTED');
      await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason]);
      if (attempt) await db.query(`UPDATE settlement_attempt SET status = 'FAILED', updated_at = now() WHERE id = $1`, [attempt.id]);
      await enqueueMessage(db, { ...resultOf(c, { status: 'REJECTED', conversionReference: c.reference, reason }), recipientOrganizationId: c.organization_id });
    });
    return false;
  }

  /** Performs the step of the conversion's status; returns false when it must wait. */
  async function step(c: ConversionRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    if (c.status === 'ISSUANCE_REQUESTED') {
      const problem = await precheck(c);
      if (problem) return reject(c, problem);
      await openAttempt(c);
      await advance(pool, c.id, 'FUNDING_PENDING');
      return true;
    }

    const attempt = await openAttempt(c);
    const keys = attempt.idempotency_keys;

    if (c.status === 'FUNDING_PENDING') {
      // Status first: a movement whose reply was lost is found, never booked twice (spec §7.3).
      const request = { reference: keys.rtgsDebit, type: 'debit' as const, account: `giro.${c.organization_id}`, amount: c.amount };
      let confirmation = await mockRtgs.find('debit', request.reference);
      try {
        confirmation ??= await mockRtgs.move(request);
      } catch (err) {
        // A refusal booked nothing: funding first, so there is nothing to mint or compensate. A lost reply is asked again.
        if (err instanceof MockRtgsRefusal && err.problemType.endsWith(':insufficient-funds')) {
          return reject(c, 'Mock RTGS refused the debit: insufficient funds in the Giro Account', attempt);
        }
        throw err;
      }
      if (confirmation.account !== request.account || confirmation.amount !== request.amount || !(await mockRtgs.verify(confirmation))) {
        throw new Error('the Mock RTGS confirmation does not verify');
      }
      await advance(pool, c.id, 'FUNDED', { rtgs_confirmation: confirmation });
      return true;
    }

    const rd = await rdInstance(pool);
    if (!rd) throw new Error('RD has no active Asset Instance');

    if (c.status === 'FUNDED') {
      const wallet = await paladin.resolveSigningIdentity(walletOnLedger(c));
      const registered = await paladin.sendToHook(keys.register, rd.group, rd.hook, ids.conversionRegistrar, 'registerConversionReference', [
        c.commitment,
        conversionTypes.ISSUANCE,
        wallet,
        c.amount,
        confirmationBytes32(c.rtgs_confirmation!.confirmationId),
      ]);
      await setAttempt(attempt, 'PENDING', { register: registered });
      await advance(pool, c.id, 'MINT_PENDING');
      return true;
    }

    if (c.status === 'VOID_PENDING') {
      // Status before sending: a void already in the node's queue is waited for, never sent again.
      const sent = await paladin.transaction(keys.void);
      if (!sent) {
        try {
          await paladin.sendToHook(keys.void, rd.group, rd.hook, ids.conversionRegistrar, 'voidConversionReference', [c.commitment]);
        } catch {
          // The hook's state below decides, not this reply.
        }
      }
      // Canonical state decides the race with the mint (T14-A): exactly one of them lands.
      const reference = await paladin.conversionReferenceStatus(rd.group, rd.hook, c.commitment!);
      if (reference === 'VOIDED') {
        const done = await paladin.transaction(keys.void);
        await transaction(pool, async (db) => {
          await advance(db, c.id, 'VOIDED');
          await db.query(`UPDATE settlement_attempt SET status = 'CANCELLED', transactions = transactions || $2, updated_at = now() WHERE id = $1`, [
            attempt.id,
            done?.status === 'success' ? { void: done.receipt } : {},
          ]);
          await enqueueMessage(db, statusOf(c, 'VOIDED'));
        });
        return false;
      }
      if (reference === 'USED') {
        log.warn({ conversionId: c.id }, 'The mint landed before the void; the issuance settles and nothing is compensated');
        await advance(pool, c.id, 'MINT_PENDING');
        return true;
      }
      return wait(c, attempt, attempt.status, `the void is not confirmed on the ledger; the reference is ${reference}`);
    }

    if (c.status === 'VOIDED') return false; // the reversal waits for its own approval

    if (c.status === 'REVERSAL_PENDING') {
      // Money moves back only against canonical proof that no mint can land (spec §5.2): the void in the hook's state.
      const reference = await paladin.conversionReferenceStatus(rd.group, rd.hook, c.commitment!);
      if (reference !== 'VOIDED') {
        log.error({ alert: 'reversal-without-void', conversionId: c.id }, 'A reversal was approved but the Conversion Reference is not void');
        throw new Error(`the Conversion Reference is ${reference} in the hook, not VOIDED; nothing is reversed`);
      }
      const request = { reference: keys.rtgsReversal, type: 'reversal' as const, account: `giro.${c.organization_id}`, amount: c.amount };
      const confirmation = (await mockRtgs.find('reversal', request.reference)) ?? (await mockRtgs.move(request));
      if (confirmation.account !== request.account || confirmation.amount !== request.amount || !(await mockRtgs.verify(confirmation))) {
        throw new Error('the Mock RTGS reversal does not verify');
      }
      const reason = 'The mint could not land: BI voided the Conversion Reference on the ledger and reversed the Giro Account debit';
      await transaction(pool, async (db) => {
        await advance(db, c.id, 'COMPENSATED', { reversal_confirmation: confirmation });
        await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason]);
        await enqueueMessage(db, { ...resultOf(c, { status: 'COMPENSATED', conversionReference: c.reference, reason }), recipientOrganizationId: c.organization_id });
      });
      return false;
    }

    // MINT_PENDING. A timeout is never a failure (spec §9.1): the node is asked about the mint's key before anything is
    // sent, so a pending or reverted mint is never submitted again, and never under another key.
    let mint = attempt.transactions.mint;
    if (!mint) {
      const known = await paladin.transaction(keys.mint);
      if (known?.status === 'pending') return wait(c, attempt, 'UNKNOWN', 'the mint is submitted but not confirmed; waiting for canonical state');
      if (known?.status === 'failed') return wait(c, attempt, 'FAILED', `the mint reverted: ${known.failure}`);
      if (known) mint = known.receipt;
      else {
        try {
          mint = await paladin.mintNoto(keys.mint, rd.noto, ids.minter, walletOnLedger(c), c.amount, c.commitment!);
        } catch (err) {
          return wait(c, attempt, 'UNKNOWN', `the mint's outcome is unknown: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const { transactionId, transactionHash, blockNumber } = mint;
      await setAttempt(attempt, 'PENDING', { mint: { transactionId, transactionHash, blockNumber } });
    }
    const { rows } = await pool.query<{ block_number: string }>(
      'SELECT block_number FROM ledger_event WHERE listener = $1 AND transaction_hash = $2',
      [transfersOf(rd.noto), mint.transactionHash],
    );
    if (!rows[0]) return false; // final only once a confirmed block shows the mint
    const finality = { transactionHash: mint.transactionHash, blockNumber: Number(rows[0].block_number) };
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'ISSUED', { finality });
      await db.query(`UPDATE settlement_attempt SET status = 'SETTLED', finality = $2, updated_at = now() WHERE id = $1`, [attempt.id, finality]);
      await enqueueMessage(db, { ...resultOf(c, { status: 'ISSUED', conversionReference: c.reference, ledger: finality }), recipientOrganizationId: c.organization_id });
      await markSettlementFinalized(db, c.organization_id, c.request_message_id!);
    });
    return false;
  }

  /**
   * Past the conversion settlement time limit: escalates once, with an alert and a notice to the bank. Never proof of
   * failure: the steps go on, and compensation still needs its void confirmed on the ledger.
   */
  async function escalate(c: ConversionRow) {
    if (c.overdue_at || !c.reference) return;
    const attempt = await attemptOf(pool, c.reference);
    if (!attempt || now() < attempt.deadline) return;
    let escalated = false;
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query('UPDATE conversion SET overdue_at = $2, updated_at = now() WHERE id = $1 AND overdue_at IS NULL', [c.id, now()]);
      if (!rowCount) return;
      escalated = true;
      await enqueueMessage(db, statusOf(c, 'OVERDUE'));
    });
    if (escalated) log.error({ alert: 'conversion-overdue', conversionId: c.id, status: c.status }, 'RD Issuance passed the conversion settlement time limit; escalated');
  }

  /** Runs one conversion as far as it goes now; one run per conversion at a time, across every replica. */
  async function run(id: string, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    const client = await pool.connect();
    try {
      const { rows: lock } = await client.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AND pg_try_advisory_lock_shared(hashtext($2)) AS ok',
        [`conversion:${id}`, conversionsLock],
      );
      if (!lock[0]!.ok) {
        // A reconciliation run is reading: wait for the next poll. Releases whichever lock was taken.
        await client.query('SELECT pg_advisory_unlock_all()');
        return;
      }
      try {
        for (;;) {
          const { rows } = await pool.query<ConversionRow>(`SELECT ${columns} FROM conversion WHERE id = $1`, [id]);
          const c = rows[0]!;
          if (finalStatuses.includes(c.status)) return;
          try {
            await escalate(c);
            if (!(await step(c, paladin, mockRtgs))) return;
          } catch (err) {
            const failure = `${c.status}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
            await pool.query('UPDATE conversion SET failure = $2, updated_at = now() WHERE id = $1', [id, failure]);
            log.warn({ errorCategory: 'issuance-step-failed' }, 'RD Issuance step failed; it is retried');
            return;
          }
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1)), pg_advisory_unlock_shared(hashtext($2))', [`conversion:${id}`, conversionsLock]);
      }
    } finally {
      client.release();
    }
  }

  let running: Promise<void> | undefined;
  const runAll = async (paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) => {
    try {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM conversion WHERE status NOT IN (${finalList}) ORDER BY created_at`);
      for (const { id } of rows) await run(id, paladin, mockRtgs);
    } catch (err) {
      log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'RD Issuance run failed');
    } finally {
      running = undefined;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  return {
    start() {
      listener?.start();
      timer = setInterval(() => {
        if (!running && paladin && mockRtgs) running = runAll(paladin, mockRtgs);
      }, pollMs);
    },
    /** Stops polling and waits for the run in progress. */
    async stop() {
      clearInterval(timer);
      await Promise.all([listener?.stop(), running]);
    },
  };
}

async function transaction(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<void>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await work(db);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

const conversionSchema = {
  type: 'object',
  required: [
    'id',
    'organizationId',
    'requestId',
    'conversionType',
    'wallet',
    'amount',
    'conversionReference',
    'commitment',
    'status',
    'history',
    'ledger',
    'failure',
    'overdueAt',
    'attempt',
    'actions',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    organizationId: { type: 'string', description: 'The requesting bank' },
    requestId: { type: 'string' },
    conversionType: { type: 'string', enum: ['ISSUANCE'] },
    wallet: { type: 'string' },
    amount: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
    conversionReference: { type: ['string', 'null'] },
    commitment: { type: ['string', 'null'], description: 'BI only: the ConversionReference commitment the hook holds' },
    status: { type: 'string', enum: statuses },
    history: {
      type: 'array',
      items: { type: 'object', required: ['status', 'at'], properties: { status: { type: 'string', enum: statuses }, at: { type: 'string' } } },
    },
    ledger: {
      type: ['object', 'null'],
      description: 'The mint in a confirmed block: finality evidence',
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
    failure: { type: ['string', 'null'], description: 'Why the last step stopped, or why BI refused the request' },
    overdueAt: { type: ['string', 'null'], format: 'date-time', description: 'When it passed the conversion settlement time limit and escalated' },
    attempt: {
      type: ['object', 'null'],
      description: 'BI only: the Settlement Attempt the issuance runs as; its status is decided from canonical state',
      required: ['attemptNumber', 'status', 'deadline', 'signingIdentities', 'idempotencyKeys', 'transactions'],
      properties: {
        attemptNumber: { type: 'integer' },
        status: { type: 'string', enum: attemptStatuses },
        deadline: { type: 'string', format: 'date-time' },
        signingIdentities: { type: 'array', items: { type: 'string' } },
        idempotencyKeys: { type: 'object', additionalProperties: { type: 'string' } },
        transactions: {
          type: 'object',
          description: 'Ledger transactions by step: receipts locate them, they are never finality',
          additionalProperties: { type: 'object', properties: { transactionId: { type: 'string' }, transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } },
        },
      },
    },
    actions: {
      type: 'array',
      description: 'What this Organization may start on the conversion now, under maker-checker',
      items: { type: 'string', enum: ['request-void', 'request-reversal'] },
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

/** Attempt columns as the list query returns them, through to_jsonb. */
type AttemptJson = Omit<AttemptRow, 'deadline'> & { deadline: string };

/**
 * Whether BI may start void-before-compensate (spec §5.2): only while the mint is not final, and only once the issuance
 * is overdue or its mint reverted. The void itself decides the race with a pending mint.
 */
export const compensable = (c: Pick<ConversionRow, 'status' | 'overdue_at'>, attempt: Pick<AttemptRow, 'status'> | null | undefined) =>
  c.status === 'MINT_PENDING' && (c.overdue_at !== null || attempt?.status === 'FAILED');

/** BI owns Mock RTGS compensation (spec §9.8); a bank waits on BI's outcome and starts nothing on a conversion. */
const actionsOf = (c: ConversionRow & { attempt: AttemptJson | null }, role: OrganizationConfig['role']) =>
  role !== 'bi' ? [] : compensable(c, c.attempt) ? ['request-void'] : c.status === 'VOIDED' ? ['request-reversal'] : [];

/**
 * A compensation step under maker-checker (spec §5.2, AC-03.3): checks that the conversion allows it now and, in the
 * approval's transaction, hands it to the saga. A void only for a compensable issuance; a reversal only once the void is
 * confirmed on the ledger.
 */
export async function startCompensation(db: pg.Pool | pg.PoolClient, conversionId: string, step: 'void' | 'reversal', approve: boolean) {
  const { rows } = await db.query<ConversionRow & { attempt_status: AttemptStatus | null }>(
    `SELECT c.status, c.overdue_at, a.status AS attempt_status
       FROM conversion c
       LEFT JOIN settlement_attempt a ON a.operation_type = '${operationType}' AND a.business_reference = c.reference AND a.attempt_number = 1
      WHERE c.id = $1 AND c.salt IS NOT NULL
      ${approve ? 'FOR UPDATE OF c' : ''}`,
    [conversionId],
  );
  const c = rows[0];
  if (!c) throw new Problem(404, 'conversion-not-found', 'Conversion not found');
  if (step === 'void' && !compensable(c, { status: c.attempt_status ?? 'PENDING' })) {
    throw new Problem(409, 'conversion-not-compensable', 'Only an issuance whose mint is not final, and that is overdue or whose mint reverted, can be voided');
  }
  if (step === 'reversal' && c.status !== 'VOIDED') {
    throw new Problem(409, 'conversion-not-voided', 'Only an issuance whose void is confirmed on the ledger can be reversed');
  }
  if (approve) await advance(db, conversionId, step === 'void' ? 'VOID_PENDING' : 'REVERSAL_PENDING');
}

const toConversion = (c: ConversionRow & { attempt: AttemptJson | null }, role: OrganizationConfig['role']) => ({
  id: c.id,
  organizationId: c.organization_id,
  requestId: c.request_id,
  conversionType: c.conversion_type,
  wallet: c.wallet,
  amount: c.amount,
  conversionReference: c.reference,
  commitment: c.commitment,
  status: c.status,
  history: c.history,
  ledger: c.finality,
  failure: c.failure,
  overdueAt: c.overdue_at?.toISOString() ?? null,
  attempt: c.attempt && {
    attemptNumber: c.attempt.attempt_number,
    status: c.attempt.status,
    deadline: new Date(c.attempt.deadline).toISOString(),
    signingIdentities: c.attempt.signing_identities,
    idempotencyKeys: c.attempt.idempotency_keys,
    transactions: c.attempt.transactions,
  },
  actions: actionsOf(c, role),
  createdAt: c.created_at.toISOString(),
  updatedAt: c.updated_at.toISOString(),
});

/** RD conversions as this Organization holds them, and a bank's RD balance read from its own node. */
export async function conversionRoutes(app: FastifyInstance, { pool, paladin, organization }: { pool: pg.Pool; paladin?: PaladinAdapter; organization: OrganizationConfig }) {
  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/conversions',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'] },
      schema: { summary: 'RD conversions, oldest first', querystring: pageQuerySchema, response: { 200: pageSchema(conversionSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<ConversionRow & { attempt: AttemptJson | null }>(
          `SELECT c.*, c.amount::text AS amount, c.created_at::text AS created_at_key, to_jsonb(a) AS attempt
             FROM conversion c
             LEFT JOIN settlement_attempt a ON a.operation_type = '${operationType}' AND a.business_reference = c.reference AND a.attempt_number = 1
            WHERE $1::timestamptz IS NULL OR (c.created_at, c.id) > ($1::timestamptz, $2::uuid)
            ORDER BY c.created_at, c.id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, (r) => toConversion(r, organization.role), (r) => [r.created_at_key, r.id]);
    },
  );

  if (organization.role !== 'bank') return;
  const wallet = organization.wallets.find((w) => w.function === 'rd.settlement')!;
  app.get(
    '/v1/rd/balance',
    {
      config: { access: ['bank.operator', 'bank.approver', 'bank.viewer'] },
      schema: {
        summary: "The RD Settlement Wallet's RD balance, read from canonical Noto state on this Organization's node",
        response: {
          200: { type: 'object', required: ['wallet', 'balance'], properties: { wallet: { type: 'string' }, balance: { type: 'string', description: 'Raw ledger units (scale 4)' } } },
          ...errors,
          503: problemResponse,
        },
      },
    },
    async () => {
      const { rows } = await pool.query<{ noto_address: string }>(`SELECT noto_address FROM registry_instance WHERE series_code = 'RD' AND status = 'ACTIVE'`);
      if (!paladin || !rows[0]) throw new Problem(503, 'rd-unavailable', 'RD is not on the ledger yet, or this Organization has no Paladin node');
      return { wallet: wallet.id, balance: await paladin.notoBalance(rows[0].noto_address, wallet.signingIdentity) };
    },
  );
}
