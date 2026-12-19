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
//
// The Recovery Engine (#88, src/recovery.ts) runs it: this file is the RD Issuance handler. The engine opens the attempt,
// sends each ledger write under its fixed key (UNKNOWN until the node answers), ends it from canonical state and escalates
// it. It never compensates on its own: void and reversal stay maker-checker Instructions (spec §9.8).
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Envelope } from './business-message.ts';
import { conversionReferenceCommitment, conversionTypes } from './commitments.ts';
import { settlementWallet, type OrganizationConfig } from './config.ts';
import { rdInstance, rdSigningIdentities } from './deployments.ts';
import { isCompromised } from './integrity.ts';
import { ledgerListener, notoTransfersListener } from './ledger-events.ts';
import { currentLedgerKey, ledgerWrite, unlessPending } from './ledger-writes.ts';
import { enqueueMessage, markSettlementFinalized, type Messaging } from './messaging.ts';
import { book } from './giro.ts';
import { MockRtgsRefusal, type Confirmation, type MockRtgsAdapter } from './mock-rtgs.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import type { HookGroup, LedgerReceipt, NotoTransfer, PaladinAdapter } from './paladin.ts';
import { reserveMint } from './mint-room.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import { conversionsLock, currentPause } from './reconciliation.ts';
import { attemptStatuses, type Attempt, type AttemptStatus, type RecoveryEngine } from './recovery.ts';
import { redemptionActions, redemptionStatuses, type RedemptionStatus } from './redemptions.ts';
import { transaction } from './db.ts';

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

/** The Settlement Attempt an RD Issuance runs as (spec §2.9), as the conversion list reads it: one per Conversion Reference. */
interface AttemptRow {
  attempt_number: number;
  parties: string[];
  policy: Attempt['policy'];
  escalated_at: string | null;
  signing_identities: string[];
  idempotency_keys: Record<string, string>;
  transactions: Partial<Record<'register' | 'mint' | 'void', LedgerReceipt>>;
  deadline: Date;
  status: AttemptStatus;
}

const operationType = 'rd.issuance';
const debitRefusals: Record<string, string> = {
  'insufficient-funds': 'insufficient funds in the Giro Account',
  'account-not-found': 'the bank has no Giro Account there',
  'outside-service-hours': 'outside its service hours',
};

export interface ConversionRow {
  id: string;
  organization_id: string;
  request_id: string;
  conversion_type: 'ISSUANCE' | 'REDEMPTION';
  wallet: string;
  amount: string;
  status: Status | RedemptionStatus;
  history: { status: Status | RedemptionStatus; at: string }[];
  reference: string | null;
  salt: string | null;
  commitment: string | null;
  request_message_id: string | null;
  rtgs_confirmation: Confirmation | null;
  reversal_confirmation: Confirmation | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  /** RD Redemption: the bank's burn-lock. */
  burn_lock: { lockId: string; spendCall: string; cancelCall: string } | null;
  credit_confirmation: Confirmation | null;
  cancel_requested_at: Date | null;
  failure: string | null;
  overdue_at: Date | null;
  created_at: Date;
  created_at_key: string;
  updated_at: Date;
}

export const columns = '*, amount::text AS amount, created_at::text AS created_at_key';

/**
 * The Wallet on the bank's node, as the ledger names an owner there. In this sandbox a Wallet's id is also the name of its
 * Signing Identity (infra/local/organizations), and a node is named after its Organization.
 */
export const walletOnLedger = (c: Pick<ConversionRow, 'wallet' | 'organization_id'>) => `${c.wallet}@${c.organization_id}`;

/** Moves a conversion to its next status, only `from` one if given, recording it in its history; a step that succeeds clears the last failure. */
export async function advance(db: pg.Pool | pg.PoolClient, id: string, status: Status | RedemptionStatus, set: Record<string, unknown> = {}, from?: Status) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  await db.query(
    `UPDATE conversion
        SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE id = $1${from ? ` AND status = '${from}'` : ''}`,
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

/** A conversion.result: BI's outcome of the bank's request. */
export const resultOf = (c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount'> & { conversion_type?: ConversionRow['conversion_type'] }, outcome: Record<string, unknown>) => ({
  messageType: 'conversion.result',
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: c.conversion_type ?? 'ISSUANCE', wallet: c.wallet, amount: c.amount, ...outcome },
});

/**
 * conversion.request on BI (spec §5.2 step 2): creates the Conversion Reference. The same requestId keeps its reference;
 * the requestId reused with another Wallet or amount is refused and changes nothing.
 */
export async function receiveConversionRequest(db: pg.PoolClient, e: Envelope, m: Pick<Messaging, 'chainId'>) {
  if (e.recipientOrganizationId !== 'bi' || e.senderOrganizationId === 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-request-misrouted', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const request = e.payload as { requestId: string; conversionType: ConversionRow['conversion_type']; wallet: string; amount: string };
  const reference = `CR-${randomUUID()}`;
  const salt = `0x${randomBytes(32).toString('hex')}`;
  const commitment = conversionReferenceCommitment(m.chainId, { reference, conversionType: request.conversionType, wallet: request.wallet, amount: request.amount, salt });
  const status = request.conversionType === 'ISSUANCE' ? 'ISSUANCE_REQUESTED' : 'REDEMPTION_REQUESTED';
  const { rows } = await db.query<ConversionRow>(
    `INSERT INTO conversion (organization_id, request_id, conversion_type, wallet, amount, reference, salt, commitment, request_message_id, status, history)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, jsonb_build_array(jsonb_build_object('status', $10::text, 'at', now())))
     ON CONFLICT (organization_id, conversion_type, request_id) DO NOTHING RETURNING id`,
    [e.senderOrganizationId, request.requestId, request.conversionType, request.wallet, request.amount, reference, salt, commitment, e.messageId, status],
  );
  if (rows[0]) return;
  const { rows: known } = await db.query<ConversionRow>(
    `SELECT ${columns} FROM conversion WHERE organization_id = $1 AND conversion_type = $2 AND request_id = $3`,
    [e.senderOrganizationId, request.conversionType, request.requestId],
  );
  if (known[0]!.wallet === request.wallet && known[0]!.amount === request.amount) {
    // The same request: no new effect. An issuance's duplicate is answered with its Conversion Reference (#79); a
    // redemption's reference goes out only with BI's acceptance, which tells the bank to lock.
    if (request.conversionType === 'ISSUANCE') await enqueueMessage(db, statusOf(known[0]!, 'ACCEPTED'));
    return;
  }
  await enqueueMessage(db, {
    ...resultOf(
      { request_id: request.requestId, wallet: request.wallet, amount: request.amount, conversion_type: request.conversionType },
      { status: 'REJECTED', reason: 'requestId already used with another Wallet or amount' },
    ),
    recipientOrganizationId: e.senderOrganizationId,
  });
}

/** A conversion.status about the conversion: what the bank sees of it before its outcome. */
export const statusOf = (
  c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount' | 'reference' | 'organization_id' | 'conversion_type'>,
  status: 'OVERDUE' | 'VOIDED' | 'ACCEPTED' | 'BURNED',
) => ({
  messageType: 'conversion.status',
  recipientOrganizationId: c.organization_id,
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: c.conversion_type, wallet: c.wallet, amount: c.amount, conversionReference: c.reference, status },
});

/**
 * conversion.status on a bank. ACCEPTED carries only the Conversion Reference; OVERDUE only marks the escalation; VOIDED
 * moves a conversion without an outcome. Any may arrive after the outcome, which it never overrides.
 */
export async function receiveConversionStatus(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-status-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const n = e.payload as { requestId: string; wallet: string; amount: string; conversionReference: string; status: 'ACCEPTED' | 'OVERDUE' | 'VOIDED' };
  const change =
    n.status === 'ACCEPTED'
      ? 'overdue_at = overdue_at' // the reference alone (#79): a duplicate request's answer
      : n.status === 'OVERDUE'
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


/** A Mock RTGS confirmation id (a UUID) as the hook's `bytes32 rtgsConfirmation`: its 16 bytes, left-padded. */
export const confirmationBytes32 = (confirmationId: string) => `0x${confirmationId.replaceAll('-', '').padStart(64, '0')}`;

/** The default conversion settlement time limit (spec §6.2): 15 minutes, an escalation limit. */
export const defaultConversionTimeLimitMs = 15 * 60_000;

export interface IssuancesOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  paladin?: PaladinAdapter;
  mockRtgs?: MockRtgsAdapter;
  pollMs: number;
  /** The conversion settlement time limit: past it a conversion escalates. */
  timeLimitMs?: number;
  now?: () => Date;
  log: FastifyBaseLogger;
}

/**
 * BI's RD Issuance saga as the Recovery Engine's `rd.issuance` handler, and the listener for RD's Noto events it waits on.
 * `start` registers the handler with the engine, whose poll runs it.
 */
export function issuances({ pool, engine, paladin, mockRtgs, pollMs, timeLimitMs = defaultConversionTimeLimitMs, now = () => new Date(), log }: IssuancesOptions) {
  const ids = rdSigningIdentities;

  const listener = paladin
    ? ledgerListener<NotoTransfer>({
        pool,
        pollMs,
        log,
        source: async () => {
          const rd = await rdInstance(pool, { orCompromised: true });
          return rd ? { listener: notoTransfersListener(rd.noto), startBlock: rd.notoBlock, read: (from) => paladin.notoTransfers(rd.noto, from) } : null;
        },
      })
    : undefined;

  /**
   * Opens the conversion's Settlement Attempt once, fixing its idempotency keys. Its deadline is the conversion settlement
   * time limit: an escalation limit, so no `dTradeMs` and execution is never cut off.
   */
  const openAttempt = (c: ConversionRow) =>
    engine.open({
      operationType,
      businessReference: c.reference!,
      parties: [c.organization_id, 'bi'],
      signingIdentities: [ids.conversionRegistrar, ids.minter],
      idempotencyKeys: {
        rtgsDebit: c.reference!,
        register: `conversion/${c.id}/register`,
        mint: `conversion/${c.id}/mint`,
        void: `conversion/${c.id}/void`,
        rtgsReversal: c.reference!,
      },
      deadline: new Date(c.created_at.getTime() + timeLimitMs),
    });

  /** Records what the attempt waits on; the conversion keeps its status and the next poll looks again. */
  async function wait(c: ConversionRow, why: string, db: pg.Pool | pg.PoolClient = pool) {
    await db.query('UPDATE conversion SET failure = $2, updated_at = now() WHERE id = $1', [c.id, `${c.status}: ${why}`.slice(0, 500)]);
    return false;
  }

  /** Pre-validation (spec §5.2 step 3): refuses what the hook would refuse, or moves the conversion on to its debit. */
  async function precheck(c: ConversionRow, paladin: PaladinAdapter): Promise<string | null> {
    if (c.wallet !== settlementWallet(c.organization_id)) return 'The wallet is not the RD Settlement Wallet of the requesting bank';
    const rd = await rdInstance(pool);
    if (!rd) return 'RD has no active Asset Instance';
    return reserveMint(pool, paladin, rd, { organizationId: c.organization_id, wallet: c.wallet, amount: c.amount, perIssuance: true }, (db) => advance(db, c.id, 'FUNDING_PENDING'));
  }

  /** Refuses the conversion before anything was debited, and tells the bank why. */
  async function reject(c: ConversionRow, reason: string, attempt?: Attempt) {
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'REJECTED');
      await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason]);
      if (attempt) await engine.mark(attempt, 'FAILED', null, db);
      await enqueueMessage(db, { ...resultOf(c, { status: 'REJECTED', conversionReference: c.reference, reason }), recipientOrganizationId: c.organization_id });
    });
    return false;
  }

  /**
   * The Conversion Reference in the hook, or `UNREGISTERED`: absent, with every registration refused or never sent. Only
   * asked once the issuance left FUNDED, so none is sent any more and no mint can ever land.
   */
  async function referenceOf(c: ConversionRow, attempt: Attempt, rd: { group: HookGroup; hook: string }, paladin: PaladinAdapter) {
    // The registration before the reference: one that lands between the two reads shows as REGISTERED.
    const sent = await paladin.transaction(await currentLedgerKey(pool, attempt.idempotencyKeys.register!));
    const reference = await paladin.conversionReferenceStatus(rd.group, rd.hook, c.commitment!);
    return reference === 'NONE' && (!sent || sent.status === 'failed') ? 'UNREGISTERED' : reference;
  }

  /** No mint can land any more: the reversal of the debit may be asked for. */
  async function voided(c: ConversionRow, attempt: Attempt) {
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'VOIDED');
      await engine.mark(attempt, 'CANCELLED', null, db);
      await enqueueMessage(db, statusOf(c, 'VOIDED'));
    });
    return false;
  }

  /** Performs the step of the conversion's status; returns false when it must wait. */
  async function step(c: ConversionRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    if (c.status === 'ISSUANCE_REQUESTED') {
      const problem = await precheck(c, paladin);
      return problem ? reject(c, problem) : true;
    }

    const attempt = await openAttempt(c);
    const keys = attempt.idempotencyKeys;

    if (c.status === 'FUNDING_PENDING') {
      let confirmation;
      try {
        confirmation = await book(pool, mockRtgs, { reference: keys.rtgsDebit!, type: 'debit', account: `giro.${c.organization_id}`, amount: c.amount });
      } catch (err) {
        // A refusal booked nothing: funding first, so there is nothing to mint or compensate. A lost reply is asked again.
        if (err instanceof MockRtgsRefusal) return reject(c, `Mock RTGS refused the debit: ${debitRefusals[err.problemType.split(':').at(-1)!] ?? err.problemType}`, attempt);
        throw err;
      }
      await advance(pool, c.id, 'FUNDED', { rtgs_confirmation: confirmation });
      return true;
    }

    // A COMPROMISED instance takes no new registration or mint, and nothing on the ledger refuses them for us: the backend
    // holds them here (spec §5.11, §8.7). The void and the reversal stay open, once the issuance is overdue.
    const rd = await rdInstance(pool, { orCompromised: true });
    if (!rd) throw new Error('RD has no active Asset Instance');
    // Asked only when nothing was sent under the step's key: a registration or mint already sent is still read to its end.
    const compromised = async () => ((await isCompromised(pool, rd.noto)) ? 'the COMPROMISED RD Asset Instance; void and reversal stay open' : undefined);

    if (c.status === 'FUNDED') {
      const wallet = await paladin.resolveSigningIdentity(walletOnLedger(c));
      const register = unlessPending(paladin, (key) =>
        paladin.sendToHook(key, rd.group, rd.hook, ids.conversionRegistrar, 'registerConversionReference', [
          c.commitment,
          conversionTypes.ISSUANCE,
          wallet,
          c.amount,
          confirmationBytes32(c.rtgs_confirmation!.confirmationId),
        ]),
      );
      await ledgerWrite(pool, keys.register!, async (key) => {
        const hold = (await paladin.transaction(key)) ? undefined : await compromised();
        if (hold) throw new Error(`the registration is held by ${hold}`);
        return register(key);
      });
      // A void approved while the registration was on its way stands: the next step finds the reference and voids it.
      await advance(pool, c.id, 'MINT_PENDING', {}, 'FUNDED');
      return true;
    }

    if (c.status === 'VOID_PENDING') {
      const before = await referenceOf(c, attempt, rd, paladin);
      // The hook voids only what is registered, and a void it refuses would burn the void's key.
      if (before === 'NONE') return wait(c, 'the registration is submitted, not confirmed; the void waits for its outcome');
      if (before === 'UNREGISTERED') return voided(c, attempt);
      // Status before sending: a void already in the node's queue is waited for, never sent again. The hook's state
      // below decides, not this reply.
      await engine.submit(attempt, 'void', (key) => paladin.sendToHook(key, rd.group, rd.hook, ids.conversionRegistrar, 'voidConversionReference', [c.commitment]));
      // Canonical state decides the race with the mint (T14-A): exactly one of them lands.
      const reference = await paladin.conversionReferenceStatus(rd.group, rd.hook, c.commitment!);
      if (reference === 'VOIDED') return voided(c, attempt);
      if (reference === 'USED') {
        log.warn({ conversionId: c.id }, 'The mint landed before the void; the issuance settles and nothing is compensated');
        await advance(pool, c.id, 'MINT_PENDING');
        return true;
      }
      return wait(c, `the void is not confirmed on the ledger; the reference is ${reference}`);
    }

    if (c.status === 'VOIDED') return false; // the reversal waits for its own approval

    if (c.status === 'REVERSAL_PENDING') {
      // Money moves back only against canonical proof that no mint can land (spec §5.2): the void in the hook's state, or no
      // reference there and none on its way.
      const reference = await referenceOf(c, attempt, rd, paladin);
      if (reference !== 'VOIDED' && reference !== 'UNREGISTERED') {
        log.error({ alert: 'reversal-without-void', conversionId: c.id }, 'A reversal was approved but the Conversion Reference is not void');
        throw new Error(`the Conversion Reference is ${reference} in the hook, not VOIDED; nothing is reversed`);
      }
      const confirmation = await book(pool, mockRtgs, { reference: keys.rtgsReversal!, type: 'reversal', account: `giro.${c.organization_id}`, amount: c.amount });
      const reason =
        reference === 'VOIDED'
          ? 'The mint could not land: BI voided the Conversion Reference on the ledger and reversed the Giro Account debit'
          : 'The Conversion Reference was never registered on the ledger: BI reversed the Giro Account debit';
      await transaction(pool, async (db) => {
        await advance(db, c.id, 'COMPENSATED', { reversal_confirmation: confirmation });
        await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, reason]);
        await enqueueMessage(db, { ...resultOf(c, { status: 'COMPENSATED', conversionReference: c.reference, reason }), recipientOrganizationId: c.organization_id });
      });
      return false;
    }

    // MINT_PENDING. A timeout is never a failure (spec §9.1): the node is asked about the mint's key before anything is
    // sent, so a pending or reverted mint is never submitted again, and never under another key.
    // The conversion pause blocks new issuance only: a debited issuance's mint waits for the lift, never fails (spec §5.4).
    const mint = await engine.submit(attempt, 'mint', (key) => paladin.mintNoto(key, rd.noto, ids.minter, walletOnLedger(c), c.amount, c.commitment!), {
      newOperation: true,
      holdWhile: async () => (await compromised()) ?? ((await currentPause(pool))?.paused ? 'the conversion pause' : undefined),
    });
    if (mint.status === 'pending') {
      if (mint.held) return wait(c, `the mint is ${mint.reason}`);
      return wait(c, mint.reason ? `the mint's outcome is unknown: ${mint.reason}` : 'the mint is submitted but not confirmed; waiting for canonical state');
    }
    if (mint.status === 'failed') {
      // The status and its reason in one write: a reader never sees a reverted mint with an earlier poll's reason.
      await transaction(pool, async (db) => {
        await engine.mark(attempt, 'FAILED', null, db);
        await wait(c, `the mint reverted: ${mint.failure}`, db);
      });
      return false;
    }
    const { rows } = await pool.query<{ block_number: string }>(
      'SELECT block_number FROM ledger_event WHERE listener = $1 AND transaction_hash = $2',
      [notoTransfersListener(rd.noto), mint.receipt.transactionHash],
    );
    if (!rows[0]) return false; // final only once a confirmed block shows the mint
    const finality = { transactionHash: mint.receipt.transactionHash, blockNumber: Number(rows[0].block_number) };
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'ISSUED', { finality });
      await engine.mark(attempt, 'SETTLED', finality, db);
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
    const attempt = await engine.find(operationType, c.reference);
    if (!attempt || engine.phase(attempt) === 'execution') return;
    let escalated = false;
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query('UPDATE conversion SET overdue_at = $2, updated_at = now() WHERE id = $1 AND overdue_at IS NULL', [c.id, now()]);
      if (!rowCount) return;
      escalated = true;
      await engine.escalate(attempt, 'past the conversion settlement time limit', db);
      await enqueueMessage(db, statusOf(c, 'OVERDUE'));
    });
    if (escalated) log.error({ alert: 'conversion-overdue', conversionId: c.id, status: c.status }, 'RD Issuance passed the conversion settlement time limit; escalated');
  }

  /** Runs one conversion as far as it goes now; one run per conversion at a time, across every replica. */
  async function run(id: string, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    await withConversionLock(pool, id, async () => {
      for (;;) {
        const { rows } = await pool.query<ConversionRow>(`SELECT ${columns} FROM conversion WHERE id = $1`, [id]);
        const c = rows[0]!;
        if (finalStatuses.includes(c.status as Status)) return;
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
    });
  }

  return {
    start() {
      listener?.start();
      engine.register({
        operationType,
        async run() {
          if (!paladin || !mockRtgs) return;
          const { rows } = await pool.query<{ id: string }>(`SELECT id FROM conversion WHERE conversion_type = 'ISSUANCE' AND status NOT IN (${finalList}) ORDER BY created_at`);
          for (const { id } of rows) await run(id, paladin, mockRtgs);
        },
      });
    },
    async stop() {
      await listener?.stop();
    },
  };
}

/**
 * Runs `work` holding the conversion's advisory lock and a shared hold on every conversion, across every replica. Skips
 * it when another run holds the conversion or a reconciliation run is reading: the next poll tries again.
 */
export async function withConversionLock(pool: pg.Pool, id: string, work: () => Promise<void>) {
  const client = await pool.connect();
  try {
    const { rows: lock } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AND pg_try_advisory_lock_shared(hashtext($2)) AS ok', [
      `conversion:${id}`,
      conversionsLock,
    ]);
    if (!lock[0]!.ok) {
      await client.query('SELECT pg_advisory_unlock_all()'); // releases whichever lock was taken
      return;
    }
    try {
      await work();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1)), pg_advisory_unlock_shared(hashtext($2))', [`conversion:${id}`, conversionsLock]);
    }
  } finally {
    client.release();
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
    conversionType: { type: 'string', enum: ['ISSUANCE', 'REDEMPTION'] },
    wallet: { type: 'string' },
    amount: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
    conversionReference: { type: ['string', 'null'] },
    commitment: { type: ['string', 'null'], description: 'BI only: the ConversionReference commitment the hook holds' },
    status: { type: 'string', enum: [...statuses, ...redemptionStatuses] },
    history: {
      type: 'array',
      items: { type: 'object', required: ['status', 'at'], properties: { status: { type: 'string', enum: [...statuses, ...redemptionStatuses] }, at: { type: 'string' } } },
    },
    ledger: {
      type: ['object', 'null'],
      description: 'The mint, or the burn of a redemption, in a confirmed block: finality evidence',
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
    failure: { type: ['string', 'null'], description: 'Why the last step stopped, or why BI refused the request' },
    overdueAt: { type: ['string', 'null'], format: 'date-time', description: 'When it passed the conversion settlement time limit and escalated' },
    attempt: {
      type: ['object', 'null'],
      description: 'The Settlement Attempt the conversion runs as in this Organization (a bank: its redemption burn-lock); its status is decided from canonical state',
      required: ['attemptNumber', 'status', 'deadline', 'parties', 'policy', 'escalatedAt', 'signingIdentities', 'idempotencyKeys', 'transactions'],
      properties: {
        attemptNumber: { type: 'integer' },
        parties: { type: 'array', items: { type: 'string' }, description: 'The Organizations settling the conversion' },
        policy: {
          type: 'object',
          description: 'Policy values locked when the attempt opened; no D_trade for a conversion, whose deadline is an escalation limit',
          properties: { dTradeMs: { type: ['integer', 'null'] }, recoveryGracePeriodMs: { type: 'integer' } },
        },
        escalatedAt: { type: ['string', 'null'], format: 'date-time' },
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
      items: { type: 'string', enum: ['request-void', 'request-reversal', 'cancel'] },
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

/** Attempt columns as the list query returns them, through to_jsonb. */
type AttemptJson = Omit<AttemptRow, 'deadline'> & { deadline: string };

/**
 * Whether BI may start void-before-compensate (spec §5.2): only while the mint is not final, and only once the issuance
 * is overdue or its mint reverted. The void itself decides the race with a pending registration or mint.
 */
export const compensable = (c: Pick<ConversionRow, 'status' | 'overdue_at'>, attempt: Pick<AttemptRow, 'status'> | null | undefined) =>
  (c.status === 'FUNDED' || c.status === 'MINT_PENDING') && (c.overdue_at !== null || attempt?.status === 'FAILED');

/** BI owns Mock RTGS compensation (spec §9.8); a bank waits on BI's outcome and starts nothing on a conversion. */
const actionsOf = (c: ConversionRow & { attempt: AttemptJson | null }, role: OrganizationConfig['role']) =>
  c.conversion_type === 'REDEMPTION'
    ? redemptionActions(c, role)
    : role !== 'bi'
      ? []
      : compensable(c, c.attempt)
        ? ['request-void']
        : c.status === 'VOIDED'
          ? ['request-reversal']
          : [];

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
    parties: c.attempt.parties,
    policy: c.attempt.policy,
    escalatedAt: c.attempt.escalated_at && new Date(c.attempt.escalated_at).toISOString(),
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
      return keysetPage<ConversionRow & { attempt: AttemptJson | null; created_at_key: string }>(
        pool,
        request.query,
        `SELECT c.*, c.amount::text AS amount, c.created_at::text AS created_at_key, to_jsonb(a) AS attempt
           FROM conversion c
           LEFT JOIN settlement_attempt a
             ON a.operation_type = CASE c.conversion_type WHEN 'ISSUANCE' THEN '${operationType}' ELSE 'rd.redemption' END
            AND a.business_reference = c.reference AND a.attempt_number = 1
          WHERE $1::timestamptz IS NULL OR (c.created_at, c.id) > ($1::timestamptz, $2::uuid)
          ORDER BY c.created_at, c.id LIMIT $3`,
        (r) => toConversion(r, organization.role),
        (r) => [r.created_at_key, r.id],
      );
    },
  );

  // A bank's RD Settlement Wallet; BI's Treasury Wallet, which receives Primary Award proceeds (spec §2.3).
  const bank = organization.role === 'bank';
  const wallet = organization.wallets.find((w) => w.function === (bank ? 'rd.settlement' : 'rd.treasury'))!;
  app.get(
    '/v1/rd/balance',
    {
      config: { access: bank ? ['bank.operator', 'bank.approver', 'bank.viewer'] : ['bi.operator', 'bi.approver', 'bi.supervisor'] },
      schema: {
        summary: "The RD balance of a bank's RD Settlement Wallet or BI's Treasury Wallet, read from canonical Noto state on this Organization's node",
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
