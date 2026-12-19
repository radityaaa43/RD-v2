import { X509Certificate } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Envelope } from '../src/business-message.ts';
import { enqueueMessage, markSettlementFinalized } from '../src/messaging.ts';
import { call, clock, credentials, keepAlive, peerEntry, signed, startPeerStack } from './peer-stack.ts';

// A BI stack and a Bank A (Bank BRI) stack exchange Business Messages over mTLS (spec §7.2, §7.8, #75).
describe('Business Messages between BI and Bank BRI', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  let bi: Awaited<ReturnType<typeof startPeerStack>>;
  let bri: Awaited<ReturnType<typeof startPeerStack>>;

  /** Each Organization trusts the other with its default credentials. */
  const trustEachOther = () => Promise.all([bi.reloadPeers([peerEntry(briCreds, bri.url)]), bri.reloadPeers([peerEntry(biCreds, bi.url)])]);

  beforeAll(async () => {
    [bi, bri] = await Promise.all([startPeerStack('bi', biCreds), startPeerStack('bank', briCreds)]);
  });
  beforeEach(() => trustEachOther());
  afterAll(() => Promise.all([bi?.stop(), bri?.stop()]));

  const statusAtBri = (messageId: string, as = biCreds) => call(bri.url, as, 'GET', `/v1/messages/${messageId}`);
  const sendToBri = (envelope: unknown, as = biCreds) => call(bri.url, as, 'POST', '/v1/messages', envelope);
  const minutes = (n: number) => new Date(clock.now().getTime() + n * 60_000).toISOString();

  it('delivers a test ping from BI to Bank BRI, which answers with a separate message, and records three statuses', async () => {
    const messageId = await enqueueMessage(bi.stack.pool, {
      messageType: 'test.ping',
      recipientOrganizationId: 'bri',
      correlationId: 'award-0001',
      schemaVersion: 1,
      payload: { note: 'hello Bank BRI' },
    });

    expect((await bi.deliver()).delivered).toEqual([messageId]);
    expect((await statusAtBri(messageId)).body).toMatchObject({
      messageId,
      correlationId: 'award-0001',
      status: 'MESSAGE_ACCEPTED',
      businessProcessedAt: null,
      settlementFinalizedAt: null,
    });

    expect(await bri.process()).toBe(1);
    expect((await statusAtBri(messageId)).body.status).toBe('BUSINESS_PROCESSED');

    const [replyId] = (await bri.deliver()).delivered;
    expect(replyId).toBeDefined();
    const reply = await call(bi.url, briCreds, 'GET', `/v1/messages/${replyId}`);
    expect(reply.body).toMatchObject({ messageType: 'test.ping', correlationId: 'award-0001', status: 'MESSAGE_ACCEPTED' });
    expect(await bi.process()).toBe(1);
    expect((await bi.deliver()).delivered).toEqual([]); // a ping that answers another gets no answer

    await markSettlementFinalized(bri.stack.pool, 'bi', messageId);
    const finalized = (await statusAtBri(messageId)).body;
    expect(finalized.status).toBe('SETTLEMENT_FINALIZED');
    expect([finalized.acceptedAt, finalized.businessProcessedAt, finalized.settlementFinalizedAt]).not.toContain(null);
  });

  it('answers 202 Accepted only once the message is verified and stored in the inbox', async () => {
    const envelope = signed(biCreds, 'bri');

    const res = await sendToBri(envelope);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ messageId: envelope.messageId, status: 'MESSAGE_ACCEPTED', businessProcessedAt: null });
    expect((await statusAtBri(envelope.messageId)).status).toBe(200);
  });

  it('refuses a message tampered with after signing, and stores nothing', async () => {
    const envelope = { ...signed(biCreds, 'bri'), payload: { note: 'changed in transit' } };

    expect(await sendToBri(envelope)).toMatchObject({ status: 401, body: { type: 'urn:rd-v2:problem:invalid-signature' } });
    expect((await statusAtBri(envelope.messageId)).status).toBe(404);
  });

  it('refuses a message signed by an unknown key', async () => {
    const stranger = credentials('bi', 'bi.message.unknown');

    const res = await sendToBri(signed(stranger, 'bri'));

    expect(res).toMatchObject({ status: 401, body: { type: 'urn:rd-v2:problem:invalid-signature' } });
  });

  it('rotates a signing key: the new key works once active, the old one is refused once revoked', async () => {
    const rotated = credentials('bi', 'bi.message.2');
    const entry = peerEntry(biCreds, bi.url);
    const withKeys = (old: object, next: object) => bri.reloadPeers([{ ...entry, signingKeys: [{ ...entry.signingKeys[0], ...old }, next] }]);
    const nextKey = { keyId: rotated.signingKeyId, publicKey: rotated.publicKey };
    const withRotatedKey = (overrides: object = {}) => signed(biCreds, 'bri', { keyId: rotated.signingKeyId, ...overrides }, rotated.signingKey);

    await withKeys({}, { ...nextKey, activeFrom: minutes(10) });
    expect((await sendToBri(withRotatedKey())).status).toBe(401); // not yet active

    await withKeys({ revokedAt: minutes(-1) }, { ...nextKey, activeFrom: minutes(-1) });
    expect((await sendToBri(withRotatedKey())).status).toBe(202);
    expect(await sendToBri(signed(biCreds, 'bri'))).toMatchObject({ status: 401, body: { type: 'urn:rd-v2:problem:invalid-signature' } });
  });

  it.each([
    ['six minutes old', -6],
    ['six minutes ahead', 6],
  ])('refuses a new message timestamped %s', async (_, offset) => {
    const res = await sendToBri(signed(biCreds, 'bri', { timestamp: minutes(offset) }));

    expect(res).toMatchObject({ status: 400, body: { type: 'urn:rd-v2:problem:outside-timestamp-window' } });
  });

  it('accepts a new message timestamped four minutes ago', async () => {
    expect((await sendToBri(signed(biCreds, 'bri', { timestamp: minutes(-4) }))).status).toBe(202);
  });

  it('gives an identical duplicate no new business effect, even when it arrives after the window', async () => {
    await bri.process(); // messages earlier tests left unprocessed
    const envelope = signed(biCreds, 'bri');
    expect((await sendToBri(envelope)).status).toBe(202);
    expect(await bri.process()).toBe(1);

    clock.offsetMs += 10 * 60_000;
    try {
      const again = await sendToBri(envelope);

      const { messageId, correlationId, payload } = envelope;
      const resigned = await sendToBri(signed(biCreds, 'bri', { messageId, correlationId, payload })); // an outbox retry: fresh timestamp

      expect(again).toMatchObject({ status: 202, body: { messageId: envelope.messageId, status: 'BUSINESS_PROCESSED' } });
      expect(resigned).toMatchObject({ status: 202, body: { messageId: envelope.messageId, status: 'BUSINESS_PROCESSED' } });
      expect(await bri.process()).toBe(0);
    } finally {
      clock.offsetMs -= 10 * 60_000;
    }
  });

  it('refuses the same messageId with different content and raises an alert', async () => {
    const first = signed(biCreds, 'bri');
    await sendToBri(first);

    const res = await sendToBri(signed(biCreds, 'bri', { messageId: first.messageId, payload: { note: 'something else' } }));

    expect(res).toMatchObject({ status: 409, body: { type: 'urn:rd-v2:problem:message-conflict' } });
    const viewer = await bri.stack.signIn('bank.viewer');
    const audit = await bri.stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: viewer.cookies });
    expect(audit.json().items).toContainEqual(
      expect.objectContaining({ action: 'business-message-conflict', outcome: 'refused', target: `bi ${first.messageId}` }),
    );
  });

  it.each([
    ['a payload that fails its schema', { payload: { note: 42 } }, 'invalid-payload'],
    ['an unknown message type', { messageType: 'test.unknown' }, 'unknown-message-type'],
    ['an unknown schema version', { schemaVersion: 2 }, 'unknown-message-type'],
  ])('refuses %s before storing it', async (_, overrides, problem) => {
    const envelope = signed(biCreds, 'bri', overrides);

    expect(await sendToBri(envelope)).toMatchObject({ status: 400, body: { type: `urn:rd-v2:problem:${problem}` } });
    expect((await statusAtBri(envelope.messageId)).status).toBe(404);
  });

  it('refuses an envelope missing a field', async () => {
    const envelope: Partial<Envelope> = signed(biCreds, 'bri');
    delete envelope.keyId;

    expect(await sendToBri(envelope)).toMatchObject({ status: 400, body: { type: 'urn:rd-v2:problem:invalid-envelope' } });
  });

  it('refuses a message whose sender is not the Organization its certificate authenticates, or meant for another', async () => {
    const mandiri = credentials('mandiri');
    await bri.reloadPeers([peerEntry(biCreds, bi.url), peerEntry(mandiri, 'https://127.0.0.1:1')]);

    const claimsBi = await sendToBri(signed(biCreds, 'bri'), mandiri);
    const forBca = await sendToBri(signed(biCreds, 'bca'));

    expect(claimsBi).toMatchObject({ status: 403, body: { type: 'urn:rd-v2:problem:sender-mismatch' } });
    expect(forBca).toMatchObject({ status: 403, body: { type: 'urn:rd-v2:problem:wrong-recipient' } });
  });

  it("returns a message's status only to its sender", async () => {
    const mandiri = credentials('mandiri');
    await bri.reloadPeers([peerEntry(biCreds, bi.url), peerEntry(mandiri, 'https://127.0.0.1:1')]);
    const envelope = signed(biCreds, 'bri');
    await sendToBri(envelope);

    expect((await statusAtBri(envelope.messageId)).status).toBe(200);
    expect((await statusAtBri(envelope.messageId, mandiri)).status).toBe(404);
  });

  it('refuses a connection without a client certificate or with a certificate no peer entry pins', async () => {
    await expect(sendToBri(signed(biCreds, 'bri'), null as never)).rejects.toThrow();
    await expect(sendToBri(signed(biCreds, 'bri'), credentials('bi'))).rejects.toThrow();
  });

  it('rotates an mTLS certificate and refuses a revoked one, also on an established connection (AC-N04.1)', async () => {
    const renewed = credentials('bi');
    const entry = peerEntry(biCreds, bi.url);
    await bri.reloadPeers([{ ...entry, tlsCertificates: [...entry.tlsCertificates, { pem: renewed.tls.cert }] }]);
    const agent = keepAlive(biCreds);
    try {
      expect((await sendToBri(signed(biCreds, 'bri'), { ...biCreds, tls: renewed.tls })).status).toBe(202);
      expect((await call(bri.url, biCreds, 'POST', '/v1/messages', signed(biCreds, 'bri'), agent)).status).toBe(202);

      await bri.reloadPeers([{ ...entry, tlsCertificates: [{ pem: biCreds.tls.cert, revokedAt: minutes(-1) }, { pem: renewed.tls.cert }] }]);

      const onOpenConnection = await call(bri.url, biCreds, 'POST', '/v1/messages', signed(biCreds, 'bri'), agent);
      expect(onOpenConnection).toMatchObject({ status: 401, reusedSocket: true, body: { type: 'urn:rd-v2:problem:peer-unauthenticated' } });
      await expect(sendToBri(signed(biCreds, 'bri'))).rejects.toThrow(); // a new connection fails the handshake
      expect((await sendToBri(signed(biCreds, 'bri'), { ...biCreds, tls: renewed.tls })).status).toBe(202);
    } finally {
      agent.destroy();
    }
  });

  it('audits every peer trust change a reload applies: rotation, revocation, a new peer; a refused reload changes nothing', async () => {
    const renewed = credentials('bi', 'bi.message.2');
    const mandiri = credentials('mandiri');
    const entry = peerEntry(biCreds, bi.url);
    const events = async () => {
      const { rows } = await bri.stack.pool.query<{ action: string; outcome: string; target: string }>(
        `SELECT action, outcome, target FROM audit_event WHERE action LIKE '%peer%' ORDER BY at, id`,
      );
      return rows.map((r) => [r.action, r.outcome, r.target]);
    };
    await bri.stack.pool.query(`DELETE FROM audit_event WHERE action LIKE '%peer%'`);

    await bri.reloadPeers([
      {
        ...entry,
        tlsCertificates: [{ pem: biCreds.tls.cert, revokedAt: minutes(-1) }, { pem: renewed.tls.cert }],
        signingKeys: [{ ...entry.signingKeys[0], revokedAt: minutes(-1) }, { keyId: renewed.signingKeyId, publicKey: renewed.publicKey, activeFrom: minutes(-1) }],
      },
      peerEntry(mandiri, 'https://127.0.0.1:1'),
    ]);
    await expect(bri.reloadPeers([{ organizationId: 'bi' }])).rejects.toThrow();

    const fingerprint = (pem: string) => new X509Certificate(pem).fingerprint256;
    expect(await events()).toEqual([
      ['reload-peers', 'allowed', 'peer directory'],
      ['revoke-peer-certificate', 'allowed', `peer bi certificate ${fingerprint(biCreds.tls.cert)}`],
      ['pin-peer-certificate', 'allowed', `peer bi certificate ${fingerprint(renewed.tls.cert)}`],
      ['revoke-peer-signing-key', 'allowed', 'peer bi key bi.message.1'],
      ['add-peer-signing-key', 'allowed', 'peer bi key bi.message.2'],
      ['add-peer', 'allowed', 'peer mandiri'],
      ['reload-peers', 'refused', 'peer directory'],
    ]);
    // The refused reload left the directory as it was: Bank Mandiri is still a peer.
    expect((await call(bri.url, mandiri, 'GET', `/v1/messages/${crypto.randomUUID()}`)).status).toBe(404);
  });

  it('lists the Organizations of the approved configuration with their names, for the screens (no hardcoded bank list)', async () => {
    await bi.reloadPeers([{ ...peerEntry(briCreds, bri.url), name: 'Bank BRI' }, peerEntry(credentials('mandiri'), 'https://127.0.0.1:1')]);
    const operator = await bi.stack.signIn('bi.operator');

    const res = await bi.stack.app.inject({ method: 'GET', url: '/v1/organizations', cookies: operator.cookies });

    expect(res.json()).toEqual([
      { id: 'bi', name: bi.stack.config.organization.name },
      { id: 'bri', name: 'Bank BRI' },
      { id: 'mandiri', name: 'mandiri' },
    ]);
  });

  it('sends an outbox message only if its business change commits', async () => {
    const client = await bi.stack.pool.connect();
    try {
      await client.query('BEGIN');
      await enqueueMessage(client, { messageType: 'test.ping', recipientOrganizationId: 'bri', correlationId: 'rolled-back', schemaVersion: 1, payload: { note: 'never' } });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    expect((await bi.deliver()).delivered).toEqual([]);
  });

  it('refuses to enqueue a payload that fails its schema', async () => {
    await expect(
      enqueueMessage(bi.stack.pool, { messageType: 'test.ping', recipientOrganizationId: 'bri', correlationId: 'c', schemaVersion: 1, payload: {} }),
    ).rejects.toThrow('payload does not match test.ping v1');
  });

  it('retries after the timestamp window with the same messageId and correlationId', async () => {
    await bi.reloadPeers([peerEntry(briCreds, 'https://127.0.0.1:1')]); // Bank BRI unreachable
    const messageId = await enqueueMessage(bi.stack.pool, {
      messageType: 'test.ping',
      recipientOrganizationId: 'bri',
      correlationId: 'award-0002',
      schemaVersion: 1,
      payload: { note: 'retried' },
    });
    expect((await bi.deliver()).retrying).toEqual([messageId]);

    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    clock.offsetMs += 10 * 60_000;
    try {
      expect((await bi.deliver()).delivered).toEqual([messageId]);
      expect((await statusAtBri(messageId)).body).toMatchObject({ messageId, correlationId: 'award-0002', status: 'MESSAGE_ACCEPTED' });
    } finally {
      clock.offsetMs -= 10 * 60_000;
    }
  });
});
