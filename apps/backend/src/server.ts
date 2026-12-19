import { readFileSync } from 'node:fs';
import pg from 'pg';
import { buildApp } from './app.ts';
import { besuAdapter, checkChainId } from './besu.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { ipfsAdapter } from './ipfs.ts';
import { messageHandlers, peerRoutes } from './message-flows.ts';
import { buildPeerApp, deliverOutbox, processInbox } from './messaging.ts';
import { mockDetpAdapter } from './mock-detp.ts';
import { mockRtgsAdapter } from './mock-rtgs.ts';
import { paladinAdapter } from './paladin.ts';
import { createPeerDirectory } from './peers.ts';
import { pollLoop } from './poll.ts';
import { seedUsers } from './users.ts';

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
await migrate(pool);
if (config.seedPassword) await seedUsers(pool, config.organization.role, config.seedPassword);

// Mock RTGS and Mock D-ETP are BI's alone: a bank backend never builds their adapters, whatever its environment says.
const mockRtgs = config.organization.role === 'bi' && config.mockRtgs ? mockRtgsAdapter(config.mockRtgs.url, config.mockRtgs.token) : undefined;
const mockDetp = config.organization.role === 'bi' && config.mockDetp ? mockDetpAdapter(config.mockDetp.url, config.mockDetp.token) : undefined;
const paladin = config.paladinUrl ? paladinAdapter(config.paladinUrl) : undefined;
const besu = config.besuUrl ? besuAdapter(config.besuUrl) : undefined;
const ipfs = config.ipfsUrl ? ipfsAdapter(config.ipfsUrl) : undefined;
// Every commitment's EIP-712 domain carries CHAIN_ID: a backend on another chain than its own Besu node never starts.
if (besu) await checkChainId(besu, config.chainId);
const readPeers = () => JSON.parse(readFileSync(config.messaging!.peersFile, 'utf8'));
const peers = config.messaging ? createPeerDirectory(readPeers()) : undefined;
const app = await buildApp({ config, pool, paladin, besu, ipfs, mockRtgs, mockDetp, peers });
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
  if (!config.messaging || !peers) return async () => {};
  const { port, tls, signingKeyId, signingKey } = config.messaging;
  const messaging = { organizationId: config.organization.id, pool, peers, tls, signingKeyId, signingKey, now: () => new Date(), chainId: config.chainId, mockDetp, ipfs };
  const peer = await buildPeerApp(messaging, peerRoutes, { logLevel: config.logLevel });
  await peer.app.listen({ host: '0.0.0.0', port });
  // Peer trust changes (rotation, revocation) are approved out of band (spec §8.8), then applied by replacing the peer
  // file and sending SIGHUP: the backend takes the file as already approved, and audits the reload and each change.
  process.on('SIGHUP', () => {
    void (async () => peer.reloadPeers(readPeers()))().then(
      () => peer.app.log.info('peer directory reloaded'),
      (err: Error) => peer.app.log.error({ errorCategory: err.name }, 'peer directory reload failed; the previous one stays'),
    );
  });
  const stop = pollLoop(
    async () => {
      await processInbox(messaging, messageHandlers);
      await deliverOutbox(messaging);
    },
    2000,
    (err) => peer.app.log.error({ errorCategory: (err as Error).name }, 'Business Message run failed'),
  );
  return async () => {
    stop();
    await peer.app.close();
  };
}
