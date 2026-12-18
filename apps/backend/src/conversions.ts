// RD Issuance (spec §5.2, ADR-0007): funding first, mint second. The bank asks with a signed conversion.request after its
// maker-checker approval; BI's backend runs the saga ISSUANCE_REQUESTED → FUNDING_PENDING → FUNDED → MINT_PENDING → ISSUED,
// one recorded step at a time, so a restart resumes it; every ledger write carries a Paladin idempotency key and every
// Mock RTGS movement the Conversion Reference. ISSUED needs the mint's Noto event in a confirmed block, never a receipt
// alone; only then does BI answer with conversion.result. Failure handling and compensation are #80.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Envelope } from './business-message.ts';
import { conversionReferenceCommitment, conversionTypes } from './commitments.ts';
import type { OrganizationConfig } from './config.ts';
import { rdSigningIdentities } from './deployments.ts';
import { ledgerListener } from './ledger-events.ts';
import { enqueueMessage, markSettlementFinalized } from './messaging.ts';
import type { Confirmation, MockRtgsAdapter } from './mock-rtgs.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import type { HookGroup, NotoTransfer, PaladinAdapter } from './paladin.ts';
import { currentRdPolicy, issuanceRefusal } from './rd-policy.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import { conversionsLock, currentPause } from './reconciliation.ts';

const statuses = ['ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED', 'REJECTED'] as const;
type Status = (typeof statuses)[number];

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
  mint_receipt: { transactionId: string; transactionHash: string; blockNumber: number } | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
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

/** conversion.result on a bank: BI's outcome for the bank's own request, matched on its requestId, Wallet and amount. */
export async function receiveConversionResult(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'conversion-result-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const result = e.payload as { requestId: string; wallet: string; amount: string; status: 'ISSUED' | 'REJECTED'; conversionReference?: string; reason?: string; ledger?: object };
  await db.query(
    `UPDATE conversion
        SET status = $4, history = history || jsonb_build_array(jsonb_build_object('status', $4::text, 'at', now())),
            reference = $5, finality = $6, failure = $7, updated_at = now()
      WHERE conversion_type = 'ISSUANCE' AND request_id = $1 AND wallet = $2 AND amount = $3 AND status NOT IN ('ISSUED', 'REJECTED')`,
    [result.requestId, result.wallet, result.amount, result.status, result.conversionReference ?? null, result.ledger ?? null, result.reason ?? null],
  );
}

/** BI's active RD Asset Instance, as its deployment saga recorded it. */
export async function rdInstance(db: pg.Pool | pg.PoolClient) {
  const { rows } = await db.query<{ instance_id: string; group_id: string; group_address: string; hook_address: string; noto_address: string; noto_block: string }>(
    `SELECT a.instance_id, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address, n.receipt->>'blockNumber' AS noto_block
       FROM asset_instance a
       JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
       JOIN deployment_step n ON n.asset_instance_id = a.id AND n.step = 'deploy-noto'
      WHERE a.series_code = 'RD' AND a.status = 'ACTIVE'`,
  );
  const r = rows[0];
  return r && { instanceId: r.instance_id, group: { id: r.group_id, address: r.group_address } satisfies HookGroup, hook: r.hook_address, noto: r.noto_address, notoBlock: Number(r.noto_block) };
}

const transfersOf = (noto: string) => `noto-transfer:${noto.toLowerCase()}`;

/** A Mock RTGS confirmation id (a UUID) as the hook's `bytes32 rtgsConfirmation`: its 16 bytes, left-padded. */
const confirmationBytes32 = (confirmationId: string) => `0x${confirmationId.replaceAll('-', '').padStart(64, '0')}`;

export interface IssuancesOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  mockRtgs?: MockRtgsAdapter;
  pollMs: number;
  log: FastifyBaseLogger;
}

/** BI's RD Issuance saga and the listener for RD's Noto events it waits on. */
export function issuances({ pool, paladin, mockRtgs, pollMs, log }: IssuancesOptions) {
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

  /** Pre-validation (spec §5.2 step 3): refuses what policy refuses; the hook still validates the mint itself. */
  async function precheck(c: ConversionRow): Promise<string | null> {
    if (c.wallet !== settlementWallet(c.organization_id)) return 'The wallet is not the RD Settlement Wallet of the requesting bank';
    if (!(await rdInstance(pool))) return 'RD has no active Asset Instance';
    if ((await currentPause(pool))?.paused) return 'RD conversions are paused';
    return issuanceRefusal(await currentRdPolicy(pool), c);
  }

  /** Performs the step of the conversion's status; returns false when it must wait. */
  async function step(c: ConversionRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter): Promise<boolean> {
    if (c.status === 'ISSUANCE_REQUESTED') {
      const problem = await precheck(c);
      if (!problem) {
        await advance(pool, c.id, 'FUNDING_PENDING');
        return true;
      }
      await transaction(pool, async (db) => {
        await advance(db, c.id, 'REJECTED');
        await db.query('UPDATE conversion SET failure = $2 WHERE id = $1', [c.id, problem]);
        await enqueueMessage(db, { ...resultOf(c, { status: 'REJECTED', conversionReference: c.reference, reason: problem }), recipientOrganizationId: c.organization_id });
      });
      return false;
    }

    if (c.status === 'FUNDING_PENDING') {
      // Status first: a movement whose reply was lost is found, never booked twice (spec §7.3).
      const request = { reference: c.reference!, type: 'debit' as const, account: `giro.${c.organization_id}`, amount: c.amount };
      const confirmation = (await mockRtgs.find('debit', request.reference)) ?? (await mockRtgs.move(request));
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
      await paladin.sendToHook(`conversion/${c.id}/register`, rd.group, rd.hook, ids.conversionRegistrar, 'registerConversionReference', [
        c.commitment,
        conversionTypes.ISSUANCE,
        wallet,
        c.amount,
        confirmationBytes32(c.rtgs_confirmation!.confirmationId),
      ]);
      await advance(pool, c.id, 'MINT_PENDING');
      return true;
    }

    // MINT_PENDING. A timeout is never a failure: the same key finds the mint again.
    let receipt = c.mint_receipt;
    if (!receipt) {
      const minted = await paladin.mintNoto(`conversion/${c.id}/mint`, rd.noto, ids.minter, walletOnLedger(c), c.amount, c.commitment!);
      receipt = { transactionId: minted.transactionId, transactionHash: minted.transactionHash, blockNumber: minted.blockNumber };
      await pool.query('UPDATE conversion SET mint_receipt = $2, updated_at = now() WHERE id = $1', [c.id, receipt]);
    }
    const { rows } = await pool.query<{ block_number: string }>(
      'SELECT block_number FROM ledger_event WHERE listener = $1 AND transaction_hash = $2',
      [transfersOf(rd.noto), receipt.transactionHash],
    );
    if (!rows[0]) return false; // final only once a confirmed block shows the mint
    const finality = { transactionHash: receipt.transactionHash, blockNumber: Number(rows[0].block_number) };
    await transaction(pool, async (db) => {
      await advance(db, c.id, 'ISSUED', { finality });
      await enqueueMessage(db, { ...resultOf(c, { status: 'ISSUED', conversionReference: c.reference, ledger: finality }), recipientOrganizationId: c.organization_id });
      await markSettlementFinalized(db, c.organization_id, c.request_message_id!);
    });
    return false;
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
          if (c.status === 'ISSUED' || c.status === 'REJECTED') return;
          try {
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
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM conversion WHERE status NOT IN ('ISSUED', 'REJECTED') ORDER BY created_at`);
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
  required: ['id', 'organizationId', 'requestId', 'conversionType', 'wallet', 'amount', 'conversionReference', 'commitment', 'status', 'history', 'ledger', 'failure', 'createdAt', 'updatedAt'],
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
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const toConversion = (c: ConversionRow) => ({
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
        .query<ConversionRow>(
          `SELECT ${columns} FROM conversion
            WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY created_at, id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toConversion, (r) => [r.created_at_key, r.id]);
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
