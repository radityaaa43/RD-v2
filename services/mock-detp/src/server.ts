import pg from 'pg';
import { buildApp } from './app.ts';
import { applySchema } from './db.ts';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required configuration ${name}`);
  return value;
};

const pool = new pg.Pool({ connectionString: required('DATABASE_URL') });
await applySchema(pool);
const app = await buildApp({ pool, apiToken: required('MOCK_DETP_TOKEN'), logLevel: process.env.LOG_LEVEL ?? 'info' });
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 3000) });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
