// The record of one RD conversion, which RD Issuance and RD Redemption share: its row, its moves, its lock and what its
// bank is told. Each flow is in its own file above this one.
import type pg from 'pg';
import type { Confirmation } from './mock-rtgs.ts';
import { conversionsLock } from './pauses.ts';

export const statuses = [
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
export type Status = (typeof statuses)[number];
export const redemptionStatuses = ['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED', 'CANCELLED'] as const;
export type RedemptionStatus = (typeof redemptionStatuses)[number] | 'REJECTED';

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

/** A conversion.result: BI's outcome of the bank's request. */
export const resultOf = (c: Pick<ConversionRow, 'request_id' | 'wallet' | 'amount'> & { conversion_type?: ConversionRow['conversion_type'] }, outcome: Record<string, unknown>) => ({
  messageType: 'conversion.result',
  correlationId: c.request_id,
  schemaVersion: 1,
  payload: { requestId: c.request_id, conversionType: c.conversion_type ?? 'ISSUANCE', wallet: c.wallet, amount: c.amount, ...outcome },
});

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

/** The default conversion settlement time limit (spec §6.2): 15 minutes, an escalation limit. */
export const defaultConversionTimeLimitMs = 15 * 60_000;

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
