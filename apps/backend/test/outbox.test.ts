import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueMessage } from '../src/messaging.ts';
import { clock, credentials, peerEntry, startPeerStack, startScriptedPeer } from './peer-stack.ts';

// BI's outbox sending to a Bank BRI listener that answers as each test scripts it (spec §7.2, §7.3, #75).
describe('Outbox delivery', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  let bi: Awaited<ReturnType<typeof startPeerStack>>;
  let bri: Awaited<ReturnType<typeof startScriptedPeer>>;

  beforeAll(async () => {
    [bi, bri] = await Promise.all([startPeerStack('bi', biCreds), startScriptedPeer(briCreds)]);
    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
  });
  beforeEach(() => Object.assign(bri, { requests: 0, posts: 0, gets: 0, postStatus: 202, getStatus: 404, hold: null }));
  afterEach(() => (clock.offsetMs = 0));
  afterAll(() => Promise.all([bi?.stop(), bri?.close()]));

  const enqueue = () =>
    enqueueMessage(bi.stack.pool, { messageType: 'test.ping', recipientOrganizationId: 'bri', correlationId: 'outbox', schemaVersion: 1, payload: { note: 'hi' } });
  /** Past any backoff, so every retrying message is due again. */
  const later = () => (clock.offsetMs += 10 * 60_000);

  it.each([401, 403, 500, 503])('treats a %i answer as a delay and retries it with backoff', async (status) => {
    const messageId = await enqueue();
    bri.postStatus = status;
    expect((await bi.deliver()).retrying).toEqual([messageId]);

    expect((await bi.deliver()).retrying).toEqual([]); // backing off

    bri.postStatus = 202;
    later();
    expect((await bi.deliver()).delivered).toEqual([messageId]);
    expect(bri.posts).toBe(2);
  });

  it.each([400, 409, 422])('treats a %i refusal as final and never retries it', async (status) => {
    const messageId = await enqueue();
    bri.postStatus = status;
    expect((await bi.deliver()).failed).toEqual([messageId]);

    later();
    expect(await bi.deliver()).toEqual({ delivered: [], failed: [], retrying: [] });
    expect(bri.posts).toBe(1);
  });

  it('queries the message status before every retry and stops once the peer has accepted it', async () => {
    const messageId = await enqueue();
    bri.postStatus = 503; // the message arrived, but the answer was lost
    await bi.deliver();
    expect(bri.gets).toBe(0); // a first attempt has nothing to query

    bri.getStatus = 200;
    later();
    expect((await bi.deliver()).delivered).toEqual([messageId]);
    expect([bri.gets, bri.posts]).toEqual([1, 1]);
  });

  it('retries without sending when the status query itself fails', async () => {
    const messageId = await enqueue();
    bri.postStatus = 503;
    await bi.deliver();

    bri.getStatus = 401;
    later();
    expect((await bi.deliver()).retrying).toEqual([messageId]);
    expect(bri.posts).toBe(1);

    bri.getStatus = 404;
    bri.postStatus = 202;
    later();
    expect((await bi.deliver()).delivered).toEqual([messageId]);
  });

  it('holds no database transaction open while a send is in flight', async () => {
    const messageId = await enqueue();
    let release = () => {};
    bri.hold = new Promise<void>((resolve) => (release = resolve));
    const sending = bi.deliver();
    await vi.waitFor(() => expect(bri.requests).toBe(1));

    const client = await bi.stack.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = client.query('SELECT 1 FROM outbox_message WHERE message_id = $1 FOR UPDATE NOWAIT', [messageId]);
      await expect(locked).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await client.query('ROLLBACK');
      client.release();
      release();
    }
    expect((await sending).delivered).toEqual([messageId]);
  });

  it('lets an operator resend a failed message, and only a failed one', async () => {
    const operator = await bi.stack.signIn('bi.operator');
    const resend = (id: string) => bi.stack.app.inject({ method: 'POST', url: `/v1/outbox-messages/${id}/resend`, ...operator });
    const messageId = await enqueue();
    bri.postStatus = 400;
    await bi.deliver();

    expect((await resend(messageId)).statusCode).toBe(204);
    bri.postStatus = 202;
    expect((await bi.deliver()).delivered).toEqual([messageId]);

    expect((await resend(messageId)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:not-failed' });
    expect((await resend('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('refuses a resend from a User without an operator role', async () => {
    const supervisor = await bi.stack.signIn('bi.supervisor');
    const res = await bi.stack.app.inject({ method: 'POST', url: `/v1/outbox-messages/00000000-0000-4000-8000-000000000000/resend`, ...supervisor });
    expect(res.statusCode).toBe(403);
  });
});

describe('Inbox processing', () => {
  let bi: Awaited<ReturnType<typeof startPeerStack>>;
  beforeAll(async () => (bi = await startPeerStack('bi', credentials('bi'))));
  afterAll(() => bi?.stop());

  it('stops retrying a failing handler after five attempts and raises an incident', async () => {
    // A message type this backend has no handler for: its handler fails on every attempt.
    await bi.stack.pool.query(
      `INSERT INTO inbox_message (sender_organization_id, message_id, message_type, correlation_id, fingerprint, envelope)
       VALUES ('bri', '11111111-1111-4111-8111-111111111111', 'no.handler', 'incident-1', 'f', '{}')`,
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let i = 0; i < 6; i++) await bi.process();

      const lines = errors.mock.calls.map(([line]) => JSON.parse(String(line)) as { event: string });
      expect(lines.filter((l) => l.event === 'inbox-handler-failed')).toHaveLength(5);
      expect(lines.filter((l) => l.event === 'inbox-handler-exhausted')).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
    const supervisor = await bi.stack.signIn('bi.supervisor');
    const audit = await bi.stack.app.inject({ method: 'GET', url: '/v1/audit-events?limit=100', cookies: supervisor.cookies });
    expect(audit.json().items).toContainEqual(
      expect.objectContaining({ action: 'business-message-handler-exhausted', outcome: 'refused', target: 'bri 11111111-1111-4111-8111-111111111111', correlationId: 'incident-1' }),
    );
  });
});
