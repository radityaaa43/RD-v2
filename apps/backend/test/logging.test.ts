import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedPassword, startStack } from './stack.ts';

// One sample per forbidden item of spec §7.7.
const forbidden = {
  amount: '987654321012345',
  walletMapping: '0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432',
  awardPayload: 'AWD-SECRET-7731',
  entitlementPayload: 'ENT-SECRET-4410',
  rawRpcPayload: 'ptx_sendTransaction',
  privateKey: '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318',
  bearerToken: 's3cr3t-t0ken',
  sessionCookie: 'c00kie-s3cret',
  password: 'hunter2-pass',
};

const credentialHeaders = { authorization: `Bearer ${forbidden.bearerToken}`, cookie: `session=${forbidden.sessionCookie}` };

describe('operational logging', () => {
  const lines: string[] = [];
  let sessionToken = '';
  let stack: Awaited<ReturnType<typeof startStack>>;

  beforeAll(async () => {
    stack = await startStack('bi', { logStream: { write: (line: string) => lines.push(line) } });
    stack.app.get('/v1/failing', { config: { access: 'public' } }, async () => {
      throw new Error(`settlement of ${forbidden.amount} for ${forbidden.walletMapping} failed`);
    });

    // A request carrying every forbidden item in its query, headers and body, to a route that does not exist.
    await stack.app.inject({
      method: 'POST',
      url: `/v1/products?amount=${forbidden.amount}&wallet=${forbidden.walletMapping}`,
      headers: credentialHeaders,
      payload: {
        award: { awardId: forbidden.awardPayload, nominal: forbidden.amount },
        entitlement: { entitlementId: forbidden.entitlementPayload },
        rpc: { jsonrpc: '2.0', method: forbidden.rawRpcPayload },
        privateKey: forbidden.privateKey,
        password: forbidden.password,
      },
    });
    // A refused and an accepted sign-in carry passwords.
    await stack.app.inject({ method: 'POST', url: '/v1/session', payload: { username: 'bi.operator', password: forbidden.password } });
    const operator = await stack.signIn('bi.operator');
    sessionToken = operator.cookies.sid;
    Object.assign(credentialHeaders, { cookie: `sid=${sessionToken}` });
    // Rejected by validation, by the cursor check, and by an unexpected error.
    await stack.app.inject({ method: 'GET', url: `/v1/products?limit=${forbidden.amount}x`, headers: credentialHeaders });
    await stack.app.inject({
      method: 'GET',
      url: `/v1/products?cursor=${Buffer.from(forbidden.privateKey).toString('base64url')}`,
      headers: credentialHeaders,
    });
    await stack.app.inject({ method: 'GET', url: '/v1/failing', headers: credentialHeaders });
  });
  afterAll(() => stack.stop());

  it('writes structured lines with a random correlation id, status and latency', () => {
    const entries = lines.map((l) => JSON.parse(l));
    const completed = entries.filter((e) => e.msg === 'request completed');

    expect(completed).toHaveLength(6);
    for (const entry of completed) {
      expect(entry.reqId).toMatch(/^[0-9a-f-]{36}$/);
      expect(entry.res.statusCode).toEqual(expect.any(Number));
      expect(entry.responseTime).toEqual(expect.any(Number));
    }
    expect(entries).toContainEqual(expect.objectContaining({ msg: 'request failed', errorCategory: 'Error' }));
  });

  it('never writes the session token', () => {
    expect(sessionToken).not.toBe('');
    expect(lines.join('\n')).not.toContain(sessionToken);
  });

  it.each(Object.entries({ ...forbidden, seedPassword }))('never writes the %s', (_, value) => {
    expect(lines.join('\n')).not.toContain(value);
  });
});
