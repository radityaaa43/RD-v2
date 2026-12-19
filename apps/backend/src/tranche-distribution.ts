// What became of a Tranche's Awards, as the inventory burn, the proceeds sweep and retirement ask before they act on it.
import type pg from 'pg';
import { biSeriesInstance, rdInstance } from './instances.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { AwardStatus } from './primary-awards.ts';

export const awardOperation = 'dfabi.primary-award';
export const finalAwardStatuses: AwardStatus[] = ['SETTLED', 'CANCELLED', 'FAILED'];

interface SettlingAward {
  series_code: string;
  nominal: string;
  settlement_amount: string;
  status: AwardStatus;
  dfabi_lock: { lockId: string } | null;
  rd_lock: { lockId: string } | null;
  locks: { noto: string; lockId: string }[] | null;
}

/**
 * A Tranche's distribution on BI (spec §5.6): its Awards not yet terminal, whether any lock of any Award is still active
 * on the ledger (both legs, and every lock its attempts tracked), and N_s, the settled Nominal in rupiah.
 */
export async function trancheDistribution(pool: pg.Pool, paladin: PaladinAdapter, trancheReference: string) {
  const { rows } = await pool.query<SettlingAward>(
    `SELECT w.*, w.nominal::text AS nominal, w.settlement_amount::text AS settlement_amount, (SELECT jsonb_agg(l) FROM settlement_attempt a, jsonb_array_elements(a.locks) l
                          WHERE a.operation_type = $2 AND a.business_reference = w.award_reference) AS locks
       FROM primary_award w WHERE tranche_reference = $1`,
    [trancheReference, awardOperation],
  );
  const [series, rd] = [await biSeriesInstance(pool, rows[0]?.series_code ?? ''), await rdInstance(pool, { orCompromised: true })];
  const locks = new Map<string, string>();
  for (const w of rows) {
    for (const l of w.locks ?? []) locks.set(l.lockId, l.noto);
    if (w.dfabi_lock && series) locks.set(w.dfabi_lock.lockId, series.noto);
    if (w.rd_lock && rd) locks.set(w.rd_lock.lockId, rd.noto);
  }
  let locked = false;
  for (const [lockId, noto] of locks) if ((await paladin.notoLock(noto, lockId)).active) locked = true;
  return {
    open: rows.filter((w) => !finalAwardStatuses.includes(w.status)).length,
    locked,
    /** The Nominal of every Award BI has discovered for the Tranche, rupiah. */
    awarded: rows.reduce((sum, w) => sum + BigInt(w.nominal), 0n),
    settled: rows.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.nominal), 0n),
    /** The RD the settled Awards paid into bi.rd.treasury, raw units: the Tranche's proceeds (spec §5.11). */
    received: rows.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.settlement_amount), 0n),
  };
}
