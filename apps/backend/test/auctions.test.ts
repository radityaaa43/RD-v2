// S1: Auction and bids in Mock D-ETP (#92, spec §3.5, §5.5). BI's backend and three bank backends with their peer listeners,
// the real Mock D-ETP service, and a deployed SRBI Series with an approved Tranche on a scripted ledger. Bank BCA is not
// invited to the Auction: it must see nothing of it.
import type { AddressInfo } from 'node:net';
import { id as keccakText } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OrganizationConfig } from '../src/config.ts';
import { mockDetpAdapter, type MockDetpAdapter } from '../src/mock-detp.ts';
import { apiToken, detpClock, startMockDetp } from '../../../services/mock-detp/test/stack.ts';
import { until, leaseGuardAddress } from './issuance-stacks.ts';
import { call, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

type PeerStack = Awaited<ReturnType<typeof startPeerStack>>;

const hour = 3_600_000;
const guard = '0x00000000000000000000000000000000000000a1';
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
const bank = (id: string, name: string): OrganizationConfig => ({
  id,
  name,
  role: 'bank',
  wallets: [
    { id: `${id}.rd.settlement`, function: 'rd.settlement', signingIdentity: `${id}.rd.settlement` },
    { id: `${id}.dfabi.holding`, function: 'dfabi.holding', signingIdentity: `${id}.dfabi.holding` },
  ],
});

let detp: Awaited<ReturnType<typeof startMockDetp>>;
let bi: PeerStack;
let banks: Record<'bri' | 'mandiri' | 'bca', PeerStack>;
let creds: Record<'bi' | 'bri' | 'mandiri' | 'bca', ReturnType<typeof credentials>>;
let biOperator: Session;
let biApprover: Session;
let sessions: Record<'bri' | 'mandiri' | 'bca', { operator: Session; approver: Session }>;
let tranche: { id: string; trancheReference: string; cap: string };
let unapprovedTranche: { id: string };
let mintTranche: { id: string; trancheReference: string };
let raceTranche: { id: string; trancheReference: string };
let scriptedLedger: ScriptedLedger;
let biScript: PaladinScript;
let mockDetp: MockDetpAdapter;

beforeAll(async () => {
  creds = { bi: credentials('bi'), bri: credentials('bri'), mandiri: credentials('mandiri'), bca: credentials('bca') };
  const ledger = new ScriptedLedger();
  scriptedLedger = ledger;
  const script: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  biScript = script;
  const paladin = scriptedPaladin(script, ledger);
  const registry = deployScriptedRegistry(script, ledger, 'bi.asset.registrar');
  detp = await startMockDetp();
  await detp.app.listen({ host: '127.0.0.1', port: 0 });
  mockDetp = mockDetpAdapter(`http://127.0.0.1:${(detp.app.server.address() as AddressInfo).port}`, apiToken);
  const [b, bri, mandiri, bca] = await Promise.all([
    startPeerStack(
      'bi',
      creds.bi,
      { paladin, besu: scriptedBesu(ledger), ipfs: scriptedIpfs(), mockDetp },
      { assetRegistryAddress: registry, settlementGuardAddress: guard, registryPollMs: 20, notoBaseline: ledger.baseline, leaseGuardAddress },
    ),
    startPeerStack('bank', creds.bri),
    startPeerStack('bank', creds.mandiri, {}, { organization: bank('mandiri', 'Bank Mandiri') }),
    startPeerStack('bank', creds.bca, {}, { organization: bank('bca', 'Bank BCA') }),
  ]);
  bi = b!;
  banks = { bri: bri!, mandiri: mandiri!, bca: bca! };
  await bi.reloadPeers((['bri', 'mandiri', 'bca'] as const).map((id) => peerEntry(creds[id], banks[id].url)));
  for (const id of ['bri', 'mandiri', 'bca'] as const) await banks[id].reloadPeers([peerEntry(creds.bi, bi.url)]);
  [biOperator, biApprover] = await Promise.all([bi.stack.signIn('bi.operator'), bi.stack.signIn('bi.approver')]);
  sessions = Object.fromEntries(
    await Promise.all(
      (['bri', 'mandiri', 'bca'] as const).map(async (id) => [
        id,
        { operator: await banks[id].stack.signIn('bank.operator'), approver: await banks[id].stack.signIn('bank.approver') },
      ]),
    ),
  );

  // A deployed SRBI Series (Denomination Rp1 bn) whose first Tranche of Rp50 bn is approved, and a second Series' Tranche pending.
  await bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  const post = async (url: string, session: Session, payload?: object) => (await bi.stack.app.inject({ method: 'POST', url, ...session, payload })).json();
  const product = await post('/v1/products', biOperator, { name: 'SRBI', preset: 'SRBI', contractModule: 'discount-module/1.0.0' });
  const deployedSeries = async (n: number) => {
    const series = await post('/v1/series', biOperator, {
      productId: product.id,
      terms: { name: `SRBI auction ${n}`, tokenSymbol: `SRBIA${n}`, issueDate: '2027-01-08', maturityDate: '2027-07-09' },
    });
    await post(`/v1/series/${series.id}/submit`, biOperator);
    await post(`/v1/series/${series.id}/approve`, biApprover);
    const instance = await post('/v1/asset-instances', biOperator, { seriesId: series.id });
    await post(`/v1/asset-instances/${instance.id}/submit`, biOperator);
    await post(`/v1/asset-instances/${instance.id}/approve`, biApprover);
    await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${instance.id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE',
    );
    return post(`/v1/series/${series.id}/tranches`, biOperator, { cap: '50000000000' });
  };
  const created = await deployedSeries(1);
  tranche = await post(`/v1/tranches/${created.id}/approve`, biApprover);
  unapprovedTranche = await deployedSeries(2);
  mintTranche = await post(`/v1/tranches/${(await deployedSeries(3)).id}/approve`, biApprover);
  raceTranche = await post(`/v1/tranches/${(await deployedSeries(4)).id}/approve`, biApprover);
}, 30_000);

afterAll(async () => {
  await Promise.all([bi.stop(), ...Object.values(banks).map((s) => s.stop())]);
  await detp.stop();
});

afterEach(() => {
  detpClock.offsetMs = 0;
});

/** Delivers and processes every pending Business Message between the four Organizations. */
async function exchange() {
  const all = [bi, ...Object.values(banks)];
  for (let round = 0; round < 3; round++) {
    for (const s of all) await s.deliver();
    for (const s of all) await s.process();
  }
}

const biGet = (url: string, session = biOperator) => bi.stack.app.inject({ method: 'GET', url, cookies: session.cookies });
const bankGet = (id: keyof typeof banks, url: string) => banks[id].stack.app.inject({ method: 'GET', url, cookies: sessions[id].operator.cookies });

/** An Auction of Rp30 bn for Bank BRI and Bank Mandiri, its window open for the next hour; the banks have been told of it. */
async function openAuction(overrides: object = {}) {
  const res = await bi.stack.app.inject({
    method: 'POST',
    url: '/v1/auctions',
    ...biOperator,
    payload: {
      trancheId: tranche.id,
      settlementDate: '2027-01-08',
      targetNominal: '30000000000',
      windowStart: new Date(Date.now() - 60_000).toISOString(),
      windowEnd: new Date(Date.now() + hour).toISOString(),
      method: 'MULTIPLE_PRICE',
      quote: 'PRICE',
      participants: ['bri', 'mandiri'],
      ...overrides,
    },
  });
  expect(res.statusCode).toBe(201);
  await exchange();
  return res.json() as { id: string; status: string };
}

/** A Bank Operator submits a bid and a Bank Approver approves it; the signed auction.bid then reaches BI and its answer returns. */
async function bid(id: keyof typeof banks, payload: object) {
  const made = await banks[id].stack.app.inject({ method: 'POST', url: '/v1/instructions', ...sessions[id].operator, payload: { operation: 'auction.bid', payload } });
  expect(made.statusCode).toBe(201);
  const approved = await banks[id].stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...sessions[id].approver });
  expect(approved.statusCode).toBe(200);
  await exchange();
  return ((await bankGet(id, '/v1/bids')).json() as { id: string; status: string; reason: string | null }[]).find((b) => b.id === made.json().id)!;
}

describe('a BI Operator creates an Auction in Mock D-ETP', () => {
  it('for an approved Tranche, with its Series, Tranche, settlement date, target Nominal, bid window, pricing method and the Series convention; only the eligible banks are told', async () => {
    const auction = await openAuction({ method: 'UNIFORM_PRICE' });

    expect(auction).toMatchObject({
      seriesCode: 'SRBI-001',
      trancheReference: tranche.trancheReference,
      settlementDate: '2027-01-08',
      targetNominal: '30000000000',
      supplyCap: '50000000000',
      denomination: '1000000000',
      method: 'UNIFORM_PRICE',
      quote: 'PRICE',
      // The SRBI Product's approved convention and the Series' dates (Terms Manifest).
      convention: { type: 'true-discount-act-360', issueDate: '2027-01-08', maturityDate: '2027-07-09' },
      participants: ['bri', 'mandiri'],
      status: 'OPEN',
    });
    expect((await biGet(`/v1/auctions/${auction.id}`, biApprover)).json()).toMatchObject({ id: auction.id, status: 'OPEN' });
    for (const id of ['bri', 'mandiri'] as const) {
      expect((await bankGet(id, '/v1/auctions')).json()).toContainEqual(
        // §7.6: a date-dependent message carries the Business Calendar version in effect on its settlement date.
        expect.objectContaining({ id: auction.id, seriesCode: 'SRBI-001', settlementDate: '2027-01-08', calendarVersion: 1, denomination: '1000000000', method: 'UNIFORM_PRICE', quote: 'PRICE' }),
      );
    }
    expect((await bankGet('bca', '/v1/auctions')).json()).toEqual([]);
  });

  it('refuses a Tranche that is not approved, and a User who is not a BI Operator', async () => {
    const payload = {
      trancheId: unapprovedTranche.id,
      settlementDate: '2027-01-08',
      targetNominal: '30000000000',
      windowStart: new Date().toISOString(),
      windowEnd: new Date(Date.now() + hour).toISOString(),
      method: 'MULTIPLE_PRICE',
      quote: 'PRICE',
      participants: ['bri'],
    };

    const pending = await bi.stack.app.inject({ method: 'POST', url: '/v1/auctions', ...biOperator, payload });
    const byApprover = await bi.stack.app.inject({ method: 'POST', url: '/v1/auctions', ...biApprover, payload: { ...payload, trancheId: tranche.id } });

    expect(pending.statusCode).toBe(409);
    expect(pending.json().type).toBe('urn:rd-v2:problem:tranche-not-approved');
    expect(byApprover.statusCode).toBe(403);
  });

  it('takes its participants from the approved Organization configuration: a bank outside the peer directory is refused', async () => {
    const res = await bi.stack.app.inject({
      method: 'POST',
      url: '/v1/auctions',
      ...biOperator,
      payload: {
        trancheId: tranche.id,
        settlementDate: '2027-01-08',
        targetNominal: '30000000000',
        windowStart: new Date().toISOString(),
        windowEnd: new Date(Date.now() + hour).toISOString(),
        method: 'MULTIPLE_PRICE',
        quote: 'PRICE',
        participants: ['bri', 'danamon'],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().type).toBe('urn:rd-v2:problem:unknown-participant');
  });
});

describe('banks bid by signed auction.bid Business Messages', () => {
  it('AC-06.2: a bid made under the bank’s maker-checker reaches Mock D-ETP; it is visible only to BI and its bidder', async () => {
    const auction = await openAuction();

    const fromBri = await bid('bri', { auctionId: auction.id, nominal: '10000000000', price: '98.25' });
    const fromMandiri = await bid('mandiri', { auctionId: auction.id, nominal: '20000000000', price: '98.5' });

    expect(fromBri).toMatchObject({ auctionId: auction.id, nominal: '10000000000', price: '98.25', status: 'ACCEPTED', reason: null });
    expect(fromMandiri).toMatchObject({ status: 'ACCEPTED' });
    // BI sees every bid, ranked best price first.
    expect((await biGet(`/v1/auctions/${auction.id}/bids`)).json().map((b: { bidder: string; rank: number }) => [b.rank, b.bidder])).toEqual([
      [1, 'mandiri'],
      [2, 'bri'],
    ]);
    // Each bidder sees its own bid, and Bank BCA, not invited, sees neither the Auction nor any bid.
    const ownBids = async (id: 'bri' | 'mandiri') =>
      (await bankGet(id, '/v1/bids')).json().filter((b: { auctionId: string }) => b.auctionId === auction.id).map((b: { id: string }) => b.id);
    expect(await ownBids('bri')).toEqual([fromBri.id]);
    expect(await ownBids('mandiri')).toEqual([fromMandiri.id]);
    expect((await bankGet('bca', '/v1/bids')).json()).toEqual([]);
    expect((await bankGet('bca', '/v1/auctions')).json()).toEqual([]);
  });

  it("returns Mock D-ETP's refusal to the bidder: a bid that is not a multiple of the Denomination is REFUSED", async () => {
    const auction = await openAuction();

    const refused = await bid('bri', { auctionId: auction.id, nominal: '1500000000', price: '98.25' });

    expect(refused).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/Denomination/) });
    expect((await biGet(`/v1/auctions/${auction.id}/bids`)).json()).toEqual([]);
  });

  it('AC-06.1: the bidder is the Organization that signed the message; a bank that is not eligible is refused', async () => {
    const auction = await openAuction();
    const bidId = crypto.randomUUID();

    const sent = await call(
      bi.url,
      creds.bca,
      'POST',
      '/v1/messages',
      signed(creds.bca, 'bi', { messageType: 'auction.bid', payload: { bidId, auctionId: auction.id, nominal: '1000000000', price: '99' } }),
    );
    await exchange();

    expect(sent.status).toBe(202);
    expect((await biGet(`/v1/auctions/${auction.id}/bids`)).json()).toEqual([]);
  });

  it('a Bank Operator cannot bid on an Auction its bank was not told of', async () => {
    const auction = await openAuction();

    const res = await banks.bca.stack.app.inject({
      method: 'POST',
      url: '/v1/instructions',
      ...sessions.bca.operator,
      payload: { operation: 'auction.bid', payload: { auctionId: auction.id, nominal: '1000000000', price: '99' } },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('urn:rd-v2:problem:auction-unknown');
  });

  it('AC-06.1: a bid after the window has ended is refused', async () => {
    const auction = await openAuction();
    detpClock.offsetMs = 2 * hour;

    const late = await bid('bri', { auctionId: auction.id, nominal: '1000000000', price: '98.25' });

    expect(late).toMatchObject({ status: 'REFUSED', reason: expect.stringMatching(/window/) });
  });
});

describe('Awards are set by hand from the ranked bids and approved under maker-checker', () => {
  it('the Auction closes when its window ends; a BI Approver approves the BI Operator’s Awards, which then become settlement instructions (AC-06.3)', async () => {
    const auction = await openAuction();
    const fromBri = await bid('bri', { auctionId: auction.id, nominal: '10000000000', price: '98.25' });
    const fromMandiri = await bid('mandiri', { auctionId: auction.id, nominal: '20000000000', price: '98.5' });
    const ranked = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string; bidder: string }[];
    const bidOf = (bidder: string) => ranked.find((b) => b.bidder === bidder)!.id;
    const awards = [
      { bidId: bidOf('mandiri'), nominal: '20000000000', price: '98.5' },
      { bidId: bidOf('bri'), nominal: '5000000000', price: '98.25' },
    ];
    const setAwards = (session: Session, payload: object) => bi.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...session, payload });
    const decide = (session: Session, decision: 'approve' | 'reject') => bi.stack.app.inject({ method: 'POST', url: `/v1/auctions/${auction.id}/awards/${decision}`, ...session });

    const whileOpen = await setAwards(biOperator, { awards });
    detpClock.offsetMs = 2 * hour;
    const closed = (await biGet(`/v1/auctions/${auction.id}`)).json();
    const aboveBid = await setAwards(biOperator, { awards: [{ bidId: bidOf('bri'), nominal: '11000000000', price: '98.25' }] });
    const proposed = await setAwards(biOperator, { awards });
    const byOperator = await decide(biOperator, 'approve');
    const approved = await decide(biApprover, 'approve');
    const edit = await setAwards(biOperator, { awards: [{ bidId: bidOf('bri'), nominal: '1000000000', price: '98.25' }] });

    expect(whileOpen.json().type).toBe('urn:rd-v2:problem:auction-not-closed');
    expect(closed.status).toBe('CLOSED');
    expect(aboveBid.json().type).toBe('urn:rd-v2:problem:award-above-bid');
    expect(proposed.statusCode).toBe(200);
    expect(proposed.json()).toMatchObject({ status: 'PROPOSED', makerId: biOperator.user.id, checkerId: null });
    expect(byOperator.statusCode).toBe(403);
    expect(approved.statusCode).toBe(200);
    expect(edit.statusCode).toBe(409);
    expect(edit.json().type).toBe('urn:rd-v2:problem:awards-approved');
    // Mock D-ETP stays the source of truth: BI reads the approved Awards, the instructions of Primary Award settlement, from it.
    expect((await biGet(`/v1/auctions/${auction.id}/awards`, biApprover)).json()).toEqual({
      status: 'APPROVED',
      makerId: biOperator.user.id,
      checkerId: biApprover.user.id,
      awards: expect.arrayContaining([
        expect.objectContaining({
          bidder: 'mandiri',
          trancheReference: tranche.trancheReference,
          nominal: '20000000000',
          price: '98.5',
          settlementAmount: '197000000000000', // Rp19.7 bn
          settlementDate: '2027-01-08',
        }),
        expect.objectContaining({ bidder: 'bri', nominal: '5000000000', settlementAmount: '49125000000000' }), // Rp4.9125 bn
      ]),
    });
    expect((await biGet(`/v1/auctions/${auction.id}`)).json().status).toBe('AWARDED');
    expect([fromBri.status, fromMandiri.status]).toEqual(['ACCEPTED', 'ACCEPTED']);
  });
});

describe('mint authorization for a Tranche waits until all its Awards are final (decisions of 2026-12-18)', () => {
  const authorize = (session: Session) => bi.stack.app.inject({ method: 'POST', url: `/v1/tranches/${mintTranche.id}/mint-authorizations`, ...session });
  const decideMint = (id: string, session: Session, decision: 'approve' | 'reject') =>
    bi.stack.app.inject({ method: 'POST', url: `/v1/mint-authorizations/${id}/${decision}`, ...session });

  it('is refused until every Auction of the Tranche has approved Awards; then a BI Approver authorizes the awarded total on the hook, once', async () => {
    const noAuction = await authorize(biOperator);
    const auction = await openAuction({ trancheId: mintTranche.id, participants: ['bri'] });
    await bid('bri', { auctionId: auction.id, nominal: '10000000000', price: '98.25' });
    const whileOpen = await authorize(biOperator);
    detpClock.offsetMs = 2 * hour;
    const awardsUrl = `/v1/auctions/${auction.id}/awards`;
    const [ranked] = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string }[];
    await bi.stack.app.inject({ method: 'PUT', url: awardsUrl, ...biOperator, payload: { awards: [{ bidId: ranked!.id, nominal: '4000000000', price: '98.25' }] } });
    const whileProposed = await authorize(biOperator);
    await bi.stack.app.inject({ method: 'POST', url: `${awardsUrl}/approve`, ...biApprover });

    const proposed = await authorize(biOperator);
    const twice = await authorize(biOperator);
    const byMaker = await decideMint(proposed.json().id, biOperator, 'approve');
    // The reply to the first approval is lost: its outcome is unknown, so it cannot be rejected, only approved again.
    biScript.submitted = [];
    biScript.interrupt = { method: 'sendToHook', after: true };
    const unknown = await decideMint(proposed.json().id, biApprover, 'approve');
    const rejected = await decideMint(proposed.json().id, biApprover, 'reject');
    const approved = await decideMint(proposed.json().id, biApprover, 'approve');
    detpClock.offsetMs = 0;
    const laterAuction = await bi.stack.app.inject({
      method: 'POST',
      url: '/v1/auctions',
      ...biOperator,
      payload: { trancheId: mintTranche.id, settlementDate: '2027-01-08', targetNominal: '1000000000', windowStart: new Date().toISOString(), windowEnd: new Date(Date.now() + hour).toISOString(), method: 'MULTIPLE_PRICE', quote: 'PRICE', participants: ['bri'] },
    });

    for (const refused of [noAuction, whileOpen, whileProposed]) {
      expect(refused.statusCode).toBe(409);
      expect(refused.json().type).toBe('urn:rd-v2:problem:awards-not-final');
    }
    expect(proposed.statusCode).toBe(201);
    expect(proposed.json()).toMatchObject({ trancheId: mintTranche.id, amount: '4000000000', status: 'PENDING_APPROVAL', makerId: biOperator.user.id });
    expect(twice.json().type).toBe('urn:rd-v2:problem:mint-authorization-exists');
    expect(byMaker.statusCode).toBe(403);
    expect([unknown.json().type, rejected.json().type]).toEqual(['urn:rd-v2:problem:approval-outcome-unknown', 'urn:rd-v2:problem:approval-sent']);
    expect(biScript.submitted).toEqual(['sendToHook']);
    expect(approved.json()).toMatchObject({ status: 'APPROVED', checkerId: biApprover.user.id });
    // bi.policy.admin fixed the amount on the Series' hook in raw ledger units: Rp4 bn.
    expect([...scriptedLedger.modules.values()].find((m) => m.authorized.size)?.authorized.get(keccakText(mintTranche.trancheReference))).toBe(40_000_000_000_000n);
    expect(laterAuction.statusCode).toBe(409);
    expect(laterAuction.json().type).toBe('urn:rd-v2:problem:mint-authorized');
  });

  it('approval re-checks the awarded total: an Auction that reached Mock D-ETP after the proposal refuses the approval', async () => {
    const auction = await openAuction({ trancheId: raceTranche.id, participants: ['bri'] });
    await bid('bri', { auctionId: auction.id, nominal: '10000000000', price: '98.25' });
    detpClock.offsetMs = 2 * hour;
    const [ranked] = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string }[];
    await bi.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...biOperator, payload: { awards: [{ bidId: ranked!.id, nominal: '4000000000', price: '98.25' }] } });
    await bi.stack.app.inject({ method: 'POST', url: `/v1/auctions/${auction.id}/awards/approve`, ...biApprover });
    const proposed = await bi.stack.app.inject({ method: 'POST', url: `/v1/tranches/${raceTranche.id}/mint-authorizations`, ...biOperator });
    expect(proposed.statusCode).toBe(201);
    // The race the backend's own check cannot close: an Auction created in Mock D-ETP between proposal and approval.
    const a = await mockDetp.auction(auction.id);
    const { seriesCode, trancheReference, settlementDate, targetNominal, supplyCap, denomination, method, quote, convention, participants } = a;
    await mockDetp.createAuction({ seriesCode, trancheReference, settlementDate, targetNominal, supplyCap, denomination, method, quote, convention, participants, windowStart: new Date(Date.now() + hour).toISOString(), windowEnd: new Date(Date.now() + 3 * hour).toISOString(), actor: biOperator.user.id });

    const approved = await bi.stack.app.inject({ method: 'POST', url: `/v1/mint-authorizations/${proposed.json().id}/approve`, ...biApprover });

    expect(approved.statusCode).toBe(409);
    expect(approved.json().type).toBe('urn:rd-v2:problem:awarded-total-changed');
    expect([...scriptedLedger.modules.values()].some((m) => m.authorized.has(keccakText(raceTranche.trancheReference)))).toBe(false);
  });
});
