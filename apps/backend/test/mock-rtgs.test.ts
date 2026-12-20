import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockDetpAdapter, MockDetpRefusal } from '../src/mock-detp.ts';
import { MockRtgsConflict, MockRtgsRefusal, mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
// The real Mock RTGS service, on its own database: the adapter is tested against the service it calls.
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { startStack, type Session } from './stack.ts';

let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
let adapter: MockRtgsAdapter;
beforeAll(async () => {
  rtgs = await startMockRtgs();
  await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
  adapter = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
});
afterAll(() => rtgs.stop());

describe('Mock RTGS adapter', () => {
  it('books a debit keyed by the Conversion Reference and answers its confirmation; a retry answers the same one (T30)', async () => {
    const request = { reference: 'CR-ADAPTER-1', type: 'debit', account: 'giro.bri', amount: '2500000000' } as const;

    const confirmation = await adapter.move(request);
    const retry = await adapter.move(request);

    expect(confirmation).toMatchObject(request);
    expect(retry).toEqual(confirmation);
  });

  it('refuses a Conversion Reference reused with another amount', async () => {
    await adapter.move({ reference: 'CR-ADAPTER-2', type: 'debit', account: 'giro.bri', amount: '100' });

    const reused = adapter.move({ reference: 'CR-ADAPTER-2', type: 'debit', account: 'giro.bri', amount: '200' });
    await expect(reused).rejects.toThrow(/reference-reused/);
    await expect(reused).rejects.toBeInstanceOf(MockRtgsConflict);
    await expect(adapter.move({ reference: 'CR-ADAPTER-2', type: 'reversal', account: 'giro.bri', amount: '200' })).rejects.toBeInstanceOf(MockRtgsConflict);
  });

  it('reads a refusal only from an answer that says for certain nothing was booked', async () => {
    const hours = (open: boolean) => rtgs.app.inject({ method: 'PUT', url: '/v1/service-hours', headers: rtgs.auth, payload: { open } });
    const debit = (reference: string, account: string, amount: string) => adapter.move({ reference, type: 'debit', account, amount });

    await expect(debit('CR-REFUSED-1', 'giro.bri', '9000000000000000000')).rejects.toBeInstanceOf(MockRtgsRefusal);
    await expect(debit('CR-REFUSED-2', 'giro.unknown', '100')).rejects.toBeInstanceOf(MockRtgsRefusal);
    await hours(false);
    await expect(debit('CR-REFUSED-3', 'giro.bri', '100')).rejects.toBeInstanceOf(MockRtgsRefusal);
    await hours(true);
  });

  it('takes every other answer, and none in time, as unknown: never as a refusal, nor as "never booked"', async () => {
    let status: number | null = 500;
    const gateway = createServer((_req, res) => {
      if (status) res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    const [rtgsBehind, detpBehind] = [mockRtgsAdapter(url, apiToken, 100), mockDetpAdapter(url, 'token', 100)];
    try {
      for (status of [401, 404, 408, 409, 429, 500, 503, null]) {
        for (const call of [() => rtgsBehind.move({ reference: 'CR-UNKNOWN', type: 'debit', account: 'giro.bri', amount: '100' }), () => rtgsBehind.find('debit', 'CR-UNKNOWN')]) {
          const err = await call().then(() => 'answered', (e: unknown) => e);
          expect(err, String(status)).toBeInstanceOf(Error);
          expect(err instanceof MockRtgsRefusal || err instanceof MockRtgsConflict, String(status)).toBe(false);
        }
      }
      const late = await detpBehind.auctions().catch((e: unknown) => e);
      expect(late).toMatchObject({ name: 'TimeoutError' });
      expect(late).not.toBeInstanceOf(MockDetpRefusal);
    } finally {
      gateway.closeAllConnections();
      gateway.close();
    }
  });

  it('verifies a confirmation against Mock RTGS, apart from the call that produced it', async () => {
    const confirmation = await adapter.move({ reference: 'CR-ADAPTER-3', type: 'debit', account: 'giro.mandiri', amount: '5000000' });

    expect(await adapter.verify(confirmation)).toBe(true);
    expect(await adapter.verify({ ...confirmation, amount: '50000000' })).toBe(false);
    expect(await adapter.verify({ ...confirmation, account: 'giro.bca' })).toBe(false);
    expect(await adapter.verify({ ...confirmation, confirmationId: '00000000-0000-4000-8000-000000000000' })).toBe(false);
    expect(await adapter.verify({ ...confirmation, reference: 'CR-NEVER-BOOKED' })).toBe(false);
  });

  it('fails when Mock RTGS refuses its token', async () => {
    const intruder = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, 'wrong-token');

    await expect(intruder.accounts()).rejects.toThrow(/401/);
  });
});

describe('Mock RTGS accounts and entries on the BI stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let supervisor: Session;
  beforeAll(async () => {
    stack = await startStack('bi', { mockRtgs: adapter });
    supervisor = await stack.signIn('bi.supervisor');
  });
  afterAll(() => stack.stop());

  it('shows BI roles every account balance, read through the adapter', async () => {
    for (const role of ['bi.operator', 'bi.approver', 'bi.supervisor']) {
      const session = await stack.signIn(role);
      const res = await stack.app.inject({ method: 'GET', url: '/v1/rtgs/accounts', cookies: session.cookies });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toContainEqual({ id: 'government.rkun', name: 'Rekening Kas Umum Negara', kind: 'government', balance: '100000000000000000' });
    }
  });

  it('shows BI roles the entries, in pages', async () => {
    await adapter.move({ reference: 'CR-ADAPTER-UI', type: 'debit', account: 'giro.bca', amount: '700' });

    const res = await stack.app.inject({ method: 'GET', url: '/v1/rtgs/entries?limit=100', cookies: supervisor.cookies });

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toContainEqual(
      expect.objectContaining({ reference: 'CR-ADAPTER-UI', type: 'debit', account: 'giro.bca', amount: '-700' }),
    );
  });

  it('refuses a BI role without a business duty here', async () => {
    const admin = await stack.signIn('bi.user-admin');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/rtgs/accounts', cookies: admin.cookies });

    expect(res.statusCode).toBe(403);
  });
});

describe('Mock RTGS on a bank stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bank', { mockRtgs: adapter });
  });
  afterAll(() => stack.stop());

  it('is refused: banks have no access to Mock RTGS, not even through their own backend', async () => {
    for (const role of ['bank.operator', 'bank.approver', 'bank.viewer']) {
      const session = await stack.signIn(role);
      for (const url of ['/v1/rtgs/accounts', '/v1/rtgs/entries']) {
        const res = await stack.app.inject({ method: 'GET', url, cookies: session.cookies });

        expect(res.statusCode).toBe(403);
      }
    }
  });
});
