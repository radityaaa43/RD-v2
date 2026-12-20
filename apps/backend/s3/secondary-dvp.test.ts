// S3 (spec §11.2): Secondary DvP settlement on the devnet (#97, spec §5.8, §4.5, §4.6, FR-09, AC-09.1 to AC-09.3, T15
// secondary direction, T20 atom part). An SBN Series deployed through BI's saga, its Terms Manifest and BDT document on the
// private IPFS swarm; BI's Policy Administrator opens its market and makes both banks' DFABI Holding Wallets eligible,
// each change checked by a BI Approver (#96 gap 1). Bank Mandiri (seller) and Bank BRI (buyer) run their backends on their
// own Paladin, Besu and IPFS nodes, read the Series terms from their own IPFS node, agree the same Settlement Amount by
// signed Business Messages, and settle in one RestrictedAtom the seller creates and each verifies on its own nodes before
// it delegates. Bank BCA is no party: its node holds none of the states.
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import type { OrganizationConfig } from '../src/config.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter, type RegistryMetadata } from '../src/paladin.ts';
import { credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { AWARD_CASH, issue, type LedgerInstance, mintRd, nodeOf, onLedger, runId as run, saveEvidence } from './devnet.ts';
import { calendar, deployInstance, deploySettlementFixture } from './settlement-fixture.ts';

const minutes = (n: number) => n * 60_000;
const sbnTerms = { name: `SBN DvP ${run}`, tokenSymbol: 'SBNDVP', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };
/** The SBN Denomination, Rp1,000,000, at ledger scale 4. */
const DENOMINATION = 10_000_000_000n;
const NOMINAL = 10_000_000n; // Rp10 m, in rupiah
// Settlement 2027-03-15 at 99.25: Rp9,925,000 principal plus accrued interest 10 m × 3.25% × 59/181 = Rp105,939.2265…,
// in whole sen Rp105,939.23 (spec §5.8; worked as test/trade-pricing.test.ts does for Rp1 bn).
const ACCRUED = '1059392300';
const AMOUNT = '100309392300';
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
  status: string;
  commitment: string;
  history: { status: string }[];
  cleanPrice: string | null;
  accruedInterest: string | null;
  settlementAmount: string | null;
  failure: string | null;
  atom: string | null;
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

describe('Secondary DvP between Bank Mandiri and Bank BRI on their own devnet nodes', () => {
  const [briCreds, mandiriCreds, bcaCreds] = [credentials('bri'), credentials('mandiri'), credentials('bca')] as const;
  const [bri, mandiri] = [nodeOf('bri'), nodeOf('mandiri')];
  const biPaladin = paladinAdapter(nodeOf('bi').paladinUrl);
  const briPaladin = paladinAdapter(bri.paladinUrl);
  const mandiriPaladin = paladinAdapter(mandiri.paladinUrl);
  const outsider = paladinAdapter(nodeOf('bca').paladinUrl);
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  let sbn: LedgerInstance & { seriesCode: string; metadata: RegistryMetadata };
  let biStack: Awaited<ReturnType<typeof deploySettlementFixture>>['biStack'];
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let mandiriStack: Awaited<ReturnType<typeof startPeerStack>>;
  let biOperator: Session;
  let biApprover: Session;
  let policyAdmin: Session;
  let briOperator: Session;
  let briApprover: Session;
  let mandiriOperator: Session;
  let mandiriApprover: Session;
  const evidence: Record<string, unknown> = {};
  const peers = () => [biStack, briStack, mandiriStack];

  async function exchange() {
    for (const p of peers()) await p.deliver();
    for (const p of peers()) await p.process();
  }
  const trade = async (stack: typeof briStack, session: Session, tradeId: string) =>
    ((await stack.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: session.cookies })).json() as Trade[]).find((t) => t.tradeId === tradeId);
  const both = (tradeId: string, done: (seller?: Trade, buyer?: Trade) => boolean, timeoutMs?: number) =>
    until(
      async () => {
        await exchange();
        return { seller: await trade(mandiriStack, mandiriOperator, tradeId), buyer: await trade(briStack, briOperator, tradeId) };
      },
      (s) => done(s.seller, s.buyer),
      timeoutMs,
    );
  const post = (stack: typeof briStack, url: string, session: Session, payload?: object) => stack.stack.app.inject({ method: 'POST', url, ...session, payload });
  const instruct = async (stack: typeof briStack, maker: Session, checker: Session, operation: string, payload: object) => {
    const made = await post(stack, '/v1/instructions', maker, { operation, payload });
    expect(made.statusCode, made.body).toBe(201);
    const approved = await post(stack, `/v1/instructions/${made.json().id}/approve`, checker);
    expect(approved.statusCode, approved.body).toBe(200);
    return made.json().id as string;
  };
  /** Bank Mandiri proposes Rp10 m of the SBN Series DvP to Bank BRI at 99.25 and Bank BRI accepts; returns the trade id. */
  async function agree() {
    const tradeId = await instruct(mandiriStack, mandiriOperator, mandiriApprover, 'trade.proposal', {
      buyer: 'bri',
      seriesCode: sbn.seriesCode,
      settlementMode: 'DVP',
      nominal: NOMINAL.toString(),
      cleanPrice: '99.25',
      settlementDate: '2027-03-15',
      deadline: new Date(Date.now() + minutes(30)).toISOString(),
    });
    const proposed = await both(tradeId, (s, b) => b?.status === 'PROPOSED');
    expect(proposed.buyer).toMatchObject({ commitment: proposed.seller!.commitment, accruedInterest: ACCRUED, settlementAmount: AMOUNT });
    await instruct(briStack, briOperator, briApprover, 'trade.acceptance', { tradeId, version: 1 });
    return tradeId;
  }
  const dfabi = async (adapter: typeof briPaladin, org: string) => BigInt(await adapter.notoBalance(sbn.noto, `${org}.dfabi.holding`));
  const rd = async (adapter: typeof briPaladin, org: string) => BigInt(await adapter.notoBalance(f.rd.noto, `${org}.rd.settlement`));
  const balances = async () => ({
    dfabi: { mandiri: await dfabi(mandiriPaladin, 'mandiri'), bri: await dfabi(briPaladin, 'bri') },
    rd: { mandiri: await rd(mandiriPaladin, 'mandiri'), bri: await rd(briPaladin, 'bri') },
  });
  const metadata = (m: Partial<RegistryMetadata>) =>
    biPaladin.updateRegistryMetadata(`${run}/dvp/metadata/${Date.now()}`, f.contracts.assetRegistryAddress, rdSigningIdentities.registrar, sbn.instanceId, { ...sbn.metadata, ...m });

  beforeAll(async () => {
    // BI's side: RD, which Bank BRI holds and Bank Mandiri may receive, the public contracts and a running BI backend.
    f = await deploySettlementFixture({ bi: biPaladin, bri: briPaladin, mandiri: mandiriPaladin }, 'mandiri');
    ({ biStack } = f);
    const config = { ...f.contracts, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biOperator, biApprover, policyAdmin] = await Promise.all([biStack.stack.signIn('bi.operator'), biStack.stack.signIn('bi.approver'), biStack.stack.signIn('bi.policy-admin')]);

    // The SBN Series through BI's saga, approved by a BI Approver and the Issuer Representative.
    const issuer = await biStack.stack.signIn('bi.issuer-rep');
    const product = (await post(biStack, '/v1/products', biOperator, { name: `SBN DvP ${run}`, preset: 'SBN', contractModule: 'cashflow-module/1.0.0' })).json();
    await post(biStack, `/v1/products/${product.id}/approve`, biApprover);
    const { id: seriesId } = (await post(biStack, '/v1/series', biOperator, { productId: product.id, terms: sbnTerms })).json();
    await post(biStack, `/v1/series/${seriesId}/submit`, biOperator);
    await post(biStack, `/v1/series/${seriesId}/approve`, biApprover);
    await post(biStack, `/v1/series/${seriesId}/issuer-approve`, issuer);
    const active = await deployInstance(biStack.stack.app, biOperator, biApprover, { seriesId });
    sbn = { ...onLedger(active), seriesCode: active.seriesCode, metadata: (await biPaladin.registryEntry(f.contracts.assetRegistryAddress, active.instanceId)).metadata };

    [briStack, mandiriStack] = await Promise.all([
      startPeerStack('bank', briCreds, { paladin: briPaladin, besu: besuAdapter(bri.besuUrl), ipfs: ipfsAdapter(bri.ipfsUrl) }, config),
      startPeerStack(
        'bank',
        mandiriCreds,
        { paladin: mandiriPaladin, besu: besuAdapter(mandiri.besuUrl), ipfs: ipfsAdapter(mandiri.ipfsUrl) },
        { ...config, organization: bank('mandiri', 'Bank Mandiri') },
      ),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url), peerEntry(mandiriCreds, mandiriStack.url), peerEntry(bcaCreds, 'https://127.0.0.1:1')]);
    await briStack.reloadPeers([peerEntry(f.biCreds, biStack.url), peerEntry(mandiriCreds, mandiriStack.url)]);
    await mandiriStack.reloadPeers([peerEntry(f.biCreds, biStack.url), peerEntry(briCreds, briStack.url)]);
    // BI's Business Calendar version 1, as the seller received it; the buyer fetches it from BI when it needs it.
    await mandiriStack.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    [briOperator, briApprover, mandiriOperator, mandiriApprover] = await Promise.all([
      briStack.stack.signIn('bank.operator'),
      briStack.stack.signIn('bank.approver'),
      mandiriStack.stack.signIn('bank.operator'),
      mandiriStack.stack.signIn('bank.approver'),
    ]);
    for (const [s, session] of [[briStack, briOperator], [mandiriStack, mandiriOperator]] as const) {
      await until(
        async () => (await s.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items,
        (items: { seriesCode: string; status: string }[]) => ['RD', sbn.seriesCode].every((code) => items?.some((i) => i.seriesCode === code && i.status === 'ACTIVE')),
        minutes(3),
      );
    }
  }, minutes(40));

  afterAll(async () => {
    // Balances are bigints, which JSON.stringify refuses.
    saveEvidence('secondary-dvp', JSON.parse(JSON.stringify(evidence, (_, v) => (typeof v === 'bigint' ? v.toString() : v))));
    await Promise.all(peers().map((p) => p?.stop()));
  });

  test("BI's Policy Administrator opens the Series' market and makes both banks eligible, each change checked by a BI Approver (#96 gap 1)", async () => {
    await instruct(biStack, policyAdmin, biApprover, 'dfabi.market-status', { seriesCode: sbn.seriesCode, open: true });
    for (const organizationId of ['mandiri', 'bri']) await instruct(biStack, policyAdmin, biApprover, 'dfabi.eligibility', { seriesCode: sbn.seriesCode, organizationId, eligible: true });
    const changes = await until(
      async () => (await biStack.stack.app.inject({ method: 'GET', url: '/v1/dfabi/policy/changes', cookies: policyAdmin.cookies })).json() as { status: string; failure: string | null }[],
      (cs) => cs.length === 3 && cs.every((c) => c.status !== 'PENDING'),
      minutes(5),
    );
    expect(changes.map((c) => c.status), JSON.stringify(changes)).toEqual(['APPLIED', 'APPLIED', 'APPLIED']);
    // Bank Mandiri, now eligible, is issued 20 Denominations as its Primary Award would issue them.
    await mintRd(biPaladin, `${run}/dvp/cash`, f.rd, 'mandiri', AWARD_CASH);
    await issue({ bi: biPaladin, mandiri: mandiriPaladin }, `${run}/dvp/seed`, f.contracts, f.rd, sbn, 'mandiri', 20n * DENOMINATION);
    await until(() => dfabi(mandiriPaladin, 'mandiri'), (b) => b === 20n * DENOMINATION, minutes(2));
    evidence.policy = changes;
  }, minutes(10));

  test("a frozen bank's transfer and any transfer of a paused Series are refused by the hook, until the release and the lift", async () => {
    const transfer = (name: string) =>
      mandiriPaladin.transferNoto(`${run}/dvp/${name}`, sbn.noto, 'mandiri.dfabi.holding', 'bri.dfabi.holding@bri', DENOMINATION.toString(), keccakText(`${run}/fop`));
    const policyChange = async (frozen: boolean) => {
      const id = await instruct(biStack, policyAdmin, biApprover, 'dfabi.freeze', { seriesCode: sbn.seriesCode, organizationId: 'mandiri', frozen });
      const applied = await until(
        async () => (await biStack.stack.pool.query<{ status: string; failure: string | null }>('SELECT status, failure FROM dfabi_policy_change WHERE instruction_id = $1', [id])).rows[0]!,
        (c) => c.status !== 'PENDING',
        minutes(3),
      );
      expect(applied).toEqual({ status: 'APPLIED', failure: null });
    };
    const pauses = async () => (await biStack.stack.app.inject({ method: 'GET', url: '/v1/dfabi/pauses', cookies: policyAdmin.cookies })).json() as { id: string; appliedOnLedger: boolean }[];
    const before = await balances();

    await policyChange(true);
    const frozen = await transfer('while-frozen').catch((err: Error) => err.message);
    expect(frozen).toMatch(/WalletFrozen/);
    await policyChange(false);

    await instruct(biStack, policyAdmin, biApprover, 'dfabi.pause', { seriesCode: sbn.seriesCode, reason: 'Devnet check' });
    const [held] = await until(pauses, (ps) => ps.length === 1 && ps[0]!.appliedOnLedger, minutes(3));
    const paused = await transfer('while-paused').catch((err: Error) => err.message);
    expect(paused).toMatch(/SeriesPaused/);
    const lift = await instruct(biStack, policyAdmin, biApprover, 'dfabi.pause.lift', { seriesCode: sbn.seriesCode, reason: 'Checked', pauseId: held!.id });
    await until(async () => (await biStack.stack.pool.query('SELECT 1 FROM dfabi_pause WHERE instruction_id = $1 AND ledger IS NOT NULL', [lift])).rowCount, (n) => n === 1, minutes(3));

    expect((await balances()).dfabi).toEqual(before.dfabi); // neither refused transfer moved anything
    await transfer('after-release');
    await until(() => dfabi(briPaladin, 'bri'), (b) => b === before.dfabi.bri + DENOMINATION, minutes(2));
    // Back to Bank Mandiri, which sells all of its 20 Denominations below.
    await briPaladin.transferNoto(`${run}/dvp/back`, sbn.noto, 'bri.dfabi.holding', 'mandiri.dfabi.holding@mandiri', DENOMINATION.toString(), keccakText(`${run}/fop`));
    await until(() => dfabi(mandiriPaladin, 'mandiri'), (b) => b === before.dfabi.mandiri, minutes(2));
    evidence.freezeAndPause = { frozen, paused };
  }, minutes(15));

  test('a DvP agreed bank to bank settles both legs in one atom: DFABI Mandiri → BRI, RD BRI → Mandiri, the same Settlement Amount on both sides (AC-09.1, AC-09.2)', async () => {
    const before = await balances();
    const tradeId = await agree();
    const { seller, buyer } = await both(tradeId, (s, b) => ['SETTLED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(s?.status ?? '') && (s!.status !== 'SETTLED' || b?.status === 'SETTLED'), minutes(10));
    expect(seller).toMatchObject({ status: 'SETTLED', failure: null, accruedInterest: ACCRUED, settlementAmount: AMOUNT });
    expect(seller!.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
    expect(buyer).toMatchObject({ status: 'SETTLED', commitment: seller!.commitment, atom: seller!.atom, accruedInterest: ACCRUED, settlementAmount: AMOUNT });

    // Canonical state on each party's own node: both legs moved, exactly the Nominal and the Settlement Amount.
    const after = await balances();
    expect(after.dfabi).toEqual({ mandiri: before.dfabi.mandiri - NOMINAL * 10_000n, bri: before.dfabi.bri + NOMINAL * 10_000n });
    expect(after.rd).toEqual({ mandiri: before.rd.mandiri + BigInt(AMOUNT), bri: before.rd.bri - BigInt(AMOUNT) });

    // The atom: guard first, both legs; seller, buyer and BI execute through per-atom identities, only the banks cancel.
    const atom = await biPaladin.atom(seller!.atom!);
    expect(atom).toMatchObject({ status: 'EXECUTED', guard: { address: f.contracts.settlementGuardAddress.toLowerCase(), kind: 'SECONDARY', seriesInstance: sbn.instanceId.toLowerCase() } });
    expect(atom.legs.map((l) => l.noto)).toEqual([sbn.noto.toLowerCase(), f.rd.noto.toLowerCase()]);
    const biExecutor = (await biPaladin.resolveSigningIdentity(`bi.atom.${tradeId}-1`)).toLowerCase();
    expect(atom.executors).toHaveLength(3);
    expect(atom.executors).toContain(biExecutor);
    expect(atom.cancellers).toHaveLength(2);
    expect(atom.cancellers).not.toContain(biExecutor);

    // A third bank is no party: its node holds none of the trade's states. BI's backend took no negotiation message.
    expect(await outsider.notoSupply(sbn.noto)).toEqual({ total: '0', balances: {} });
    expect(await outsider.notoStates(f.rd.noto, atom.legs.flatMap((l) => l.outputs))).toEqual([]);
    expect((await biStack.stack.pool.query("SELECT 1 FROM inbox_message WHERE message_type LIKE 'trade.%'")).rowCount).toBe(0);
    evidence.settled = { seller, buyer, atom, before, after };
  }, minutes(15));

  test('T20 (atom part): inside a freeze window the guard refuses the delegated atom; the buyer cancels and both locks return', async () => {
    const now = Math.floor(Date.now() / 1000);
    await metadata({ freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 });
    try {
      const before = await balances();
      const tradeId = await agree();
      const refused = await both(tradeId, (s, b) => s?.status === 'EXECUTING' && !!s.failure?.includes('InsideFreezeWindow') && b?.status === 'DELEGATED', minutes(10));
      // Paladin reports the guard's error by selector; the trade's failure names it (#96 gap 2).
      expect(refused.seller!.failure).toContain(`${keccakText('InsideFreezeWindow()').slice(0, 10)} (InsideFreezeWindow)`);

      const res = await post(briStack, `/v1/secondary-trades/${tradeId}/cancel`, briOperator, { reason: 'freeze window' });
      expect(res.statusCode, res.body).toBe(202);
      const ended = await both(tradeId, (s, b) => s?.status === 'CANCELLED' && b?.status === 'CANCELLED', minutes(10));
      expect(ended.seller!.history.map((h) => h.status)).toContain('CANCELLING');
      expect((await biPaladin.atom(refused.seller!.atom!)).status).toBe('CANCELLED');
      await until(balances, (b) => JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) === JSON.stringify(before, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), minutes(2));
      evidence.freeze = ended;
    } finally {
      await metadata({});
    }
  }, minutes(25));
});
