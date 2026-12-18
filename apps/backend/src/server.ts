import { readFileSync } from 'node:fs';
import pg from 'pg';
import { buildApp } from './app.ts';
import { besuAdapter } from './besu.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { ipfsAdapter } from './ipfs.ts';
import { buildPeerApp, deliverOutbox, processInbox } from './messaging.ts';
import { mockDetpAdapter } from './mock-detp.ts';
import { mockRtgsAdapter } from './mock-rtgs.ts';
import { paladinAdapter } from './paladin.ts';
import { createPeerDirectory } from './peers.ts';
import { seedUsers } from './users.ts';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
await migrate(pool);
if (config.seedPassword) await seedUsers(pool, config.organization.role, config.seedPassword);

// Mock RTGS and Mock D-ETP are BI's alone: a bank backend never builds their adapters, whatever its environment says.
const mockRtgs = config.organization.role === 'bi' && config.mockRtgs ? mockRtgsAdapter(config.mockRtgs.url, config.mockRtgs.token) : undefined;
const mockDetp = config.organization.role === 'bi' && config.mockDetp ? mockDetpAdapter(config.mockDetp.url, config.mockDetp.token) : undefined;
const paladin = config.paladinUrl ? paladinAdapter(config.paladinUrl) : undefined;
const ipfs = config.ipfsUrl ? ipfsAdapter(config.ipfsUrl) : undefined;
const besu = config.besuUrl ? besuAdapter(config.besuUrl) : undefined;
const app = await buildApp({ config, pool, paladin, ipfs, besu, mockRtgs, mockDetp });
await app.listen({ host: '0.0.0.0', port: config.port });
// Not awaited: an unresponsive node must not hold up start or the signal handlers below.
if (paladin) void paladin.health().then((health) => app.log.info({ paladin: health }, 'Paladin node'));

const stopMessaging = await startMessaging();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await stopMessaging();
    await app.close();
    await pool.end();
  });
}

/** The Business Message listener on mTLS, the outbox sender and the inbox processor, when PEER_PORT is set. */
async function startMessaging() {
  if (!config.messaging) return async () => {};
  const { peersFile, port, ...keys } = config.messaging;
  const readPeers = () => JSON.parse(readFileSync(peersFile, 'utf8'));
  const messaging = { organizationId: config.organization.id, pool, peers: createPeerDirectory(readPeers()), ...keys, now: () => new Date(), mockDetp };
  const peer = await buildPeerApp(messaging, { logLevel: config.logLevel });
  await peer.app.listen({ host: '0.0.0.0', port });
  // Peer trust changes (rotation, revocation) are applied by editing the peer file and sending SIGHUP.
  process.on('SIGHUP', () => {
    try {
      peer.reloadPeers(readPeers());
      peer.app.log.info('peer directory reloaded');
    } catch (err) {
      peer.app.log.error({ errorCategory: (err as Error).name }, 'peer directory reload failed; the previous one stays');
    }
  });
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processInbox(messaging);
      await deliverOutbox(messaging);
    } catch (err) {
      peer.app.log.error({ errorCategory: (err as Error).name }, 'Business Message run failed');
    } finally {
      running = false;
    }
  }, 2000);
  return async () => {
    clearInterval(timer);
    await peer.app.close();
  };
}
