// Whether the RD hook would take a mint, asked before the money that funds it is debited: a hook that refuses the mint after the
// debit leaves the money to be returned by hand. The hook still decides; its policy may change after this check.
import type pg from 'pg';
import { transaction } from './db.ts';
import type { rdInstance } from './instances.ts';
import type { PaladinAdapter } from './paladin.ts';
import { currentRdPolicy, mintPolicyRefusal } from './rd-policy.ts';

/** Debits under way or done whose mint the hook does not count yet. One just landed may count twice, never zero times. */
const unminted = `
  SELECT c.organization_id, c.amount::text AS amount FROM conversion c
   WHERE c.conversion_type = 'ISSUANCE' AND c.status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'VOID_PENDING')
     AND NOT EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.operation_type = 'rd.issuance' AND a.business_reference = c.reference AND a.transactions ? 'mint')
  UNION ALL
  SELECT 'bi', e.total::text FROM coupon_event e
   WHERE e.payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING')
     AND NOT EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.operation_type = 'rd.coupon-funding' AND a.business_reference = e.funding->>'conversionReference' AND a.transactions ? 'mint')
  UNION ALL
  SELECT 'bi', r.total::text FROM redemption_event r WHERE r.status = 'APPROVED' AND r.conversion_reference IS NOT NULL AND NOT coalesce(r.funding ? 'mint', false)`;

export interface Mint {
  organizationId: string;
  /** The Wallet the mint goes to: a Signing Identity of the Organization. */
  wallet: string;
  amount: string;
  /** False for the funding of an event, which is no issuance: only the limit on RD in circulation holds for it. */
  perIssuance: boolean;
}

/**
 * Runs `reserve`, which records the debit as under way, when the hook would take the mint; otherwise answers why not. One
 * request at a time, so two together never pass a limit that either alone would meet.
 */
export async function reserveMint(
  pool: pg.Pool,
  paladin: PaladinAdapter,
  rd: NonNullable<Awaited<ReturnType<typeof rdInstance>>>,
  mint: Mint,
  reserve: (db: pg.PoolClient) => Promise<unknown>,
): Promise<string | null> {
  return transaction(pool, async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('rd-mint-room'))`);
    const current = await currentRdPolicy(db);
    const { rowCount: paused } = await db.query('SELECT 1 FROM conversion_pause WHERE paused AND lift_id IS NULL');
    const refusal = paused ? 'RD conversions are paused' : mintPolicyRefusal(current, mint);
    if (refusal) return refusal;
    const { totalCirculation, maximumBalance } = current!.policy.limits;
    // Before the hook: a mint that lands between the two reads counts twice, which refuses rather than overruns.
    const { rows } = await db.query<{ organization_id: string; amount: string }>(unminted);
    const sum = (list: typeof rows) => list.reduce((total, r) => total + BigInt(r.amount), BigInt(mint.amount));
    const { totalSupply, held } = await paladin.rdHoldings(rd.group, rd.hook, await paladin.resolveSigningIdentity(`${mint.wallet}@${mint.organizationId}`));
    if (totalCirculation !== '0' && BigInt(totalSupply) + sum(rows) > BigInt(totalCirculation)) return 'The amount would pass the limit on RD in circulation';
    if (mint.perIssuance && maximumBalance !== '0' && BigInt(held) + sum(rows.filter((r) => r.organization_id === mint.organizationId)) > BigInt(maximumBalance)) {
      return "The amount would pass the Wallet's maximum balance";
    }
    await reserve(db);
    return null;
  });
}
