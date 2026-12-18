import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { applySchema } from '../src/db.ts';

// A PostgreSQL server where tests may create databases; the same one the backend tests use (README).
const serverUrl = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/postgres';

export const apiToken = 'test-rtgs-token';

/** Mock RTGS on its own fresh database with the seeded accounts. */
export async function startMockRtgs() {
  const database = `test_rtgs_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  await admin.end();

  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  await applySchema(pool);
  const app = await buildApp({ pool, apiToken, logLevel: 'silent' });

  return {
    app,
    auth: { authorization: `Bearer ${apiToken}` },
    async stop() {
      await app.close();
      await pool.end();
      const admin = new pg.Client({ connectionString: serverUrl });
      await admin.connect();
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    },
  };
}
