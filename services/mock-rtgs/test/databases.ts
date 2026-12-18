import { randomBytes } from 'node:crypto';
import pg from 'pg';

/**
 * Vitest global setup of every package whose tests create databases (backend, Mock RTGS, Mock D-ETP). A test stack names
 * its database with TEST_DATABASE_PREFIX and does not drop it: the run drops its databases once, after every test.
 * DROP DATABASE forces a checkpoint of the whole server, which under a full run takes seconds (over 10 s seen) and would
 * count against the test or hook that dropped it. Another run on the same server has its own prefix.
 */
export default function setup() {
  const prefix = `test_${randomBytes(4).toString('hex')}_`;
  process.env.TEST_DATABASE_PREFIX = prefix; // workers start after global setup and inherit it
  return async () => {
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/postgres', max: 10 });
    try {
      const { rows } = await admin.query<{ datname: string }>('SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [prefix]).catch((err) => {
        // A run that needs no test server (S4) may have none: no database of this run is on a server that is not there.
        if (err.code === 'ECONNREFUSED') return { rows: [] };
        throw err;
      });
      // Dropped together, the drops share checkpoints.
      await Promise.all(rows.map(({ datname }) => admin.query(`DROP DATABASE ${datname} WITH (FORCE)`)));
    } finally {
      await admin.end();
    }
  };
}
