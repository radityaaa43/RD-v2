import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';

const migrationsDir = new URL('../migrations/', import.meta.url);

/** Applies every migrations/*.sql not yet applied, in name order, each in its own transaction. */
export async function migrate(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    // Serializes concurrent backend starts against the same database.
    await client.query('SELECT pg_advisory_lock(hashtext($1))', ['schema_migration']);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migration')).rows.map((r) => r.name),
    );
    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(new URL(file, migrationsDir), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migration (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['schema_migration']).catch(() => {});
    client.release();
  }
}

/** Runs `work` in one transaction: committed when it returns, rolled back when it throws. */
export async function transaction<T>(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

/** Runs `work` holding the advisory lock `key`, one holder across every replica; waits while another holds it. */
export async function locked<T>(pool: pg.Pool, key: string, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    try {
      return await work(db);
    } finally {
      await db.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    db.release();
  }
}

/** Runs `work` holding the advisory lock `key`, one holder across every replica; `onBusy` answers when another holds it. */
export async function tryLocked<T>(pool: pg.Pool, key: string, work: (db: pg.PoolClient) => Promise<T>, onBusy: () => T): Promise<T> {
  const db = await pool.connect();
  try {
    if (!(await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key])).rows[0]!.ok) return onBusy();
    try {
      return await work(db);
    } finally {
      await db.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    db.release();
  }
}
