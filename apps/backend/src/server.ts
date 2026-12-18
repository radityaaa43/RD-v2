import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { paladinAdapter } from './paladin.ts';
import { seedUsers } from './users.ts';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
await migrate(pool);
if (config.seedPassword) await seedUsers(pool, config.organization.role, config.seedPassword);

const app = await buildApp({ config, pool });
await app.listen({ host: '0.0.0.0', port: config.port });
if (config.paladinUrl) app.log.info({ paladin: await paladinAdapter(config.paladinUrl).health() }, 'Paladin node');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
