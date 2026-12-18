import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp, type AppOptions } from '../src/app.ts';
import type { Config, OrganizationConfig } from '../src/config.ts';
import { migrate } from '../src/db.ts';
import { seedUsers } from '../src/users.ts';

// A PostgreSQL server where tests may create databases. CI sets it; locally see README.
const serverUrl = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/postgres';

export const seedPassword = 'local-seed-password';

const organizations: Record<'bi' | 'bank', OrganizationConfig> = {
  bi: {
    id: 'bi',
    name: 'Bank Indonesia',
    role: 'bi',
    wallets: [
      { id: 'bi.rd.treasury', function: 'rd.treasury', signingIdentity: 'bi.rd.treasury' },
      { id: 'bi.custodian', function: 'custodian', signingIdentity: 'bi.custodian' },
    ],
  },
  bank: {
    id: 'bri',
    name: 'Bank BRI',
    role: 'bank',
    wallets: [
      { id: 'bri.rd.settlement', function: 'rd.settlement', signingIdentity: 'bri.rd.settlement' },
      { id: 'bri.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'bri.dfabi.holding' },
    ],
    rdTransferLimits: { counterparties: { mandiri: '0' } },
  },
};

/** A signed-in User's credentials for inject(): the session cookie and, for writes, the CSRF header. */
export interface Session {
  cookies: { sid: string };
  headers: { 'x-csrf-token': string };
  user: { id: string; username: string; roles: string[] };
}

/**
 * One Organization's backend on its own fresh, migrated database, with a seeded User per Business Role. The run drops the
 * database after every test (services/mock-rtgs/test/databases.ts), not stop().
 */
export async function startStack(role: keyof typeof organizations, options: Partial<AppOptions> = {}, configured: Partial<Config> = {}) {
  const database = `${process.env.TEST_DATABASE_PREFIX}${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  await admin.end();

  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  // The test server allows 100 connections, shared with every suite running on it: at the default 10 a full backend run alone
  // peaked at 71. Four still leaves room for a run holding a client while it queries.
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  await migrate(pool);
  await seedUsers(pool, organizations[role].role, seedPassword);

  const config: Config = {
    organization: organizations[role],
    databaseUrl: url.toString(),
    port: 0,
    chainId: 1337,
    logLevel: options.logStream ? 'info' : 'silent',
    ...configured,
  };
  const app = await buildApp({ config, pool, ...options });

  return {
    app,
    pool,
    config,
    async signIn(username: string, password = seedPassword): Promise<Session> {
      const res = await app.inject({ method: 'POST', url: '/v1/session', payload: { username, password } });
      if (res.statusCode !== 200) throw new Error(`sign-in of ${username} failed: ${res.statusCode} ${res.body}`);
      const sid = res.cookies.find((c) => c.name === 'sid');
      if (!sid) throw new Error('no session cookie');
      return { cookies: { sid: sid.value }, headers: { 'x-csrf-token': res.json().csrfToken }, user: res.json().user };
    },
    async stop() {
      await app.close();
      await pool.end();
    },
  };
}
