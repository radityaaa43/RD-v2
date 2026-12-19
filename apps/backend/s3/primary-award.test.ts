// S3 (spec §11.2): Primary Award DvP settlement between BI and Bank BRI on the devnet (#93, spec §5.6, FR-07, AC-07.1 and
// AC-07.2 at S3). Both backends talk to their own real Paladin node and to each other over mTLS; BI reaches the real
// Mock RTGS and Mock D-ETP services. RD is deployed and issued to Bank BRI through the sagas; an SRBI Series (Discount
// Module) and an SBN Series (Fixed Coupon Module) are deployed, their Tranches approved, one Auction each run for Bank BRI
// and its Award approved. The mint authorization lets bi.dfabi.minter mint the awarded total to bi.custodian; then BI
// locks and prepares the DFABI leg on its node, Bank BRI the RD leg on its node, BI creates the RestrictedAtom on Besu,
// each party verifies and delegates its own lock and BI executes. Banks Mandiri and BCA are no party: their nodes hold
// none of the settlement's states.
import type { AddressInfo } from 'node:net';
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { wibDate } from '../src/business-calendar.ts';
import { rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockDetpAdapter } from '../src/mock-detp.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { apiToken as detpToken, detpClock, startMockDetp } from '../../../services/mock-detp/test/stack.ts';
import { apiToken as rtgsToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployAssetRegistry, deployLeaseGuard, leaseForTheRun, fixture, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;
const hour = minutes(60);
const today = () => wibDate(new Date());
/** The bid window ends in an hour; its Awards settle on that WIB date, which BI holds them for (spec §5.6). */
const settlementDate = () => wibDate(new Date(Date.now() + hour));
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
const forward = ['AWARDED', 'NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED'];

interface PrimaryAward {
  awardReference: string;
  nominal: string;
  settlementAmount: string;
  status: string;
  history: { status: string }[];
  atom: string | null;
  dfabiLockId: string | null;
  rdLockId: string | null;
  failure: string | null;
  finality: { transactionHash: string; blockNumber: number } | null;
  attempt: { status: string; transactions: Record<string, { transactionHash: string }> } | null;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** A public contract deployed from a per-run BI Signing Identity. */
async function deployPublic(file: string, name: string, data: Record<string, unknown>) {
  const client = paladinOf('bi');
  const { abi, bytecode } = fixture(file, name);
  const tx = await client.ptx.sendTransaction({ type: TransactionType.PUBLIC, abi, bytecode, function: '', from: `${run}.atom-deployer`, data } as never);
  return ((await client.pollForReceipt(tx, minutes(2))) as { contractAddress: string }).contractAddress;
}

describe('Primary Award DvP between BI and Bank BRI on the devnet', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const briPaladin = paladinAdapter(bri.paladinUrl);
  const outsiders = ['mandiri', 'bca'].map((org) => paladinAdapter(nodeOf(org).paladinUrl));
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let detp: Awaited<ReturnType<typeof startMockDetp>>;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let operator: Session;
  let approver: Session;
  let issuer: Session;
  let briOperator: Session;
  let briApprover: Session;
  let rdNoto: string;
  /** The Tranches whose Awards settled, for their proceeds sweep: SRBI and SBN. */
  const distributed: { tranche: { id: string }; award: { settlementAmount: string }; issuerAccount: string }[] = [];
  let cancelledTranche: { id: string } | undefined;
  const evidence: Record<string, unknown> = {};

  const post = (url: string, session: Session, payload?: object) => biStack.stack.app.inject({ method: 'POST', url, ...session, payload });
  const biGet = async (url: string, session = operator) => (await biStack.stack.app.inject({ method: 'GET', url, cookies: session.cookies })).json();
  const briGet = async (url: string) => (await briStack.stack.app.inject({ method: 'GET', url, cookies: briOperator.cookies })).json();
  async function exchange() {
    await Promise.all([biStack.deliver(), briStack.deliver()]);
    await Promise.all([biStack.process(), briStack.process()]);
  }

  beforeAll(async () => {
    const registry = await deployAssetRegistry('bi', `${run}/award/asset-registry`, rdSigningIdentities.registrar);
    const guard = await deployPublic('SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard', { registry_: registry });
    const factory = await deployPublic('RestrictedAtomFactory.sol', 'RestrictedAtomFactory', { guard_: guard });
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    detp = await startMockDetp();
    await detp.app.listen({ host: '127.0.0.1', port: 0 });
    const url = (app: { server: { address(): unknown } }) => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const polling = { assetRegistryAddress: registry, settlementGuardAddress: guard, atomFactoryAddress: factory, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack] = await Promise.all([
      startPeerStack(
        'bi',
        biCreds,
        {
          paladin: biPaladin,
          besu: besuAdapter(bi.besuUrl),
          ipfs: ipfsAdapter(bi.ipfsUrl),
          mockRtgs: mockRtgsAdapter(url(rtgs.app), rtgsToken),
          mockDetp: mockDetpAdapter(url(detp.app), detpToken),
        },
        { ...polling, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/award/lease-guard`, leaseForTheRun) },
      ),
      startPeerStack('bank', briCreds, { paladin: briPaladin, besu: besuAdapter(bri.besuUrl) }, polling),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url)]);
    await briStack.reloadPeers([peerEntry(biCreds, biStack.url)]);
    await biStack.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    [operator, approver, issuer, briOperator, briApprover] = await Promise.all([
      biStack.stack.signIn('bi.operator'),
      biStack.stack.signIn('bi.approver'),
      biStack.stack.signIn('bi.issuer-rep'),
      briStack.stack.signIn('bank.operator'),
      briStack.stack.signIn('bank.approver'),
    ]);
    const policyAdmin = await biStack.stack.signIn('bi.policy-admin');

    // RD through its saga, then an RD Issuance of Rp3 bn to Bank BRI's RD Settlement Wallet.
    const { id } = (await post('/v1/asset-instances', operator, { terms: rdTerms })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    await post(`/v1/asset-instances/${id}/approve`, approver);
    const rd = await until(() => biGet(`/v1/asset-instances/${id}`), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(10));
    expect(rd).toMatchObject({ status: 'ACTIVE' });
    rdNoto = rd.noto;
    await until(() => briGet('/v1/asset-registry'), (p) => p.items?.some((i: { status: string }) => i.status === 'ACTIVE'), minutes(2));
    const made = await briStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount: '30000000000000' } } });
    await briStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
    await until(
      async () => {
        await exchange();
        return (await briGet('/v1/rd/balance')).balance;
      },
      (b) => b === '30000000000000',
      minutes(8),
    );
    // BI's RD policy lets Bank BRI's RD Settlement Wallet pay BI's Treasury Wallet (#82: the DvP RD leg).
    for (const [organizationId, wallet] of [['bri', 'bri.rd.settlement'], ['bi', 'bi.rd.treasury']]) {
      expect(await approvedRdPolicyChange(biStack.stack.app, policyAdmin, approver, { change: 'eligibility', organizationId, wallet, eligible: true }, minutes(2))).not.toBeNull();
    }
  }, minutes(25));
  afterAll(async () => {
    detpClock.offsetMs = 0;
    clock.offsetMs = 0;
    saveEvidence('primary-award', evidence);
    await Promise.all([biStack?.stop(), briStack?.stop()]);
    await Promise.all([rtgs?.stop(), detp?.stop()]);
  });

  /** A Series through its saga with an approved Tranche of Rp50 bn; Bank BRI sees it in AssetRegistry. */
  async function deployedSeries(product: object, terms: object, issuerApproval: boolean) {
    const { id: productId } = (await post('/v1/products', operator, product)).json();
    const { id: seriesId } = (await post('/v1/series', operator, { productId, terms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    await post(`/v1/series/${seriesId}/approve`, approver);
    if (issuerApproval) await post(`/v1/series/${seriesId}/issuer-approve`, issuer);
    const { id } = (await post('/v1/asset-instances', operator, { seriesId })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    await post(`/v1/asset-instances/${id}/approve`, approver);
    const active = await until(() => biGet(`/v1/asset-instances/${id}`), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(15));
    expect(active).toMatchObject({ status: 'ACTIVE', failure: null });
    const proposed = (await post(`/v1/series/${seriesId}/tranches`, operator, { cap: '50000000000' })).json();
    const approved = await post(`/v1/tranches/${proposed.id}/approve`, approver);
    expect(approved.statusCode).toBe(200);
    await until(() => briGet('/v1/asset-registry'), (p) => p.items?.some((i: { seriesCode: string; status: string }) => i.seriesCode === active.seriesCode && i.status === 'ACTIVE'), minutes(3));
    return { tranche: approved.json() as { id: string }, noto: active.noto as string, seriesCode: active.seriesCode as string };
  }

  /** One Auction for Bank BRI; its bid of Rp1 bn at 98.25 is awarded in full and approved. */
  async function awarded(tranche: { id: string }, settlementDate: string) {
    const nominal = '1000000000';
    const auction = (
      await post('/v1/auctions', operator, {
        trancheId: tranche.id,
        settlementDate,
        targetNominal: '30000000000',
        windowStart: new Date(Date.now() - 60_000).toISOString(),
        windowEnd: new Date(Date.now() + hour).toISOString(),
        method: 'MULTIPLE_PRICE',
        quote: 'PRICE',
        participants: ['bri'],
      })
    ).json();
    expect(auction.id).toBeDefined();
    await until(
      async () => {
        await exchange();
        return briGet('/v1/auctions');
      },
      (page) => JSON.stringify(page).includes(auction.id),
      minutes(1),
    );
    const made = await briStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'auction.bid', payload: { auctionId: auction.id, nominal, price: '98.25' } } });
    await briStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
    const [bid] = await until(
      async () => {
        await exchange();
        return biGet(`/v1/auctions/${auction.id}/bids`);
      },
      (bids) => Array.isArray(bids) && bids.length === 1,
      minutes(1),
    );
    detpClock.offsetMs = 2 * hour;
    await biStack.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...operator, payload: { awards: [{ bidId: bid.id, nominal, price: '98.25' }] } });
    const approved = (await post(`/v1/auctions/${auction.id}/awards/approve`, approver)).json();
    detpClock.offsetMs = 0;
    expect(approved.awards).toHaveLength(1);
    return approved.awards[0] as { awardReference: string; nominal: string; settlementAmount: string };
  }

  /** Mint authorization proposed and approved; the backends' clock moves to the Awards' settlement date. */
  async function authorizeMint(tranche: { id: string }) {
    clock.offsetMs = hour;
    const proposed = await post(`/v1/tranches/${tranche.id}/mint-authorizations`, operator);
    expect(proposed.statusCode).toBe(201);
    expect((await post(`/v1/mint-authorizations/${proposed.json().id}/approve`, approver)).statusCode).toBe(200);
  }

  async function settled(awardReference: string) {
    const at = async (get: (url: string) => Promise<PrimaryAward[]>) => (await get('/v1/primary-awards')).find((w) => w.awardReference === awardReference);
    return until(
      async () => {
        await exchange();
        return { bi: await at((u) => biGet(u)), bri: await at(briGet) };
      },
      (s) => ['SETTLED', 'CANCELLED', 'FAILED'].includes(s.bi?.status ?? '') && ['SETTLED', 'CANCELLED', 'FAILED'].includes(s.bri?.status ?? ''),
      minutes(10),
    );
  }

  async function settlesOnTheDevnet(name: string, series: Awaited<ReturnType<typeof deployedSeries>>) {
    const award = await awarded(series.tranche, settlementDate());
    await authorizeMint(series.tranche);

    const { bi: atBi, bri: atBri } = await settled(award.awardReference);

    // §5.6: the nine steps on both sides, one atom, final on Besu, read from canonical state.
    expect(atBi).toMatchObject({ status: 'SETTLED', failure: null, attempt: { status: 'SETTLED' } });
    expect(atBi!.history.map((h) => h.status)).toEqual(forward);
    expect(atBri).toMatchObject({ status: 'SETTLED', atom: atBi!.atom, attempt: { status: 'SETTLED' } });
    expect(atBri!.history.map((h) => h.status)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'LEDGER_SETTLED', 'SETTLED']);
    const atom = await biPaladin.atom(atBi!.atom!);
    expect(atom).toMatchObject({ status: 'EXECUTED', guard: { kind: 'PRIMARY' } });
    expect(atom.legs.map((l) => l.noto.toLowerCase())).toEqual([series.noto.toLowerCase(), rdNoto.toLowerCase()]);
    expect(await briPaladin.atom(atBi!.atom!)).toMatchObject({ status: 'EXECUTED', commitment: atom.commitment });

    // AC-07.1: bi.dfabi.minter minted the awarded total once to bi.custodian, and the Award moved all of it.
    const [mint] = ((await biGet('/v1/mint-authorizations')) as { trancheId: string; amount: string; minted: { transactionHash: string } | null }[]).filter((m) => m.trancheId === series.tranche.id);
    expect(mint).toMatchObject({ amount: award.nominal, minted: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });

    // AC-07 balances from canonical state: Bank BRI's DFABI Holding Wallet, BI's Treasury Wallet; no issuer inventory left.
    const raw = (BigInt(award.nominal) * 10_000n).toString();
    expect(await briGet('/v1/dfabi/balances')).toContainEqual({ seriesCode: series.seriesCode, noto: series.noto, wallet: 'bri.dfabi.holding', balance: raw });
    expect(await biGet('/v1/dfabi/balances')).toContainEqual({ seriesCode: series.seriesCode, noto: series.noto, issuerInventory: '0', circulatingSupply: raw });
    // A third bank is no party: its node holds none of either leg's states.
    for (const outsider of outsiders) {
      expect(await outsider.notoSupply(series.noto)).toEqual({ total: '0', balances: {} });
      expect(await outsider.notoSupply(rdNoto)).toEqual({ total: '0', balances: {} });
    }
    evidence[name] = { award, atBi, atBri, atom: { address: atom.address, commitment: atom.commitment, legs: atom.legs.map((l) => l.noto) }, mint };
    return award;
  }

  test('an SRBI Award settles as one atomic DvP: DFABI from bi.custodian to bri.dfabi.holding, RD from bri.rd.settlement to bi.rd.treasury (AC-07.1, AC-07.2 at S3)', async () => {
    const series = await deployedSeries(
      { name: `SRBI award ${run}`, preset: 'SRBI', contractModule: 'discount-module/1.0.0' },
      { name: `SRBI award ${run}`, tokenSymbol: 'SRBIAW', issueDate: today(), maturityDate: '2027-07-09' },
      false,
    );
    const award = await settlesOnTheDevnet('srbi', series);
    expect((await biGet('/v1/rd/balance')).balance).toBe(award.settlementAmount);
    distributed.push({ tranche: series.tranche, award, issuerAccount: 'bi.monetary-operations' });
  }, minutes(40));

  test('an SBN Award (Fixed Coupon Module) settles the same way', async () => {
    const before = BigInt((await biGet('/v1/rd/balance')).balance);
    const series = await deployedSeries(
      { name: `SBN award ${run}`, preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0' },
      { name: `SBN award ${run}`, tokenSymbol: 'SBNAW', issueDate: today(), maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' },
      true,
    );
    const award = await settlesOnTheDevnet('sbn', series);
    expect(BigInt((await biGet('/v1/rd/balance')).balance) - before).toBe(BigInt(award.settlementAmount));
    distributed.push({ tranche: series.tranche, award, issuerAccount: 'government.rkun' });
  }, minutes(40));

  test("T16-B at S3: with only BI's DFABI leg delegated Bank BRI's Operator cancels; the atom is cancelled, each Recovery Engine returns its own lock, and BI burns the unsold inventory by maker-checker (spec §5.6, AC-07.3)", async () => {
    const series = await deployedSeries(
      { name: `SRBI cancel ${run}`, preset: 'SRBI', contractModule: 'discount-module/1.0.0' },
      { name: `SRBI cancel ${run}`, tokenSymbol: 'SRBICX', issueDate: today(), maturityDate: '2027-07-09' },
      false,
    );
    const award = await awarded(series.tranche, settlementDate());
    const rdBefore = (await briGet('/v1/rd/balance')).balance;
    await authorizeMint(series.tranche);
    const at = async (get: (url: string) => Promise<PrimaryAward[]>) => (await get('/v1/primary-awards')).find((w) => w.awardReference === award.awardReference);

    // Both ways until Bank BRI has locked and prepared its RD leg.
    await until(
      async () => {
        await exchange();
        return at(briGet);
      },
      (w) => w?.status === 'PREPARED',
      minutes(10),
    );
    // From here BI's award.atom is held back: BI creates the atom and delegates its own DFABI leg; Bank BRI never sees it.
    const held = await until(
      async () => {
        await briStack.deliver();
        await biStack.process();
        return at((u) => biGet(u));
      },
      (w) => w?.status === 'DELEGATING' && (w.failure ?? '').includes("bank's delegation"),
      minutes(10),
    );
    const [dfabiHeld, rdHeld] = await Promise.all([biPaladin.notoLock(series.noto, held!.dfabiLockId!), biPaladin.notoLock(rdNoto, held!.rdLockId!)]);
    expect(dfabiHeld.active && same(dfabiHeld.spender, held!.atom)).toBe(true);
    expect(rdHeld.active && !same(rdHeld.spender, held!.atom)).toBe(true);

    const cancelled = await briStack.stack.app.inject({ method: 'POST', url: `/v1/primary-awards/${award.awardReference}/cancel`, ...briOperator });
    expect(cancelled.statusCode).toBe(202);
    const { bi: atBi, bri: atBri } = await settled(award.awardReference);

    expect(atBi).toMatchObject({ status: 'CANCELLED' });
    expect(atBri).toMatchObject({ status: 'CANCELLED' });
    expect(atBi!.history.map((h) => h.status)).toContain('CANCELLING');
    expect(atBi!.history.map((h) => h.status)).not.toContain('LEDGER_SETTLED');
    expect(atBri!.history.map((h) => h.status)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'CANCELLING', 'CANCELLED']);
    // The atom is cancelled, which released BI's delegated leg; each side returned its own lock, from canonical state.
    expect(await biPaladin.atom(held!.atom!)).toMatchObject({ status: 'CANCELLED' });
    expect(Object.keys(atBi!.attempt!.transactions).some((k) => k.startsWith('recover/cancel-atom'))).toBe(true);
    const [dfabiAfter, rdAfter] = await Promise.all([biPaladin.notoLock(series.noto, held!.dfabiLockId!), briPaladin.notoLock(rdNoto, held!.rdLockId!)]);
    expect([dfabiAfter.active, rdAfter.active]).toEqual([false, false]);
    expect((await briGet('/v1/rd/balance')).balance).toBe(rdBefore);
    const raw = (BigInt(award.nominal) * 10_000n).toString();
    expect(await biGet('/v1/dfabi/balances')).toContainEqual({ seriesCode: series.seriesCode, noto: series.noto, issuerInventory: raw, circulatingSupply: '0' });

    // The unsold inventory: a BI Operator proposes, a BI Approver approves, bi.custodian burns its own, once.
    const proposed = await post(`/v1/tranches/${series.tranche.id}/inventory-burns`, operator);
    expect(proposed.statusCode).toBe(201);
    expect(proposed.json()).toMatchObject({ amount: award.nominal, settled: '0', status: 'PENDING_APPROVAL' });
    expect((await post(`/v1/inventory-burns/${proposed.json().id}/approve`, approver)).statusCode).toBe(200);
    const [burn] = await until(
      async () => ((await biGet('/v1/inventory-burns')) as { id: string; burned: { transactionHash: string } | null; failure: string | null }[]).filter((b) => b.id === proposed.json().id),
      (b) => b[0]?.burned !== null,
      minutes(5),
    );
    expect(burn!.burned!.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await biGet('/v1/dfabi/balances')).toContainEqual({ seriesCode: series.seriesCode, noto: series.noto, issuerInventory: '0', circulatingSupply: '0' });
    expect(await biPaladin.notoSupply(series.noto)).toEqual({ total: '0', balances: {} });
    // A third bank is no party: its node holds none of either leg's states.
    for (const outsider of outsiders) {
      expect(await outsider.notoSupply(series.noto)).toEqual({ total: '0', balances: {} });
      expect(await outsider.notoSupply(rdNoto)).toEqual({ total: '0', balances: {} });
    }
    evidence.t16b = { award, held: { atom: held!.atom, dfabiLockId: held!.dfabiLockId, rdLockId: held!.rdLockId }, atBi, atBri, burn };
    cancelledTranche = series.tranche;
  }, minutes(45));

  test('AC-12.2 at S3: per distributed Tranche, the RD its settled Award paid is burned from bi.rd.treasury under ISSUANCE_PROCEEDS_SWEEP to finality, then credited to the issuer (SRBI: BI Monetary Operations, SBN: Government); T = S + I_p + R_p (AC-03.4)', async () => {
    expect(distributed).toHaveLength(2);
    const rtgsAdapter = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, rtgsToken);
    const t = async () => BigInt((await rtgsAdapter.accounts()).find((a) => a.id === 'bi.rd.technical')!.balance);
    const supply = async () => BigInt((await biPaladin.notoSupply(rdNoto)).total);
    const treasury = async () => BigInt((await biGet('/v1/rd/balance')).balance);
    // Nothing pending: T = S before the sweeps.
    expect(await t()).toBe(await supply());

    // A Tranche whose only Award was cancelled has no proceeds.
    expect((await post(`/v1/tranches/${cancelledTranche!.id}/proceeds-sweeps`, operator)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:nothing-to-sweep' });

    const swept = [];
    for (const { tranche, award, issuerAccount } of distributed) {
      const before = await treasury();
      const issuerBefore = BigInt((await rtgsAdapter.accounts()).find((a) => a.id === issuerAccount)!.balance);
      const proposed = await post(`/v1/tranches/${tranche.id}/proceeds-sweeps`, operator);
      expect(proposed.statusCode).toBe(201);
      expect(proposed.json()).toMatchObject({ amount: award.settlementAmount, issuerAccount, status: 'PENDING_APPROVAL' });
      expect((await post(`/v1/proceeds-sweeps/${proposed.json().id}/approve`, approver)).statusCode).toBe(200);
      const [sweep] = await until(
        async () => ((await biGet('/v1/proceeds-sweeps')) as { id: string; status: string; failure: string | null }[]).filter((w) => w.id === proposed.json().id),
        (w) => w[0]?.status === 'SWEPT',
        minutes(5),
      );
      const done = sweep as unknown as { conversionReference: string; trancheReference: string; amount: string; burned: { transactionHash: string; blockNumber: number }; credit: { confirmationId: string } };
      // Burn first, on Besu: the Noto Transfer of the burn spends Treasury states and creates none for the burned amount.
      const transfer = (await biPaladin.notoTransfers(rdNoto, done.burned.blockNumber)).find((x) => x.transactionHash === done.burned.transactionHash);
      expect(transfer).toBeDefined();
      expect(await treasury()).toBe(before - BigInt(award.settlementAmount));
      // Credit second, exactly once under the Conversion Reference.
      expect(await rtgsAdapter.find('credit', done.conversionReference)).toMatchObject({ account: issuerAccount, amount: award.settlementAmount, confirmationId: done.credit.confirmationId });
      expect(BigInt((await rtgsAdapter.accounts()).find((a) => a.id === issuerAccount)!.balance)).toBe(issuerBefore + BigInt(award.settlementAmount));
      // Single use (T19-A): the consumed authorization never burns again, whatever the key.
      const commitment = (await biStack.stack.pool.query<{ commitment: string }>('SELECT commitment FROM proceeds_sweep WHERE id = $1', [proposed.json().id])).rows[0]!.commitment;
      await expect(biPaladin.burnNoto(`${run}/sweep-again/${done.trancheReference}`, rdNoto, 'bi.rd.treasury', done.amount, commitment)).rejects.toThrow();
      swept.push(done);
    }
    // AC-03.4: with no conversion pending, T = S after the sweeps; the Treasury holds no Award proceeds any more.
    expect(await t()).toBe(await supply());
    expect(await treasury()).toBe(0n);
    for (const outsider of outsiders) expect(await outsider.notoSupply(rdNoto)).toEqual({ total: '0', balances: {} });
    evidence.proceedsSweeps = swept;
  }, minutes(20));
});
