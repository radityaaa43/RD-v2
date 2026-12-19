import { randomUUID, type KeyObject } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import type { TLSSocket } from 'node:tls';
import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { loggerOptions } from './app.ts';
import { receiveAuctionAnnouncement, receiveAuctionBid, receiveBidResult } from './auctions.ts';
import { biOrganizationId } from './config.ts';
import { audit, refuse } from './audit.ts';
import { calendarPeerRoutes, receiveCalendarAcknowledgement, receiveCalendarVersion } from './calendar.ts';
import { receiveConversionRequest, receiveConversionResult, receiveConversionStatus } from './conversions.ts';
import { receiveConversionCancel, receiveConversionLock, receiveRedemptionResult, receiveRedemptionStatus } from './redemptions.ts';
import { receiveInstanceCompromised } from './integrity.ts';
import { receiveAwardAtom, receiveAwardNotification, receiveAwardPrepared, receiveAwardRefused } from './primary-awards.ts';
import { receiveTradeAcceptance, receiveTradeProposal, receiveTradeRejection, receiveTradeTransfer, receiveTradePrepared, receiveTradeAtom, receiveTradeCancellation } from './secondary-trades.ts';
import { receiveEntitlementNotification } from './coupon-events.ts';
import { receiveEntitlementPayment } from './coupon-payments.ts';
import { receiveRedemptionAtom, receiveRedemptionNotification, receiveRedemptionPrepared } from './maturity-redemptions.ts';
import { fingerprint, isEnvelope, payloadProblem, signEnvelope, verifyEnvelope, type Envelope } from './business-message.ts';
import type { IpfsAdapter } from './ipfs.ts';
import type { MockDetpAdapter } from './mock-detp.ts';
import { peerTrustChanges, type Peer, type PeerDirectory } from './peers.ts';
import { errorResponses, Problem, registerProblemHandlers } from './problem.ts';

/** What this Organization's Business Message service needs (spec §3.3). */
export interface Messaging {
  organizationId: string;
  pool: pg.Pool;
  peers: PeerDirectory;
  /** The Business Message signing key: an Ed25519 key of its own, never a ledger Signing Identity (ADR-0019). */
  signingKeyId: string;
  signingKey: KeyObject;
  /** This Organization's mTLS certificate and key, PEM; one pair serves the listener and the outbox. */
  tls: { key: string; cert: string };
  now: () => Date;
  /** The configured CHAIN_ID, the chain id of every commitment's EIP-712 domain. */
  chainId: number;
  /** BI's way to Mock D-ETP, for the bids banks send; absent on a bank. */
  mockDetp?: MockDetpAdapter;
  /** This Organization's IPFS node: a bank reads the Series terms a DvP Trade Proposal is priced on. */
  ipfs?: IpfsAdapter;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The Organization whose pinned certificate authenticated this request. */
    peer: Peer | null;
  }
}

/** A new message must be timestamped within this much of the receiver's clock (ADR-0019). */
const timestampWindowMs = 5 * 60_000;

interface InboxRow {
  sender_organization_id: string;
  message_id: string;
  message_type: string;
  correlation_id: string;
  fingerprint: string;
  envelope: Envelope;
  accepted_at: Date;
  business_processed_at: Date | null;
  settlement_finalized_at: Date | null;
}

const toStatus = (r: InboxRow) => ({
  messageId: r.message_id,
  messageType: r.message_type,
  correlationId: r.correlation_id,
  status: r.settlement_finalized_at ? 'SETTLEMENT_FINALIZED' : r.business_processed_at ? 'BUSINESS_PROCESSED' : 'MESSAGE_ACCEPTED',
  acceptedAt: r.accepted_at.toISOString(),
  businessProcessedAt: r.business_processed_at?.toISOString() ?? null,
  settlementFinalizedAt: r.settlement_finalized_at?.toISOString() ?? null,
});

export interface NewMessage {
  messageType: string;
  recipientOrganizationId: string;
  correlationId: string;
  schemaVersion: number;
  payload: Record<string, unknown>;
}

/**
 * Puts a Business Message in the outbox. Pass the client of the business change's transaction so the message is sent if,
 * and only if, that change commits. A payload that fails its schema is refused here, before it can leave.
 */
export async function enqueueMessage(db: pg.Pool | pg.PoolClient, m: NewMessage): Promise<string> {
  if (payloadProblem(m.messageType, m.schemaVersion, m.payload)) {
    throw new Error(`payload does not match ${m.messageType} v${m.schemaVersion}`);
  }
  const { rows } = await db.query<{ message_id: string }>(
    `INSERT INTO outbox_message (message_type, recipient_organization_id, correlation_id, schema_version, payload)
     VALUES ($1, $2, $3, $4, $5) RETURNING message_id`,
    [m.messageType, m.recipientOrganizationId, m.correlationId, m.schemaVersion, m.payload],
  );
  return rows[0]!.message_id;
}

/** Business logic per message type, run in the transaction that records Business Processed. */
const handlers: Record<string, (db: pg.PoolClient, e: Envelope, m: Messaging) => Promise<void>> = {
  'test.ping': async (db, e) => {
    if (e.payload.replyTo) return;
    // The result travels back as a separate Business Message (spec §7.8).
    await enqueueMessage(db, {
      messageType: 'test.ping',
      recipientOrganizationId: e.senderOrganizationId,
      correlationId: e.correlationId,
      schemaVersion: 1,
      payload: { note: 'answer', replyTo: e.messageId },
    });
  },
  // Arrow functions: calendar.ts imports this module, so its exports are read at call time.
  'calendar.version': (db, e) => receiveCalendarVersion(db, e),
  'calendar.acknowledgement': (db, e) => receiveCalendarAcknowledgement(db, e),
  'conversion.request': (db, e, m) => receiveConversionRequest(db, e, m),
  'conversion.result': (db, e) => (e.payload.conversionType === 'REDEMPTION' ? receiveRedemptionResult(db, e) : receiveConversionResult(db, e)),
  'conversion.status': (db, e) => (e.payload.conversionType === 'REDEMPTION' ? receiveRedemptionStatus(db, e) : receiveConversionStatus(db, e)),
  'conversion.lock': (db, e) => receiveConversionLock(db, e),
  'conversion.cancel': (db, e) => receiveConversionCancel(db, e),
  'instance.compromised': (db, e) => receiveInstanceCompromised(db, e),
  'auction.announcement': (db, e, m) => receiveAuctionAnnouncement(db, e, m),
  'auction.bid': (db, e, m) => receiveAuctionBid(db, e, m),
  'auction.bid.result': (db, e) => receiveBidResult(db, e),
  'award.notification': (db, e, m) => receiveAwardNotification(db, e, m),
  'award.prepared': (db, e) => receiveAwardPrepared(db, e),
  'award.atom': (db, e) => receiveAwardAtom(db, e),
  'trade.proposal': (db, e, m) => receiveTradeProposal(db, e, m),
  'trade.acceptance': (db, e, m) => receiveTradeAcceptance(db, e, m),
  'trade.rejection': (db, e, m) => receiveTradeRejection(db, e, m),
  'trade.transfer': (db, e, m) => receiveTradeTransfer(db, e, m),
  'trade.prepared': (db, e, m) => receiveTradePrepared(db, e, m),
  'trade.atom': (db, e, m) => receiveTradeAtom(db, e, m),
  'trade.cancellation': (db, e, m) => receiveTradeCancellation(db, e, m),
  'entitlement.notification': (db, e, m) => receiveEntitlementNotification(db, e, m),
  'entitlement.payment': (db, e, m) => receiveEntitlementPayment(db, e, m),
  'award.refused': (db, e) => receiveAwardRefused(db, e),
  'redemption.notification': (db, e, m) => receiveRedemptionNotification(db, e, m),
  'redemption.prepared': (db, e) => receiveRedemptionPrepared(db, e),
  'redemption.atom': (db, e) => receiveRedemptionAtom(db, e),
};

/** The listener other Organizations' backends deliver Business Messages to: mTLS with per-peer pinned certificates. */
export async function buildPeerApp(m: Messaging, { logLevel = 'info', logStream }: { logLevel?: string; logStream?: { write(line: string): void } } = {}) {
  const { pool, peers, organizationId } = m;
  const app = Fastify({
    logger: loggerOptions(logLevel, logStream),
    genReqId: () => randomUUID(),
    https: { key: m.tls.key, cert: m.tls.cert, ca: peers.trustedCertificates(m.now()), requestCert: true, rejectUnauthorized: true },
  });
  registerProblemHandlers(app);
  app.decorateRequest('peer', null);

  // Checked on every request, so a certificate revoked after the handshake is refused on its open connection too.
  app.addHook('onRequest', async (request) => {
    const socket = request.raw.socket as TLSSocket;
    const certificate = socket.authorized ? socket.getPeerCertificate() : undefined;
    const peer = certificate?.fingerprint256 ? peers.byCertificate(certificate.fingerprint256, m.now()) : undefined;
    if (!peer) throw new Problem(401, 'peer-unauthenticated', 'Unknown or revoked peer certificate');
    request.peer = peer;
  });

  const findInbox = async (sender: string, messageId: string) =>
    (await pool.query<InboxRow>('SELECT * FROM inbox_message WHERE sender_organization_id = $1 AND message_id = $2', [sender, messageId])).rows[0];

  app.post('/v1/messages', async (request, reply) => {
    const peer = request.peer!;
    const envelope = request.body;
    if (!isEnvelope(envelope)) throw new Problem(400, 'invalid-envelope', 'Not a Business Message envelope');
    if (envelope.senderOrganizationId !== peer.organizationId) {
      throw new Problem(403, 'sender-mismatch', 'The sender is not the authenticated Organization');
    }
    if (envelope.recipientOrganizationId !== organizationId) throw new Problem(403, 'wrong-recipient', 'This Organization is not the recipient');
    const now = m.now();
    const key = peers.signingKey(peer.organizationId, envelope.keyId, now);
    if (!key || !verifyEnvelope(envelope, key)) {
      throw new Problem(401, 'invalid-signature', 'Unknown, inactive or revoked signing key, or a wrong signature');
    }

    const bound = fingerprint(envelope);
    const answerKnown = async (known: InboxRow) => {
      if (known.fingerprint !== bound) {
        request.log.warn({ alert: 'business-message-conflict', senderOrganizationId: peer.organizationId }, 'messageId reused with different content');
        await audit(pool, request, 'business-message-conflict', 'refused', `${peer.organizationId} ${envelope.messageId}`, null);
        throw new Problem(409, 'message-conflict', 'This messageId is already bound to a different message');
      }
      return reply.code(202).send(toStatus(known)); // an identical duplicate: no new business effect
    };
    const known = await findInbox(peer.organizationId, envelope.messageId);
    if (known) return answerKnown(known);

    if (Math.abs(now.getTime() - Date.parse(envelope.timestamp)) > timestampWindowMs) {
      throw new Problem(400, 'outside-timestamp-window', 'A new message must be timestamped within five minutes of the receiver clock');
    }
    const problem = payloadProblem(envelope.messageType, envelope.schemaVersion, envelope.payload);
    if (problem === 'unknown-type') throw new Problem(400, 'unknown-message-type', 'Unknown message type or schema version');
    if (problem) throw new Problem(400, 'invalid-payload', 'The payload does not match its message type schema');

    const { rows } = await pool.query<InboxRow>(
      `INSERT INTO inbox_message (sender_organization_id, message_id, message_type, correlation_id, fingerprint, envelope)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING RETURNING *`,
      [peer.organizationId, envelope.messageId, envelope.messageType, envelope.correlationId, bound, envelope],
    );
    // No row: the same messageId arrived concurrently and was stored first.
    if (!rows[0]) return answerKnown((await findInbox(peer.organizationId, envelope.messageId))!);
    return reply.code(202).send(toStatus(rows[0]));
  });

  // Only the sender learns a message's status; to anyone else it does not exist.
  app.get<{ Params: { messageId: string } }>(
    '/v1/messages/:messageId',
    { schema: { params: { type: 'object', required: ['messageId'], properties: { messageId: { type: 'string', format: 'uuid' } } } } },
    async (request) => {
      const known = await findInbox(request.peer!.organizationId, request.params.messageId);
      if (!known) throw new Problem(404, 'message-not-found', 'Message not found');
      return toStatus(known);
    },
  );

  // BI serves Business Calendar versions to the banks, which fetch one they do not hold (spec §7.9).
  if (organizationId === biOrganizationId) await app.register(calendarPeerRoutes, { pool });

  return {
    app,
    /**
     * Applies a newly approved peer configuration to requests and to new TLS handshakes, then audits the reload and each
     * trust change it makes. A configuration that does not parse is refused, audited, and changes nothing.
     */
    async reloadPeers(raw: unknown) {
      const correlation = { id: randomUUID(), user: null };
      const before = peers.organizationIds().map((id) => peers.get(id)!);
      try {
        peers.replace(raw);
      } catch (err) {
        await audit(pool, correlation, 'reload-peers', 'refused', 'peer directory');
        throw err;
      }
      app.server.setSecureContext({ key: m.tls.key, cert: m.tls.cert, ca: peers.trustedCertificates(m.now()) });
      const after = peers.organizationIds().map((id) => peers.get(id)!);
      // One statement each, so the audit log keeps their order.
      await audit(pool, correlation, 'reload-peers', 'allowed', 'peer directory');
      for (const { action, target } of peerTrustChanges(before, after)) await audit(pool, correlation, action, 'allowed', target);
    },
  };
}

/** A failing handler is retried on this many runs, then raises an incident and waits for an operator (spec §7.4). */
const handlerAttempts = 5;

/** Runs the business logic of accepted messages, each in one transaction with its Business Processed status. */
export async function processInbox(m: Messaging): Promise<number> {
  const { pool } = m;
  const { rows: due } = await pool.query<{ sender_organization_id: string; message_id: string }>(
    `SELECT sender_organization_id, message_id FROM inbox_message WHERE business_processed_at IS NULL AND handler_exhausted_at IS NULL
      ORDER BY accepted_at LIMIT 50`,
  );
  let processed = 0;
  for (const { sender_organization_id: sender, message_id: messageId } of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<InboxRow>(
        `SELECT * FROM inbox_message WHERE sender_organization_id = $1 AND message_id = $2 AND business_processed_at IS NULL
           FOR UPDATE SKIP LOCKED`,
        [sender, messageId],
      );
      if (rows[0]) {
        const handler = handlers[rows[0].message_type];
        if (!handler) throw new Error(`no handler for ${rows[0].message_type}`);
        await handler(client, rows[0].envelope, m);
        await client.query('UPDATE inbox_message SET business_processed_at = now() WHERE sender_organization_id = $1 AND message_id = $2', [sender, messageId]);
        processed++;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(JSON.stringify({ event: 'inbox-handler-failed', errorCategory: (err as Error).name }));
      await recordHandlerFailure(pool, sender, messageId);
    } finally {
      client.release();
    }
  }
  return processed;
}

/** Counts a failed handler run; the last allowed one stops the retries and raises an incident: an audit event and an error log. */
async function recordHandlerFailure(pool: pg.Pool, sender: string, messageId: string) {
  const { rows } = await pool.query<{ exhausted: boolean; correlation_id: string }>(
    `UPDATE inbox_message SET handler_attempts = handler_attempts + 1,
            handler_exhausted_at = CASE WHEN handler_attempts + 1 >= $3 THEN now() END
      WHERE sender_organization_id = $1 AND message_id = $2
      RETURNING handler_exhausted_at IS NOT NULL AS exhausted, correlation_id`,
    [sender, messageId, handlerAttempts],
  );
  if (!rows[0]?.exhausted) return;
  await audit(pool, { id: rows[0].correlation_id, user: null }, 'business-message-handler-exhausted', 'refused', `${sender} ${messageId}`);
  console.error(JSON.stringify({ event: 'inbox-handler-exhausted', alert: 'incident', senderOrganizationId: sender, messageId }));
}

/** Records that the ledger transaction resulting from a message reached finality (spec §5.0, §7.8). */
export async function markSettlementFinalized(db: pg.Pool | pg.PoolClient, senderOrganizationId: string, messageId: string) {
  const { rowCount } = await db.query(
    `UPDATE inbox_message SET settlement_finalized_at = now()
      WHERE sender_organization_id = $1 AND message_id = $2 AND business_processed_at IS NOT NULL AND settlement_finalized_at IS NULL`,
    [senderOrganizationId, messageId],
  );
  if (rowCount !== 1) throw new Error('only a processed, not yet finalized message can be finalized');
}

interface OutboxRow {
  message_id: string;
  message_type: string;
  recipient_organization_id: string;
  correlation_id: string;
  schema_version: number;
  payload: Record<string, unknown>;
  attempts: number;
}

type Outcome = { result: 'delivered' } | { result: 'failed' | 'retry'; error: string };

/** One request to a peer over mTLS, pinning the peer's certificate in place of a hostname check. Rejects on a network error. */
function peerRequest(peer: Peer, m: Messaging, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const now = m.now();
  const trusted = peer.certificates.filter((c) => c.revokedAt === null || c.revokedAt > now);
  const pinned = new Set(trusted.map((c) => c.fingerprint));
  return new Promise((resolve, reject) => {
    const req = httpsRequest(`${peer.url}${path}`, {
      method,
      key: m.tls.key,
      cert: m.tls.cert,
      ca: trusted.map((c) => c.pem),
      checkServerIdentity: (_host, cert) => (pinned.has(cert.fingerprint256) ? undefined : new Error('peer certificate not pinned')),
      agent: false,
      timeout: 10_000,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
    });
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** A GET to another Organization's peer listener; rejects when it cannot be reached. */
export async function peerGet(m: Messaging, organizationId: string, path: string): Promise<{ status: number; body: unknown }> {
  const peer = m.peers.get(organizationId);
  if (!peer) throw new Error(`unknown peer ${organizationId}`);
  const { status, text } = await peerRequest(peer, m, 'GET', path);
  return { status, body: text ? JSON.parse(text) : null };
}

/** The answers that refuse a message for good; every other answer, and no answer, is a delay (spec §7.2). */
const finalRefusals = new Set([400, 409, 422]);

/** The error category of a peer's answer: its Problem type, else the HTTP status. */
function errorOf(status: number, body: string) {
  try {
    return (JSON.parse(body) as { type?: string }).type ?? `http-${status}`;
  } catch {
    return `http-${status}`;
  }
}

/** Sends one outbox message. A retry first asks the peer for the message's status, and stops if the peer already holds it (spec §7.3). */
async function send(peer: Peer, m: Messaging, row: OutboxRow, now: Date): Promise<Outcome> {
  try {
    if (row.attempts > 0) {
      const known = await peerRequest(peer, m, 'GET', `/v1/messages/${row.message_id}`);
      if (known.status === 200) return { result: 'delivered' };
      if (known.status !== 404) return { result: 'retry', error: errorOf(known.status, known.text) };
    }
    const envelope = signEnvelope(
      {
        messageId: row.message_id,
        messageType: row.message_type,
        senderOrganizationId: m.organizationId,
        recipientOrganizationId: row.recipient_organization_id,
        correlationId: row.correlation_id,
        timestamp: now.toISOString(),
        schemaVersion: row.schema_version,
        payload: row.payload,
        keyId: m.signingKeyId,
        signatureProfile: 'ed25519-jcs-v1',
      },
      m.signingKey,
    );
    const { status, text } = await peerRequest(peer, m, 'POST', '/v1/messages', envelope);
    if (status === 202) return { result: 'delivered' };
    return { result: finalRefusals.has(status) ? 'failed' : 'retry', error: errorOf(status, text) };
  } catch (err) {
    return { result: 'retry', error: (err as NodeJS.ErrnoException).code ?? (err as Error).message };
  }
}

/** How long a claimed message is hidden from other runs: longer than a status query and a send at their timeouts. */
const claimMs = 60_000;

/**
 * Sends due outbox messages, up to 20. Each is claimed in its own short statement, so no database transaction stays open
 * across a network send. Each attempt is signed afresh with the current timestamp and signing key, keeping the messageId,
 * correlationId and payload, so a retry after the timestamp window is accepted. A timeout is never a definitive failure:
 * it is retried with backoff.
 */
export async function deliverOutbox(m: Messaging) {
  const outcome = { delivered: [] as string[], failed: [] as string[], retrying: [] as string[] };
  for (let i = 0; i < 20; i++) {
    const now = m.now();
    // Due by the clock or by the database's now(), whichever is later: a message enqueued with the database default is
    // due at once, even within the millisecond the clock truncates.
    const { rows } = await m.pool.query<OutboxRow>(
      `UPDATE outbox_message SET next_attempt_at = $2 WHERE message_id = (
         SELECT message_id FROM outbox_message WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= greatest($1, now())
          ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [now, new Date(now.getTime() + claimMs)],
    );
    const row = rows[0];
    if (!row) break;
    const peer = m.peers.get(row.recipient_organization_id);
    const sent: Outcome = peer ? await send(peer, m, row, now) : { result: 'retry', error: 'unknown-peer' };
    if (sent.result === 'delivered') {
      await m.pool.query('UPDATE outbox_message SET attempts = attempts + 1, delivered_at = $2, last_error = NULL WHERE message_id = $1', [row.message_id, now]);
      outcome.delivered.push(row.message_id);
    } else if (sent.result === 'failed') {
      await m.pool.query('UPDATE outbox_message SET attempts = attempts + 1, failed_at = $2, last_error = $3 WHERE message_id = $1', [row.message_id, now, sent.error]);
      outcome.failed.push(row.message_id);
    } else {
      const backoffMs = Math.min(2 ** row.attempts, 300) * 1000;
      await m.pool.query('UPDATE outbox_message SET attempts = attempts + 1, next_attempt_at = $2, last_error = $3 WHERE message_id = $1', [
        row.message_id,
        new Date(now.getTime() + backoffMs),
        sent.error,
      ]);
      outcome.retrying.push(row.message_id);
    }
  }
  return outcome;
}

/** An operator puts a message the recipient refused back in the outbox, once whatever made it refuse is fixed. */
export async function outboxRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.post<{ Params: { messageId: string } }>(
    '/v1/outbox-messages/:messageId/resend',
    {
      config: { access: ['bi.operator', 'bank.operator'] },
      schema: {
        summary: 'Resend a Business Message the recipient refused (Operator)',
        params: { type: 'object', required: ['messageId'], properties: { messageId: { type: 'string', format: 'uuid' } } },
        response: { 204: { type: 'null', description: 'Back in the outbox, due now' }, ...errorResponses },
      },
    },
    async (request, reply) => {
      const { messageId } = request.params;
      const { rowCount } = await pool.query(
        'UPDATE outbox_message SET failed_at = NULL, next_attempt_at = now() WHERE message_id = $1 AND failed_at IS NOT NULL',
        [messageId],
      );
      if (!rowCount) {
        const { rowCount: known } = await pool.query('SELECT 1 FROM outbox_message WHERE message_id = $1', [messageId]);
        if (!known) throw new Problem(404, 'message-not-found', 'Message not found');
        await refuse(pool, request, 'resend-business-message', messageId, new Problem(409, 'not-failed', 'Only a refused message is resent'));
      }
      await audit(pool, request, 'resend-business-message', 'allowed', messageId);
      return reply.code(204).send();
    },
  );
}
