import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
await migrate(pool);

const app = await buildApp({ config, pool });
await app.listen({ host: '0.0.0.0', port: config.port });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
