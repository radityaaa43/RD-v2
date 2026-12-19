// RD Issuance, the happy path end to end (#79, spec §5.2, FR-03, AC-03.1) at S1: BI's and Bank BRI's backends with their
// peer listeners, the real Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD core hook.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rdInstance } from '../src/deployments.ts';
import { reserveMint } from '../src/mint-room.ts';
import { call } from './peer-stack.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import { scriptedPaladin } from './scripted-paladin.ts';

describe('RD Issuance between BI and Bank BRI', () => {
  let env: Awaited<ReturnType<typeof startIssuanceStacks>>;
  beforeAll(async () => {
    env = await startIssuanceStacks();
  });
  afterAll(async () => env?.stop());

  it('funds from the Giro Account, mints to the RD Settlement Wallet and answers after finality; the balance comes from the ledger', async () => {
    const giroBefore = await env.giro();
    const requestId = await env.requestIssuance('1000000000'); // Rp100,000

    expect(await env.atBri(requestId)).toMatchObject({ status: 'ISSUANCE_REQUESTED', wallet: 'bri.rd.settlement', amount: '1000000000', conversionReference: null });
    const sent = await env.bri.deliver();
    expect(sent.delivered).toHaveLength(1);
    expect(await env.bi.process()).toBe(1);

    const issued = await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(issued).toMatchObject({ organizationId: 'bri', wallet: 'bri.rd.settlement', amount: '1000000000', failure: null });
    expect(issued.history.map((h) => h.status)).toEqual(['ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED']);
    expect(issued.ledger).toMatchObject({ transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), blockNumber: expect.any(Number) });

    // The ledger already holds the RD; Bank BRI's conversion waits for BI's message, its balance does not.
    expect(await env.balance()).toEqual({ wallet: 'bri.rd.settlement', balance: '1000000000' });
    expect((await env.atBri(requestId))!.status).toBe('ISSUANCE_REQUESTED');

    // Mock RTGS debited the Giro Account under the Conversion Reference; the hook bound it to the Wallet and amount.
    expect(await env.mockRtgs.find('debit', issued.conversionReference!)).toMatchObject({ account: 'giro.bri', amount: '1000000000' });
    expect(await env.giro()).toBe(giroBefore - 1000000000n);
    expect(env.ledger.hooks.get(env.hook)!.references.get(issued.commitment!)).toMatchObject({
      wallet: env.ledger.addressOf('bri', 'bri.rd.settlement'),
      amount: '1000000000',
      status: 'USED',
    });
    expect(env.ledger.minters.get(env.hook)).toEqual([env.ledger.addressOf('bi', 'bi.rd.minter')]);

    expect((await env.bi.deliver()).delivered).toHaveLength(1);
    expect(await env.bri.process()).toBe(1);
    expect(await env.atBri(requestId)).toMatchObject({ status: 'ISSUED', conversionReference: issued.conversionReference });
    const status = await call(env.bi.url, env.briCreds, 'GET', `/v1/messages/${sent.delivered[0]}`);
    expect(status.body.status).toBe('SETTLEMENT_FINALIZED');
  });

  it('answers the same requestId with the same Conversion Reference and never accepts it with another Wallet or amount (AC-03.1)', async () => {
    const requestId = randomUUID();
    const request = { requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '500000000' };
    await env.sendRequest(request);
    await env.sendRequest(request);
    await env.sendRequest({ ...request, amount: '900000000' });
    expect(await env.bi.process()).toBe(3);

    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    const [only, ...others] = await env.atBi(requestId);
    expect(others).toEqual([]);
    expect(only).toMatchObject({ amount: '500000000', wallet: 'bri.rd.settlement' });
    expect(await env.mockRtgs.find('debit', only!.conversionReference!)).toMatchObject({ amount: '500000000' });
    // ACCEPTED with the same Conversion Reference for the duplicate, ISSUED for the request, REJECTED for its reuse.
    expect((await env.bi.deliver()).delivered).toHaveLength(3);
    expect(await env.bri.process()).toBe(3);
  });

  it('refuses a request whose Wallet is not the RD Settlement Wallet of the requesting bank: no debit, no mint', async () => {
    const requestId = randomUUID();
    env.biScript.submitted = [];
    await env.sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'mandiri.rd.settlement', amount: '500000000' });
    await env.bi.process();

    const refused = await env.biUntil(requestId, (c) => c.status === 'REJECTED');
    expect(refused.failure).toMatch(/wallet/);
    expect(refused.conversionReference).not.toBeNull();
    expect(await env.mockRtgs.find('debit', refused.conversionReference!)).toBeNull();
    expect(env.biScript.submitted).toEqual([]);
    expect((await env.bi.deliver()).delivered).toHaveLength(1);
    await env.bri.process();
  });

  it.each([
    ['above the per-issuance limit', { change: 'limits', limits: { totalCirculation: '100000000000000000', perIssuance: '400000000', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' } }, /issuance limit/],
    ['while RD is paused', { change: 'pause', paused: true }, /paused/],
    ['while the market is closed', { change: 'market', open: false }, /market/],
    ['to a frozen Wallet', { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true }, /frozen/],
  ])('refuses a request %s before any debit (BI policy pre-check)', async (_, change, reason) => {
    const policyAdmin = await env.bi.stack.signIn('bi.policy-admin');
    const setPolicy = async (payload: object) => expect(await approvedRdPolicyChange(env.bi.stack.app, policyAdmin, env.biApprover, payload)).not.toBeNull();
    await setPolicy(change);
    try {
      const requestId = randomUUID();
      env.biScript.submitted = [];
      await env.sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '500000000' });
      await env.bi.process();

      const refused = await env.biUntil(requestId, (c) => c.status === 'REJECTED');
      expect(refused.failure).toMatch(reason);
      expect(await env.mockRtgs.find('debit', refused.conversionReference!)).toBeNull();
      expect(env.biScript.submitted).toEqual([]);
      expect((await env.bi.deliver()).delivered).toHaveLength(1);
      await env.bri.process();
    } finally {
      const undo = {
        limits: { limits: { ...(change as { limits?: object }).limits, perIssuance: '0' } },
        pause: { paused: false },
        market: { open: true },
        freeze: { frozen: false },
      }[change.change];
      await setPolicy({ ...change, ...undo });
    }
  });

  it('refuses an amount that is not whole sen at the bank', async () => {
    const res = await env.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...env.briOperator, payload: { operation: 'rd.issuance', payload: { amount: '150' } } });

    expect(res.statusCode).toBe(400);
  });

  const setLimits = async (limits: object) =>
    expect(
      await approvedRdPolicyChange(env.bi.stack.app, await env.bi.stack.signIn('bi.policy-admin'), env.biApprover, {
        change: 'limits',
        limits: { totalCirculation: '0', perIssuance: '0', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0', ...limits },
      }),
    ).not.toBeNull();
  const circulating = () => [...env.ledger.balances.get(env.noto)!.values()].reduce((a, b) => a + b, 0n);
  const requestTwo = async () => {
    const ids = [randomUUID(), randomUUID()];
    for (const requestId of ids) await env.sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '500000000' });
    return ids;
  };

  it.each([
    ['the limit on RD in circulation', 'totalCirculation', /limit on RD in circulation/],
    ["the Wallet's maximum balance", 'maximumBalance', /maximum balance/],
  ])('debits only one of two requests at once that together pass %s, counting a debit whose mint has not landed', async (_, limit, reason) => {
    const held = limit === 'totalCirculation' ? circulating() : BigInt((await env.balance()).balance);
    await setLimits({ [limit]: String(held + 900_000_000n) });
    env.biScript.queue = 'mintNoto';
    const giroBefore = await env.giro();
    try {
      const ids = await requestTwo();
      await env.bi.process();

      const ended = await Promise.all(ids.map((id) => env.biUntil(id, (c) => c.status === 'MINT_PENDING' || c.status === 'REJECTED')));
      expect(ended.map((c) => c.status).sort()).toEqual(['MINT_PENDING', 'REJECTED']);
      expect(ended.find((c) => c.status === 'REJECTED')!.failure).toMatch(reason);
      expect(await env.giro()).toBe(giroBefore - 500_000_000n);

      env.biScript.queue = undefined;
      env.ledger.flush();
      await env.biUntil(ended.find((c) => c.status === 'MINT_PENDING')!.requestId, (c) => c.status === 'ISSUED');
    } finally {
      env.biScript.queue = undefined;
      await setLimits({ totalCirculation: '100000000000000000' });
      await env.bi.deliver();
      await env.bri.process();
    }
  });

  it('checks one mint at a time, across every replica', async () => {
    const rd = (await rdInstance(env.bi.stack.pool))!;
    let running = 0;
    const overlaps: number[] = [];
    const reserve = async () => {
      overlaps.push(++running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
    };
    const mint = { organizationId: 'bri', wallet: 'bri.rd.settlement', amount: '100', perIssuance: true };

    await Promise.all([1, 2, 3].map(() => reserveMint(env.bi.stack.pool, scriptedPaladin(env.biScript, env.ledger), rd, mint, reserve)));

    expect(overlaps).toEqual([1, 1, 1]);
  });

  it('mints nothing when Mock RTGS refuses the funding, and reports the refusal to the bank', async () => {
    await setLimits({});
    env.biScript.submitted = [];
    const requestId = await env.requestIssuance('200000000000000000'); // more than the Giro Account holds
    await env.bri.deliver();
    await env.bi.process();

    const refused = await env.biUntil(requestId, (c) => c.status === 'REJECTED');
    expect(refused.failure).toMatch(/insufficient funds/i);
    expect(refused.attempt).toMatchObject({ status: 'FAILED' });
    expect(await env.mockRtgs.find('debit', refused.conversionReference!)).toBeNull();
    expect(env.biScript.submitted).toEqual([]);
    expect((await env.bi.deliver()).delivered).toHaveLength(1);
    await env.bri.process();
    expect(await env.atBri(requestId)).toMatchObject({ status: 'REJECTED', failure: refused.failure });
    await setLimits({ totalCirculation: '100000000000000000' });
  });

  it('takes no receipt as finality; after a node outage the listener reconnects and recovers the event it missed', async () => {
    env.ledger.indexing = false; // the mint lands, but no confirmed block shows its event yet
    const requestId = await env.requestIssuance('300000000');
    await env.bri.deliver();
    await env.bi.process();

    await until(async () => env.biScript.submitted!.filter((m) => m === 'mintNoto').length, (n) => n > 0);
    await new Promise((r) => setTimeout(r, 200));
    expect((await env.atBi(requestId))[0]).toMatchObject({ status: 'MINT_PENDING', ledger: null });

    env.biScript.down = true;
    await new Promise((r) => setTimeout(r, 100));
    env.ledger.indexing = true; // the event is indexed while BI's listener cannot reach its node
    await new Promise((r) => setTimeout(r, 100));
    env.biScript.down = false;

    expect(await env.biUntil(requestId, (c) => c.status === 'ISSUED')).toMatchObject({ amount: '300000000' });
    await new Promise((r) => setTimeout(r, 200)); // further polls re-read the same event: it has no second effect
    expect((await env.bi.deliver()).delivered).toHaveLength(1);
  });
});
