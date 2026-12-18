import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { mockRtgsAdapter } from './mock-rtgs.ts';
import { paladinAdapter } from './paladin.ts';
import { seedUsers } from './users.ts';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
await migrate(pool);
if (config.seedPassword) await seedUsers(pool, config.organization.role, config.seedPassword);

// Mock RTGS is BI's alone: a bank backend never builds the adapter, whatever its environment says.
const mockRtgs = config.organization.role === 'bi' && config.mockRtgs ? mockRtgsAdapter(config.mockRtgs.url, config.mockRtgs.token) : undefined;
const app = await buildApp({ config, pool, mockRtgs });
await app.listen({ host: '0.0.0.0', port: config.port });
// Not awaited: an unresponsive node must not hold up start or the signal handlers below.
if (config.paladinUrl) void paladinAdapter(config.paladinUrl).health().then((paladin) => app.log.info({ paladin }, 'Paladin node'));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
