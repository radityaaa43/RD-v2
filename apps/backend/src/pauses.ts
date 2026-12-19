// The pauses BI sets on RD conversions and on a Series: which are in force and how each is lifted. Reconciliation applies
// them to the hooks; the conversion flows only ask.
import type pg from 'pg';
import { assertOperable } from './integrity.ts';
import { Problem } from './problem.ts';

export interface PauseRow {
  id: string;
  paused: boolean;
  reason: string;
  incident_id: string | null;
  ledger: { transactionHash: string; policyVersion: number } | null;
  failure: string | null;
  created_at: Date;
}

/** A pause counts until a lift names it; several may be in force at once. */
export const inForce = 'paused AND lift_id IS NULL';

/** A Series' newest hook pause in force, or its latest lift when none is. */
export async function currentDfabiPause(db: pg.Pool | pg.PoolClient, seriesCode: string): Promise<PauseRow | undefined> {
  const { rows } = await db.query<PauseRow>(`SELECT * FROM dfabi_pause WHERE series_code = $1 ORDER BY (${inForce}) DESC, created_at DESC LIMIT 1`, [seriesCode]);
  return rows[0];
}

export interface PauseLift {
  reason: string;
  /** The one pause this ends; any other stays in force. */
  pauseId: string;
}

export interface DfabiPauseLift extends PauseLift {
  seriesCode: string;
}

/** Refuses to lift a pause that is not in force, and any pause of a COMPROMISED instance. */
async function checkLift(db: pg.Pool | pg.PoolClient, table: 'conversion_pause' | 'dfabi_pause', pauseId: string, seriesCode: string) {
  await assertOperable(db, seriesCode);
  const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE id = $1 AND ${inForce}${table === 'dfabi_pause' ? ' AND series_code = $2' : ''}`, table === 'dfabi_pause' ? [pauseId, seriesCode] : [pauseId]);
  if (!rows[0]) throw new Problem(409, 'not-paused', 'The pause this lift names is not in force');
}

/** Ends the pause, once: of two lifts of one pause approved together, the second is refused. */
async function endPause(db: pg.PoolClient, table: 'conversion_pause' | 'dfabi_pause', pauseId: string, liftId: string) {
  const { rowCount } = await db.query(`UPDATE ${table} SET lift_id = $2 WHERE id = $1 AND ${inForce}`, [pauseId, liftId]);
  if (!rowCount) throw new Problem(409, 'not-paused', 'The pause this lift names is not in force');
}

export const checkDfabiPauseLift = (db: pg.Pool | pg.PoolClient, lift: DfabiPauseLift) => checkLift(db, 'dfabi_pause', lift.pauseId, lift.seriesCode);

/** Lifts one hook pause of a Series on approval of a `dfabi.pause.lift` Instruction, in its transaction. */
export async function liftDfabiPause(db: pg.PoolClient, { id, payload }: { id: string; payload: DfabiPauseLift }) {
  await checkDfabiPauseLift(db, payload);
  const { rows } = await db.query<{ id: string }>('INSERT INTO dfabi_pause (series_code, paused, reason, instruction_id) VALUES ($1, false, $2, $3) RETURNING id', [payload.seriesCode, payload.reason, id]);
  await endPause(db, 'dfabi_pause', payload.pauseId, rows[0]!.id);
}

/** Taken exclusively by a run while it reads, and shared by every RD conversion step: no step moves money mid-read. */
export const conversionsLock = 'rd-conversions';

/** The newest conversion pause in force, or the latest lift when none is. */
export async function currentPause(db: pg.Pool | pg.PoolClient): Promise<PauseRow | undefined> {
  const { rows } = await db.query<PauseRow>(`SELECT * FROM conversion_pause ORDER BY (${inForce}) DESC, created_at DESC LIMIT 1`);
  return rows[0];
}

export const checkPauseLift = (db: pg.Pool | pg.PoolClient, lift: PauseLift) => checkLift(db, 'conversion_pause', lift.pauseId, 'RD');

/** Lifts one conversion pause on approval of an `rd.conversion-pause.lift` Instruction, in its transaction. */
export async function liftConversionPause(db: pg.PoolClient, { id, payload }: { id: string; payload: PauseLift }) {
  await checkPauseLift(db, payload);
  const { rows } = await db.query<{ id: string }>('INSERT INTO conversion_pause (paused, reason, instruction_id) VALUES (false, $1, $2) RETURNING id', [payload.reason, id]);
  await endPause(db, 'conversion_pause', payload.pauseId, rows[0]!.id);
}
