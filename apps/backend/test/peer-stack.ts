import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signEnvelope, type Envelope, type UnsignedEnvelope } from '../src/business-message.ts';
import { messageHandlers, peerRoutes } from '../src/message-flows.ts';
import { buildPeerApp, deliverOutbox, processInbox, type Messaging } from '../src/messaging.ts';
import type { AppOptions } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { startStack } from './stack.ts';

/** One Organization's peer credentials: a self-signed mTLS certificate (no shared CA) and a Business Message signing key. */
export interface Credentials {
  id: string;
  tls: { key: string; cert: string };
  signingKeyId: string;
  signingKey: KeyObject;
  publicKey: string;
}

export function credentials(id: string, signingKeyId = `${id}.message.1`): Credentials {
  const dir = mkdtempSync(join(tmpdir(), 'rd-v2-tls-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${id}`,
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
      id,
      tls: { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') },
      signingKeyId,
      signingKey: privateKey,
      publicKey: publicKey.export({ format: 'jwk' }).x!,
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** A peer key directory entry for the given credentials, active since long ago. */
export const peerEntry = (c: Credentials, url: string) => ({
  organizationId: c.id,
  url,
  tlsCertificates: [{ pem: c.tls.cert }],
  signingKeys: [{ keyId: c.signingKeyId, publicKey: c.publicKey, activeFrom: '2026-01-01T00:00:00Z' }],
});

/** A clock both Organizations read, so a test can move time past the timestamp window. */
export const clock = { offsetMs: 0, now: () => new Date(Date.now() + clock.offsetMs) };

/** A backend stack with its peer listener on mTLS, at first trusting no peer. */
export async function startPeerStack(role: 'bi' | 'bank', creds: Credentials, options: Partial<AppOptions> = {}, configured: Partial<Config> = {}) {
  const peers = createPeerDirectory([]);
  const stack = await startStack(role, { now: clock.now, peers, ...options }, configured);
  const messaging: Messaging = {
    organizationId: stack.config.organization.id,
    pool: stack.pool,
    peers,
    signingKeyId: creds.signingKeyId,
    signingKey: creds.signingKey,
    tls: creds.tls,
    now: clock.now,
    chainId: stack.config.chainId,
    mockDetp: options.mockDetp,
    ipfs: options.ipfs,
  };
  const peer = await buildPeerApp(messaging, peerRoutes, { logLevel: 'silent' });
  await peer.app.listen({ host: '127.0.0.1', port: 0 });
  const address = peer.app.server.address();
  if (!address || typeof address === 'string') throw new Error('no peer listener address');
  return {
    stack,
    messaging,
    url: `https://127.0.0.1:${address.port}`,
    reloadPeers: peer.reloadPeers,
    deliver: () => deliverOutbox(messaging),
    process: () => processInbox(messaging, messageHandlers),
    async stop() {
      await peer.app.close();
      await stack.stop();
    },
  };
}

/** A Business Message from `from` to `to`, signed now by the clock, with any field overridden. */
export function signed(from: Credentials, to: string, overrides: Partial<UnsignedEnvelope> = {}, key = from.signingKey): Envelope {
  return signEnvelope(
    {
      messageId: randomUUID(),
      messageType: 'test.ping',
      senderOrganizationId: from.id,
      recipientOrganizationId: to,
      correlationId: randomUUID(),
      timestamp: clock.now().toISOString(),
      schemaVersion: 1,
      payload: { note: 'hello' },
      keyId: from.signingKeyId,
      signatureProfile: 'ed25519-jcs-v1',
      ...overrides,
    },
    key,
  );
}

export interface Answer {
  status: number;
  body: { type?: string; status?: string; [k: string]: unknown };
  reusedSocket: boolean;
}

/**
 * One HTTPS call to a peer listener presenting `as`'s client certificate (none when null). Test client only: it does not check
 * the server certificate, which these calls do not test (deliverOutbox pins it). Pass a keep-alive agent to reuse a connection.
 */
export function call(url: string, as: Credentials | null, method: 'GET' | 'POST', path: string, body?: unknown, agent?: Agent) {
  return new Promise<Answer>((resolve, reject) => {
    const req = request(
      `${url}${path}`,
      {
        method,
        ...(as ? { key: as.tls.key, cert: as.tls.cert } : {}),
        rejectUnauthorized: false,
        agent: agent ?? false,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : {}, reusedSocket: req.reusedSocket }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export const keepAlive = (as: Credentials) => new Agent({ keepAlive: true, maxSockets: 1, key: as.tls.key, cert: as.tls.cert, rejectUnauthorized: false });

/**
 * A peer listener that answers as the test sets it: `postStatus` to a delivery, `getStatus` to a status query. While
 * `hold` is set, every request waits for it before answering.
 */
export async function startScriptedPeer(creds: Credentials) {
  const peer = { requests: 0, posts: 0, gets: 0, postStatus: 202, getStatus: 404, hold: null as Promise<unknown> | null, url: '', close: async () => {} };
  const server = createServer({ key: creds.tls.key, cert: creds.tls.cert }, (req, res) => {
    peer.requests++;
    req.resume();
    req.on('end', async () => {
      await peer.hold;
      const status = req.method === 'GET' ? (peer.gets++, peer.getStatus) : (peer.posts++, peer.postStatus);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status < 300 ? { status: 'MESSAGE_ACCEPTED' } : { type: `urn:rd-v2:problem:scripted-${status}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no scripted peer address');
  peer.url = `https://127.0.0.1:${address.port}`;
  peer.close = () => new Promise((resolve) => server.close(() => resolve()));
  return peer;
}
