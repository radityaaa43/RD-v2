import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockRtgs } from './stack.ts';

describe('Mock RTGS', () => {
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  beforeAll(async () => {
    rtgs = await startMockRtgs();
  });
  afterAll(() => rtgs.stop());

  const get = (url: string) => rtgs.app.inject({ method: 'GET', url, headers: rtgs.auth });
  const move = (payload: object) => rtgs.app.inject({ method: 'POST', url: '/v1/movements', headers: rtgs.auth, payload });
  const balance = async (id: string) => ((await get('/v1/accounts')).json() as { id: string; balance: string }[]).find((a) => a.id === id)!.balance;

  it('holds each Giro Account, the RD technical account, the Government and BI Monetary Operations accounts, seeded', async () => {
    const res = await get('/v1/accounts');

    expect(res.statusCode).toBe(200);
    // Raw ledger units (scale 4, spec §2.7): Rp1 = 10,000. Banks and Government hold Rp 10 T, the RD technical account nothing.
    expect(res.json()).toEqual([
      { id: 'bi.monetary-operations', name: 'BI Monetary Operations', kind: 'monetary-operations', balance: '100000000000000000' },
      { id: 'bi.rd.technical', name: 'BI RD technical account', kind: 'rd-technical', balance: '0' },
      { id: 'giro.bca', name: 'Bank BCA Giro Account', kind: 'giro', balance: '100000000000000000' },
      { id: 'giro.bri', name: 'Bank BRI Giro Account', kind: 'giro', balance: '100000000000000000' },
      { id: 'giro.mandiri', name: 'Bank Mandiri Giro Account', kind: 'giro', balance: '100000000000000000' },
      { id: 'government.rkun', name: 'Rekening Kas Umum Negara', kind: 'government', balance: '100000000000000000' },
    ]);
  });

  it('books nothing new outside service hours, and still answers a movement already booked', async () => {
    const hours = (open: boolean) => rtgs.app.inject({ method: 'PUT', url: '/v1/service-hours', headers: rtgs.auth, payload: { open } });
    const booked = { reference: 'CR-HOURS-1', type: 'debit', account: 'giro.bca', amount: '100' };
    const first = await move(booked);
    const before = await balance('giro.bca');
    expect((await hours(false)).json()).toEqual({ open: false });

    const refused = await move({ ...booked, reference: 'CR-HOURS-2' });
    const repeated = await move(booked);

    expect(refused.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:outside-service-hours' });
    expect(repeated.json()).toEqual(first.json());
    expect(await balance('giro.bca')).toBe(before);
    await hours(true);
    expect((await move({ ...booked, reference: 'CR-HOURS-2' })).statusCode).toBe(201);
    await move({ ...booked, type: 'credit', reference: 'CR-HOURS-3', amount: '200' });
  });

  it('refuses a caller without the API token: only BI backend holds it', async () => {
    const res = await rtgs.app.inject({ method: 'GET', url: '/v1/accounts', headers: { authorization: 'Bearer wrong' } });

    expect(res.statusCode).toBe(401);
  });

  it('debits a Giro Account and credits the RD technical account, keyed by the Conversion Reference', async () => {
    const before = await balance('giro.bri');

    const res = await move({ reference: 'CR-DEBIT-1', type: 'debit', account: 'giro.bri', amount: '2500000000' });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      confirmationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      reference: 'CR-DEBIT-1',
      type: 'debit',
      account: 'giro.bri',
      amount: '2500000000',
      confirmedAt: expect.any(String),
    });
    expect(BigInt(await balance('giro.bri'))).toBe(BigInt(before) - 2500000000n);
    expect(await balance('bi.rd.technical')).toBe('2500000000');
  });

  it('T30: a duplicate request with the same Conversion Reference has exactly one effect and returns the original result', async () => {
    const request = { reference: 'CR-T30', type: 'debit', account: 'giro.mandiri', amount: '1000000' };
    const giroBefore = await balance('giro.mandiri');
    const technicalBefore = await balance('bi.rd.technical');

    const first = await move(request);
    const replays = await Promise.all([move(request), move(request), move(request)]);

    expect(first.statusCode).toBe(201);
    for (const replay of replays) {
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(first.json());
    }
    expect(BigInt(await balance('giro.mandiri'))).toBe(BigInt(giroBefore) - 1000000n);
    expect(BigInt(await balance('bi.rd.technical'))).toBe(BigInt(technicalBefore) + 1000000n);
  });

  it('T30: concurrent first requests with the same Conversion Reference book once', async () => {
    const request = { reference: 'CR-T30-RACE', type: 'debit', account: 'giro.bca', amount: '500000' };
    const giroBefore = await balance('giro.bca');

    const results = await Promise.all(Array.from({ length: 5 }, () => move(request)));

    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.json().confirmationId)).size).toBe(1);
    expect(BigInt(await balance('giro.bca'))).toBe(BigInt(giroBefore) - 500000n);
  });

  it('refuses a Conversion Reference reused with a different account or amount, with no effect', async () => {
    await move({ reference: 'CR-REUSE', type: 'debit', account: 'giro.bri', amount: '1000000' });
    const bri = await balance('giro.bri');
    const mandiri = await balance('giro.mandiri');

    const otherAmount = await move({ reference: 'CR-REUSE', type: 'debit', account: 'giro.bri', amount: '2000000' });
    const otherAccount = await move({ reference: 'CR-REUSE', type: 'debit', account: 'giro.mandiri', amount: '1000000' });

    for (const res of [otherAmount, otherAccount]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:reference-reused' });
    }
    expect(await balance('giro.bri')).toBe(bri);
    expect(await balance('giro.mandiri')).toBe(mandiri);
  });

  it('credits a Giro Account from the RD technical account (RD Redemption), keyed by the Conversion Reference', async () => {
    await move({ reference: 'CR-FUND-FOR-CREDIT', type: 'debit', account: 'government.rkun', amount: '9000000' });
    const giro = await balance('giro.bca');
    const technical = await balance('bi.rd.technical');

    const res = await move({ reference: 'CR-REDEEM-1', type: 'credit', account: 'giro.bca', amount: '3000000' });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ reference: 'CR-REDEEM-1', type: 'credit', account: 'giro.bca', amount: '3000000' });
    expect(BigInt(await balance('giro.bca'))).toBe(BigInt(giro) + 3000000n);
    expect(BigInt(await balance('bi.rd.technical'))).toBe(BigInt(technical) - 3000000n);
  });

  it('reverses the debit of the same Conversion Reference once, and only with its account and amount', async () => {
    const debit = { reference: 'CR-COMPENSATE', type: 'debit', account: 'giro.bri', amount: '7000000' };
    const giroBefore = await balance('giro.bri');
    await move(debit);

    const mismatched = await move({ ...debit, type: 'reversal', amount: '6000000' });
    const reversal = await move({ ...debit, type: 'reversal' });
    const replay = await move({ ...debit, type: 'reversal' });

    expect(mismatched.statusCode).toBe(409);
    expect(mismatched.json()).toMatchObject({ type: 'urn:rd-v2:problem:reversal-mismatch' });
    expect(reversal.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(reversal.json());
    expect(await balance('giro.bri')).toBe(giroBefore);
  });

  it('refuses a reversal of a Conversion Reference that was never debited', async () => {
    const res = await move({ reference: 'CR-NEVER-DEBITED', type: 'reversal', account: 'giro.bri', amount: '100' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:reversal-mismatch' });
  });

  it('refuses an overdraft, an unknown account and a movement on the RD technical account itself, with no effect', async () => {
    const technical = await balance('bi.rd.technical');

    const overdraft = await move({ reference: 'CR-OVERDRAFT', type: 'credit', account: 'giro.bri', amount: `${BigInt(technical) + 100n}` });
    const unknown = await move({ reference: 'CR-UNKNOWN', type: 'debit', account: 'giro.nowhere', amount: '100' });
    const self = await move({ reference: 'CR-SELF', type: 'debit', account: 'bi.rd.technical', amount: '100' });

    expect(overdraft.statusCode).toBe(409);
    expect(overdraft.json()).toMatchObject({ type: 'urn:rd-v2:problem:insufficient-funds' });
    expect(unknown.statusCode).toBe(404);
    expect(self.statusCode).toBe(400);
    expect(await balance('bi.rd.technical')).toBe(technical);
    // A refused request books nothing, so its reference stays free for a legitimate attempt.
    expect((await move({ reference: 'CR-OVERDRAFT', type: 'credit', account: 'giro.bri', amount: '100' })).statusCode).toBe(201);
  });

  it('answers a confirmation by Conversion Reference and type, apart from the call that booked it', async () => {
    const booked = (await move({ reference: 'CR-LOOKUP', type: 'debit', account: 'giro.mandiri', amount: '4000000' })).json();

    const found = await get('/v1/movements/debit/CR-LOOKUP');
    const missing = await get('/v1/movements/credit/CR-LOOKUP');

    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual(booked);
    expect(missing.statusCode).toBe(404);
  });

  it('lists the entries of every movement with the balance after each, in pages', async () => {
    await move({ reference: 'CR-ENTRIES', type: 'debit', account: 'giro.bca', amount: '100' });

    const all: { reference: string; type: string; account: string; amount: string; balanceAfter: string }[] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`/v1/entries?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.statusCode).toBe(200);
      const page = res.json();
      expect(page.items.length).toBeLessThanOrEqual(3);
      all.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);

    const last = all.filter((e) => e.reference === 'CR-ENTRIES');
    expect(last).toEqual([
      { id: expect.any(String), at: expect.any(String), reference: 'CR-ENTRIES', type: 'debit', account: 'bi.rd.technical', amount: '100', balanceAfter: await balance('bi.rd.technical') },
      { id: expect.any(String), at: expect.any(String), reference: 'CR-ENTRIES', type: 'debit', account: 'giro.bca', amount: '-100', balanceAfter: await balance('giro.bca') },
    ]);
    expect(all.at(-1)).toEqual(last[1]);
  });
});
