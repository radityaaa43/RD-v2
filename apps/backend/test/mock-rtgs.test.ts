import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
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

    await expect(adapter.move({ reference: 'CR-ADAPTER-2', type: 'debit', account: 'giro.bri', amount: '200' })).rejects.toThrow(
      /reference-reused/,
    );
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
