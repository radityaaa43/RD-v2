// RD Issuance, the happy path end to end (#79, spec §5.2, FR-03, AC-03.1) at S1: BI's and Bank BRI's backends with their
// peer listeners, the real Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD core hook.
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { call, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};

type PeerStack = Awaited<ReturnType<typeof startPeerStack>>;

interface Conversion {
  requestId: string;
  organizationId: string;
  wallet: string;
  amount: string;
  conversionReference: string | null;
  commitment: string | null;
  status: string;
  history: { status: string; at: string }[];
  ledger: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 300 && !done(value); i++) {
    await new Promise((r) => setTimeout(r, 10));
    value = await read();
  }
  if (!done(value)) throw new Error(`never reached the expected state; last ${JSON.stringify(value)}`);
  return value;
}

describe('RD Issuance between BI and Bank BRI', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const ledger = new ScriptedLedger();
  const biScript: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let mockRtgs: MockRtgsAdapter;
  let bi: PeerStack;
  let bri: PeerStack;
  let biOperator: Session;
  let briOperator: Session;
  let briApprover: Session;
  let hook: string;

  beforeAll(async () => {
    const biPaladin = scriptedPaladin(biScript, ledger);
    const registry = (await biPaladin.deployAssetRegistry('bootstrap-registry', 'bi.asset.registrar')).contractAddress!;
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    const polling = { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20 };
    [bi, bri] = await Promise.all([
      startPeerStack('bi', biCreds, { paladin: biPaladin, ipfs: scriptedIpfs(), mockRtgs }, polling),
      startPeerStack('bank', briCreds, { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, ledger) }, polling),
    ]);
    bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    [biOperator, briOperator, briApprover] = await Promise.all([bi.stack.signIn('bi.operator'), bri.stack.signIn('bank.operator'), bri.stack.signIn('bank.approver')]);

    // RD is deployed and active before any issuance (spec §5.1).
    const biApprover = await bi.stack.signIn('bi.approver');
    const { id } = (await bi.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...biOperator, payload: { terms: rdTerms } })).json();
    await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...biOperator });
    await bi.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...biApprover });
    const instance = await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE',
    );
    hook = instance.hook;
    // Bank BRI knows RD only from AssetRegistry.
    await until(
      async () => (await bri.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: briOperator.cookies })).json().items,
      (items: { status: string }[]) => items.some((i) => i.status === 'ACTIVE'),
    );
  });
  afterAll(async () => {
    // BI first: Mock RTGS waits for BI's open requests before it closes.
    await Promise.all([bi?.stop(), bri?.stop()]);
    await rtgs?.stop();
  });

  const conversions = async (stack: PeerStack, session: Session) =>
    (await stack.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=100', cookies: session.cookies })).json().items as Conversion[];
  const atBi = async (requestId: string) => (await conversions(bi, biOperator)).filter((c) => c.requestId === requestId);
  const atBri = async (requestId: string) => (await conversions(bri, briOperator)).find((c) => c.requestId === requestId);
  const balance = async () => (await bri.stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: briOperator.cookies })).json();
  const biUntil = async (requestId: string, done: (c: Conversion) => boolean) => (await until(() => atBi(requestId), (cs) => !!cs[0] && done(cs[0])))[0]!;

  /** A Bank Operator requests RD Issuance and a Bank Approver approves it; returns the requestId. */
  const requestIssuance = async (amount: string) => {
    const made = await bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount } } });
    expect(made.statusCode).toBe(201);
    const approved = await bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
    expect(approved.statusCode).toBe(200);
    return made.json().id as string;
  };
  /** A conversion.request from Bank BRI straight to BI's peer listener. */
  const sendRequest = async (payload: Record<string, unknown>) => {
    const res = await call(bi.url, briCreds, 'POST', '/v1/messages', signed(briCreds, 'bi', { messageType: 'conversion.request', payload }));
    expect(res.status).toBe(202);
  };
  const giro = async () => BigInt((await mockRtgs.accounts()).find((a) => a.id === 'giro.bri')!.balance);

  it('funds from the Giro Account, mints to the RD Settlement Wallet and answers after finality; the balance comes from the ledger', async () => {
    const giroBefore = await giro();
    const requestId = await requestIssuance('1000000000'); // Rp100,000

    expect(await atBri(requestId)).toMatchObject({ status: 'ISSUANCE_REQUESTED', wallet: 'bri.rd.settlement', amount: '1000000000', conversionReference: null });
    const sent = await bri.deliver();
    expect(sent.delivered).toHaveLength(1);
    expect(await bi.process()).toBe(1);

    const issued = await biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(issued).toMatchObject({ organizationId: 'bri', wallet: 'bri.rd.settlement', amount: '1000000000', failure: null });
    expect(issued.history.map((h) => h.status)).toEqual(['ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED']);
    expect(issued.ledger).toMatchObject({ transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), blockNumber: expect.any(Number) });

    // The ledger already holds the RD; Bank BRI's conversion waits for BI's message, its balance does not.
    expect(await balance()).toEqual({ wallet: 'bri.rd.settlement', balance: '1000000000' });
    expect((await atBri(requestId))!.status).toBe('ISSUANCE_REQUESTED');

    // Mock RTGS debited the Giro Account under the Conversion Reference; the hook bound it to the Wallet and amount.
    expect(await mockRtgs.find('debit', issued.conversionReference!)).toMatchObject({ account: 'giro.bri', amount: '1000000000' });
    expect(await giro()).toBe(giroBefore - 1000000000n);
    expect(ledger.hooks.get(hook)!.references.get(issued.commitment!)).toMatchObject({
      wallet: ledger.addressOf('bri', 'bri.rd.settlement'),
      amount: '1000000000',
      status: 'USED',
    });
    expect(ledger.minters.get(hook)).toEqual([ledger.addressOf('bi', 'bi.rd.minter')]);

    expect((await bi.deliver()).delivered).toHaveLength(1);
    expect(await bri.process()).toBe(1);
    expect(await atBri(requestId)).toMatchObject({ status: 'ISSUED', conversionReference: issued.conversionReference });
    const status = await call(bi.url, briCreds, 'GET', `/v1/messages/${sent.delivered[0]}`);
    expect(status.body.status).toBe('SETTLEMENT_FINALIZED');
  });

  it('answers the same requestId with the same Conversion Reference and never accepts it with another Wallet or amount (AC-03.1)', async () => {
    const requestId = randomUUID();
    const request = { requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '500000000' };
    await sendRequest(request);
    await sendRequest(request);
    await sendRequest({ ...request, amount: '900000000' });
    expect(await bi.process()).toBe(3);

    await biUntil(requestId, (c) => c.status === 'ISSUED');
    const [only, ...others] = await atBi(requestId);
    expect(others).toEqual([]);
    expect(only).toMatchObject({ amount: '500000000', wallet: 'bri.rd.settlement' });
    expect(await mockRtgs.find('debit', only!.conversionReference!)).toMatchObject({ amount: '500000000' });
    expect((await bi.deliver()).delivered).toHaveLength(2); // ISSUED for the request, REJECTED for its reuse
    expect(await bri.process()).toBe(2);
  });

  it('refuses a request whose Wallet is not the RD Settlement Wallet of the requesting bank: no debit, no mint', async () => {
    const requestId = randomUUID();
    biScript.submitted = [];
    await sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'mandiri.rd.settlement', amount: '500000000' });
    await bi.process();

    const refused = await biUntil(requestId, (c) => c.status === 'REJECTED');
    expect(refused.failure).toMatch(/wallet/);
    expect(refused.conversionReference).not.toBeNull();
    expect(await mockRtgs.find('debit', refused.conversionReference!)).toBeNull();
    expect(biScript.submitted).toEqual([]);
    expect((await bi.deliver()).delivered).toHaveLength(1);
    await bri.process();
  });

  it.each([
    ['above the per-issuance limit', { change: 'limits', limits: { totalCirculation: '100000000000000000', perIssuance: '400000000', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' } }, /issuance limit/],
    ['while RD is paused', { change: 'pause', paused: true }, /paused/],
    ['while the market is closed', { change: 'market', open: false }, /market/],
    ['to a frozen Wallet', { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true }, /frozen/],
  ])('refuses a request %s before any debit (BI policy pre-check)', async (_, change, reason) => {
    const policyAdmin = await bi.stack.signIn('bi.policy-admin');
    const setPolicy = async (payload: object) =>
      expect((await bi.stack.app.inject({ method: 'POST', url: '/v1/rd/policy/changes', ...policyAdmin, payload })).statusCode).toBe(201);
    await setPolicy(change);
    try {
      const requestId = randomUUID();
      biScript.submitted = [];
      await sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '500000000' });
      await bi.process();

      const refused = await biUntil(requestId, (c) => c.status === 'REJECTED');
      expect(refused.failure).toMatch(reason);
      expect(await mockRtgs.find('debit', refused.conversionReference!)).toBeNull();
      expect(biScript.submitted).toEqual([]);
      expect((await bi.deliver()).delivered).toHaveLength(1);
      await bri.process();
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
    const res = await bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount: '150' } } });

    expect(res.statusCode).toBe(400);
  });

  it('mints nothing while Mock RTGS has not confirmed the funding', async () => {
    biScript.submitted = [];
    const requestId = await requestIssuance('200000000000000000'); // more than the Giro Account holds
    await bri.deliver();
    await bi.process();

    const waiting = await biUntil(requestId, (c) => c.failure !== null);
    expect(waiting).toMatchObject({ status: 'FUNDING_PENDING' });
    expect(waiting.failure).toMatch(/insufficient-funds/);
    expect(biScript.submitted).toEqual([]);
  });

  it('takes no receipt as finality; after a node outage the listener reconnects and recovers the event it missed', async () => {
    ledger.indexing = false; // the mint lands, but no confirmed block shows its event yet
    const requestId = await requestIssuance('300000000');
    await bri.deliver();
    await bi.process();

    await until(async () => biScript.submitted!.filter((m) => m === 'mintNoto').length, (n) => n > 0);
    await new Promise((r) => setTimeout(r, 200));
    expect((await atBi(requestId))[0]).toMatchObject({ status: 'MINT_PENDING', ledger: null });

    biScript.down = true;
    await new Promise((r) => setTimeout(r, 100));
    ledger.indexing = true; // the event is indexed while BI's listener cannot reach its node
    await new Promise((r) => setTimeout(r, 100));
    biScript.down = false;

    expect(await biUntil(requestId, (c) => c.status === 'ISSUED')).toMatchObject({ amount: '300000000' });
    await new Promise((r) => setTimeout(r, 200)); // further polls re-read the same event: it has no second effect
    expect((await bi.deliver()).delivered).toHaveLength(1);
  });
});
