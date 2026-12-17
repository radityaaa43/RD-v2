import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp, type AppOptions } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { migrate } from '../src/db.ts';

// A PostgreSQL server where tests may create databases. CI sets it; locally see README.
const serverUrl = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/postgres';

const organizations = {
  bi: { id: 'bi', name: 'Bank Indonesia', role: 'bi' },
  bank: { id: 'bank-a', name: 'Bank A', role: 'bank' },
} as const;

/** One Organization's backend on its own fresh, migrated database. */
export async function startStack(role: keyof typeof organizations, options: Partial<AppOptions> = {}) {
  const database = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  await admin.end();

  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool);

  const config: Config = { organization: organizations[role], databaseUrl: url.toString(), port: 0,
    logLevel: options.logStream ? 'info' : 'silent',
  };
  const app = await buildApp({ config, pool, ...options });

  return {
    app,
    pool,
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
