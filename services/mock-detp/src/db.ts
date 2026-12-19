import { readFile } from 'node:fs/promises';
import type pg from 'pg';

/** Creates the tables if they are missing. */
export async function applySchema(pool: pg.Pool): Promise<void> {
  const sql = await readFile(new URL('schema.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    // Serializes concurrent starts against the same database.
    await client.query('SELECT pg_advisory_lock(hashtext($1))', ['mock_detp_schema']);
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['mock_detp_schema']).catch(() => {});
    client.release();
  }
}
