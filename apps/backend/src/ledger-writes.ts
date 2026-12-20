// Ledger writes a poll repeats outside the Recovery Engine. The node answers a reverted key with the same revert for good,
// so a write refused once goes again under a new key, ever later, and stops for an operator after a few refusals. A lost
// reply is no refusal: its key is kept, and the node answers what became of it.
import type pg from 'pg';
import { transaction } from './db.ts';
import { isLedgerRevert, type PaladinAdapter } from './paladin.ts';
import { notYetOf } from './recovery.ts';

/** This many refusals raise an incident and stop the write until the incident is resolved. */
const maxRefusals = 5;

interface Row {
  attempt: number;
  refusals: number;
  failure: string;
  next_attempt_at: Date;
  due: boolean;
  incident_id: string | null;
  incident_status: string | null;
}

const rowOf = async (pool: pg.Pool, writeKey: string) =>
  (
    await pool.query<Row>(
      `SELECT w.*, w.next_attempt_at <= now() AS due, i.status AS incident_status
         FROM ledger_write w LEFT JOIN incident i ON i.id = w.incident_id WHERE w.write_key = $1`,
      [writeKey],
    )
  ).rows[0];

const keyOf = (writeKey: string, attempt: number) => (attempt ? `${writeKey}/retry-${attempt}` : writeKey);

/** The idempotency key the write's current try goes under. */
export const currentLedgerKey = async (pool: pg.Pool, writeKey: string) => keyOf(writeKey, (await rowOf(pool, writeKey))?.attempt ?? 0);

/** `send`, but a write the node still has pending is left for the next poll: waiting for its receipt would hold up every other flow. */
export const unlessPending =
  <T>(paladin: Pick<PaladinAdapter, 'transaction'>, send: (key: string) => Promise<T>) =>
  async (key: string) => {
    if ((await paladin.transaction(key))?.status === 'pending') throw new Error('submitted, not confirmed');
    return send(key);
  };

/** A refusal that says to wait, not that the write is wrong: an asset or conversions paused, the lease, the ledger barrier, a time not reached. */
export const waits = (failure: string) => notYetOf(failure) !== undefined || /TokenPaused|SeriesPaused|NotYetValid|3fb4e43f/i.test(failure);

/**
 * Sends a write under its current key. Refused, it goes again after 1 minute, then 2, 4, up to an hour; at the fifth refusal
 * an incident stops it, and resolving the incident (an Instruction under maker-checker) starts it again. A refusal that says
 * to wait is tried every minute and never counts. A `safety` write, one that pauses or marks an asset, raises the same
 * incident but never stops.
 */
export async function ledgerWrite<T>(pool: pg.Pool, writeKey: string, send: (key: string) => Promise<T>, { safety = false } = {}): Promise<T> {
  const row = await rowOf(pool, writeKey);
  const resolved = row?.incident_status === 'RESOLVED';
  if (row && !resolved) {
    if (row.incident_id && !safety) throw new Error(`stopped after ${row.refusals} refusals until its incident is resolved: ${row.failure}`);
    if (!row.due) throw new Error(`refused, not sent again before ${row.next_attempt_at.toISOString()}: ${row.failure}`);
  }
  const attempt = row?.attempt ?? 0;
  try {
    return await send(keyOf(writeKey, attempt));
  } catch (err) {
    if (isLedgerRevert(err)) await refused(pool, writeKey, attempt, resolved ? 0 : (row?.refusals ?? 0), resolved ? null : (row?.incident_id ?? null), err);
    throw err;
  }
}

async function refused(pool: pg.Pool, writeKey: string, attempt: number, before: number, incident: string | null, err: unknown) {
  const cause = (err as Error).cause;
  const failure = (cause instanceof Error ? cause : (err as Error)).message.slice(0, 500);
  const refusals = waits(failure) ? before : before + 1;
  const delay = waits(failure) ? 60 : Math.min(60 * 2 ** (refusals - 1), 3600);
  await transaction(pool, async (db) => {
    let incidentId = incident;
    if (!incidentId && refusals >= maxRefusals) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO incident (kind, key, detail) VALUES ('ledger-write-refused', $1, $2) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO UPDATE SET detail = EXCLUDED.detail RETURNING id`,
        [writeKey, { write: writeKey, refusals, failure }],
      );
      incidentId = rows[0]!.id;
      console.error(JSON.stringify({ event: 'ledger-write-refused', alert: 'incident', incidentId }));
    }
    await db.query(
      `INSERT INTO ledger_write (write_key, attempt, refusals, failure, next_attempt_at, incident_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6)
       ON CONFLICT (write_key) DO UPDATE SET attempt = $2, refusals = $3, failure = $4, next_attempt_at = EXCLUDED.next_attempt_at, incident_id = $6`,
      [writeKey, attempt + 1, refusals, failure, delay, incidentId],
    );
  });
}
