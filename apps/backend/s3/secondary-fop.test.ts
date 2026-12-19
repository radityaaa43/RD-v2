// S3 (spec §11.2): Secondary FoP settlement on the devnet (#96, spec §5.7, §5.8 agreement, FR-08, AC-08.1, AC-09.1, T17-B,
// T20 FoP part). Bank BRI (seller) and Bank Mandiri (buyer) run their backends on their own Paladin nodes and agree the trade
// by signed Business Messages over mTLS; BI's backend, on BI's node, only serves the Business Calendar and sees the ledger.
// The seller's backend makes one Noto transfer between the DFABI Holding Wallets; on BI's notary the DFABI core hook calls
// the public settlement guard on Besu time in the same transaction. Bank BCA is no party: its node holds none of the states.
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rdSigningIdentities } from '../src/deployments.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { clock, credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import type { OrganizationConfig } from '../src/config.ts';
import { DENOMINATION, deploySettlementFixture } from './settlement-fixture.ts';
import { distribute, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const minutes = (n: number) => n * 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
const NOMINAL = DENOMINATION / 10_000n; // Rp1,000,000 per Denomination, in rupiah
const bank = (id: string, name: string): OrganizationConfig => ({
  id,
  name,
  role: 'bank',
  wallets: [
    { id: `${id}.rd.settlement`, function: 'rd.settlement', signingIdentity: `${id}.rd.settlement` },
    { id: `${id}.dfabi.holding`, function: 'dfabi.holding', signingIdentity: `${id}.dfabi.holding` },
  ],
});

interface Trade {
  tradeId: string;
  version: number;
  status: string;
  commitment: string;
  history: { status: string }[];
  acceptance: { version: number; commitment: string } | null;
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('Secondary FoP between Bank BRI and Bank Mandiri on their own devnet nodes', () => {
  const [biCreds, briCreds, mandiriCreds, bcaCreds] = [credentials('bi'), credentials('bri'), credentials('mandiri'), credentials('bca')] as const;
  const biPaladin = paladinAdapter(nodeOf('bi').paladinUrl);
  const briPaladin = paladinAdapter(nodeOf('bri').paladinUrl);
  const mandiriPaladin = paladinAdapter(nodeOf('mandiri').paladinUrl);
  const outsider = paladinAdapter(nodeOf('bca').paladinUrl);
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  let seriesCode: string;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let mandiriStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briOperator: Session;
  let briApprover: Session;
  let mandiriOperator: Session;
  let mandiriApprover: Session;
  let supervisor: Session;
  const evidence: Record<string, unknown> = {};
  const peers = () => [biStack, briStack, mandiriStack];

  async function exchange() {
    for (const p of peers()) await p.deliver();
    for (const p of peers()) await p.process();
  }
  const trade = async (stack: typeof briStack, session: Session, tradeId: string) =>
    ((await stack.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: session.cookies })).json() as Trade[]).find((t) => t.tradeId === tradeId);
  const both = (tradeId: string, done: (bri?: Trade, mandiri?: Trade) => boolean, timeoutMs?: number) =>
    until(
      async () => {
        await exchange();
        return { bri: await trade(briStack, briOperator, tradeId), mandiri: await trade(mandiriStack, mandiriOperator, tradeId) };
      },
      (s) => done(s.bri, s.mandiri),
      timeoutMs,
    );
  const instruct = async (stack: typeof briStack, maker: Session, checker: Session, operation: string, payload: object) => {
    const made = await stack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...maker, payload: { operation, payload } });
    expect(made.statusCode, made.body).toBe(201);
    const approved = await stack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...checker });
    expect(approved.statusCode, approved.body).toBe(200);
    return made.json().id as string;
  };

  /** Bank BRI proposes `denominations` of the Series FoP to Bank Mandiri, Bank Mandiri accepts; returns both sides at the end. */
  async function agreeAndSettle(denominations: bigint, end: string[]) {
    const tradeId = await instruct(briStack, briOperator, briApprover, 'trade.proposal', {
      buyer: 'mandiri',
      seriesCode,
      settlementMode: 'FOP',
      nominal: (denominations * NOMINAL).toString(),
      settlementDate: '2027-01-08',
      deadline: new Date(Date.now() + minutes(30)).toISOString(),
    });
    const proposed = await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    expect(proposed.mandiri!.commitment).toBe(proposed.bri!.commitment);
    await instruct(mandiriStack, mandiriOperator, mandiriApprover, 'trade.acceptance', { tradeId, version: 1 });
    return both(tradeId, (a, b) => end.includes(a?.status ?? '') && (a!.status !== 'SETTLED' || b?.status === 'SETTLED'), minutes(5));
  }

  const holding = async (adapter: typeof briPaladin, org: string) => BigInt(await adapter.notoBalance(f.srbi.noto, `${org}.dfabi.holding`));
  const metadata = (m: { tradingCutoff?: number; freezeWindowStart?: number; freezeWindowEnd?: number }) =>
    biPaladin.updateRegistryMetadata(`${run}/fop/metadata/${Date.now()}`, f.registry, rdSigningIdentities.registrar, f.srbi.instanceId, {
      tradingCutoff: 0,
      maturityDate: 0,
      freezeWindowStart: 0,
      freezeWindowEnd: 0,
      paused: false,
      ...m,
    });

  beforeAll(async () => {
    f = await deploySettlementFixture(paladinOf('bi'), paladinOf('bri'));
    seriesCode = `SRBI-${run}`;
    // BI's policy: Bank Mandiri's DFABI Holding Wallet eligible, the market open; Bank BRI holds 10 Denominations, as after
    // its Primary Award.
    const mandiriHolding = await paladinOf('mandiri').getVerifiers('mandiri.dfabi.holding')[0]!.address();
    await f.srbiPolicy('setEligible', { wallet: mandiriHolding, eligible_: true });
    await f.srbiPolicy('setMarketOpen', { open: true });
    const srbi = { noto: f.srbi.noto, hook: f.srbi.hook, group: { id: f.srbi.group.group.id, address: f.srbi.group.address } };
    await distribute(biPaladin, `${run}/fop/seed`, srbi, 'bri.dfabi.holding@bri', (10n * DENOMINATION).toString());

    const config = { assetRegistryAddress: f.registry, settlementGuardAddress: f.guard, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack, mandiriStack] = await Promise.all([
      startPeerStack('bi', biCreds, { paladin: biPaladin }, config),
      startPeerStack('bank', briCreds, { paladin: briPaladin }, config),
      startPeerStack('bank', mandiriCreds, { paladin: mandiriPaladin }, { ...config, organization: bank('mandiri', 'Bank Mandiri') }),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url), peerEntry(mandiriCreds, mandiriStack.url), peerEntry(bcaCreds, 'https://127.0.0.1:1')]);
    await briStack.reloadPeers([peerEntry(biCreds, biStack.url), peerEntry(mandiriCreds, mandiriStack.url)]);
    await mandiriStack.reloadPeers([peerEntry(biCreds, biStack.url), peerEntry(briCreds, briStack.url)]);
    // BI's Business Calendar version 1, as Bank BRI received it; Bank Mandiri fetches it from BI when it needs it.
    for (const s of [biStack, briStack]) await s.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    [briOperator, briApprover, mandiriOperator, mandiriApprover, supervisor] = await Promise.all([
      briStack.stack.signIn('bank.operator'),
      briStack.stack.signIn('bank.approver'),
      mandiriStack.stack.signIn('bank.operator'),
      mandiriStack.stack.signIn('bank.approver'),
      biStack.stack.signIn('bi.supervisor'),
    ]);
    for (const [s, session] of [[briStack, briOperator], [mandiriStack, mandiriOperator]] as const) {
      await until(
        async () => (await s.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items,
        (items: { seriesCode: string; status: string }[]) => items?.some((i) => i.seriesCode === seriesCode && i.status === 'ACTIVE'),
        minutes(3),
      );
    }
    await until(() => holding(briPaladin, 'bri'), (b) => b === 10n * DENOMINATION, minutes(2));
  }, minutes(25));

  afterAll(async () => {
    clock.offsetMs = 0;
    saveEvidence('secondary-fop', evidence);
    await Promise.all(peers().map((p) => p?.stop()));
  });

  test('a FoP trade agreed bank to bank settles in one transfer bri.dfabi.holding → mandiri.dfabi.holding (AC-08.1, AC-09.1 at S3)', async () => {
    const { bri, mandiri } = await agreeAndSettle(2n, ['SETTLED', 'FAILED', 'EXPIRED']);
    expect(bri).toMatchObject({ status: 'SETTLED', failure: null, acceptance: { version: 1, commitment: bri!.commitment } });
    expect(bri!.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED', 'SETTLED']);
    expect(mandiri).toMatchObject({ status: 'SETTLED', ledger: bri!.ledger });

    // Canonical state on each party's own node: Rp2 m left Bank BRI's holding for Bank Mandiri's.
    expect(await holding(briPaladin, 'bri')).toBe(8n * DENOMINATION);
    expect(await holding(mandiriPaladin, 'mandiri')).toBe(2n * DENOMINATION);
    // No atom and no RD leg: the transaction holds the one Noto transfer, no lock.
    const receipt = await biPaladin.notoTransfers(f.srbi.noto, bri!.ledger!.blockNumber);
    expect(receipt.filter((t) => t.transactionHash === bri!.ledger!.transactionHash)).toHaveLength(1);
    expect(await biPaladin.notoLockEvents(f.srbi.noto, bri!.ledger!.blockNumber)).toEqual([]);

    // A third bank is no party: its node holds none of the trade's states. BI's backend took no negotiation message.
    expect(await outsider.notoSupply(f.srbi.noto)).toEqual({ total: '0', balances: {} });
    expect((await biStack.stack.pool.query("SELECT 1 FROM inbox_message WHERE message_type LIKE 'trade.%'")).rowCount).toBe(0);
    // BI's notary node sees what reached the ledger (supervisory view, #107): Series, both wallets and the amount, never the terms.
    const seen = (await biStack.stack.app.inject({ method: 'GET', url: '/v1/supervision/ledger', cookies: supervisor.cookies })).json();
    expect(seen.movements).toContainEqual(
      expect.objectContaining({
        seriesCode,
        transactionHash: bri!.ledger!.transactionHash,
        kind: 'transfer',
        from: expect.objectContaining({ organizationId: 'bri', wallet: 'bri.dfabi.holding' }),
        to: expect.objectContaining({ organizationId: 'mandiri', wallet: 'mandiri.dfabi.holding' }),
        amount: (2n * DENOMINATION).toString(),
      }),
    );
    evidence.settled = { bri, mandiri, movements: seen.movements.filter((m: { transactionHash: string }) => m.transactionHash === bri!.ledger!.transactionHash) };
  }, minutes(10));

  test('T17-B: past the Series tradingCutoff, with the Series still ACTIVE, the DFABI hook and the settlement guard revert the transfer', async () => {
    const now = Math.floor(Date.now() / 1000);
    await metadata({ tradingCutoff: now - 60 });
    try {
      const { bri } = await agreeAndSettle(1n, ['SETTLED', 'FAILED', 'EXPIRED']);
      expect(bri).toMatchObject({ status: 'FAILED' });
      expect(bri!.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'FAILED']);
      // Paladin reports the guard's custom error by selector, TradingCutoffPassed() is 0x33d29c8c; the failure names it (#97).
      expect(bri!.failure).toContain(`${keccakText('TradingCutoffPassed()').slice(0, 10)} (TradingCutoffPassed)`);
      expect(await holding(mandiriPaladin, 'mandiri')).toBe(2n * DENOMINATION);
      evidence.cutoff = bri;
    } finally {
      await metadata({});
    }
  }, minutes(10));

  test('T20 (FoP part): inside an AssetRegistry freeze window the transfer reverts', async () => {
    const now = Math.floor(Date.now() / 1000);
    await metadata({ freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 });
    try {
      const { bri } = await agreeAndSettle(1n, ['SETTLED', 'FAILED', 'EXPIRED']);
      expect(bri).toMatchObject({ status: 'FAILED' });
      expect(bri!.failure).toContain(`${keccakText('InsideFreezeWindow()').slice(0, 10)} (InsideFreezeWindow)`);
      expect(await holding(mandiriPaladin, 'mandiri')).toBe(2n * DENOMINATION);
      evidence.freeze = bri;
    } finally {
      await metadata({});
    }
  }, minutes(10));
});
