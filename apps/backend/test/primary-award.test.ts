// S1: Primary Award DvP settlement (#93, spec §5.6, ADR-0008). BI's and Bank BRI's backends with their peer listeners, the
// real Mock D-ETP and Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD and DFABI core hooks,
// Noto locks and RestrictedAtom. An SRBI Series is deployed, its Tranche approved, an Auction run and its Awards approved;
// the mint authorization then lets BI mint the awarded total to its Custodian Wallet and settle each Award atomically.
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { wibDate } from '../src/business-calendar.ts';
import { mockDetpAdapter } from '../src/mock-detp.ts';
import { apiToken, detpClock, startMockDetp } from '../../../services/mock-detp/test/stack.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';
import { call, clock, signed } from './peer-stack.ts';
import type { Session } from './stack.ts';

const hour = 3_600_000;
const factory = '0x00000000000000000000000000000000000000f1';
const guard = '0x00000000000000000000000000000000000000a1';
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
const unitsPerRupiah = 10_000n;
const forward = ['AWARDED', 'NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED'];

type Stacks = Awaited<ReturnType<typeof startIssuanceStacks>>;
interface PrimaryAward {
  awardReference: string;
  organizationId: string;
  nominal: string;
  settlementAmount: string;
  status: string;
  history: { status: string }[];
  atom: string | null;
  failure: string | null;
  attempt: { status: string; locks: { lockId: string }[] } | null;
}

let detp: Awaited<ReturnType<typeof startMockDetp>>;
let s: Stacks;
let policyAdmin: Session;
let briViewer: Session;
let seriesNoto: string;

beforeAll(async () => {
  detp = await startMockDetp();
  await detp.app.listen({ host: '127.0.0.1', port: 0 });
  const mockDetp = mockDetpAdapter(`http://127.0.0.1:${(detp.app.server.address() as AddressInfo).port}`, apiToken);
  s = await startIssuanceStacks((a) => a, { atomDeadlineMs: hour }, { settlementGuardAddress: guard, atomFactoryAddress: factory, atomDeadlineMs: hour }, { mockDetp });
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
  briViewer = await s.bri.stack.signIn('bank.viewer');

  // Bank BRI holds RD, and BI's RD policy lets its RD Settlement Wallet pay BI's Treasury Wallet.
  s.ledger.fund(s.noto, s.ledger.addressOf('bri', 'bri.rd.settlement'), 50_000_000_000n * unitsPerRupiah);
  for (const [organizationId, wallet] of [['bri', 'bri.rd.settlement'], ['bi', 'bi.rd.treasury']]) {
    const res = await s.bi.stack.app.inject({ method: 'POST', url: '/v1/rd/policy/changes', ...policyAdmin, payload: { change: 'eligibility', organizationId, wallet, eligible: true } });
    expect(res.statusCode).toBe(201);
  }
}, 60_000);

afterAll(async () => {
  await s.stop();
  await detp.stop();
});

afterEach(() => {
  detpClock.offsetMs = 0;
  clock.offsetMs = 0;
});

/** The bid window ends in an hour; its Awards settle on that WIB date, which BI holds them for (spec §5.6). */
const windowEnd = () => new Date(Date.now() + hour);
const today = () => wibDate(new Date());

/** Delivers and processes every pending Business Message between BI and Bank BRI. */
async function exchange() {
  for (let round = 0; round < 3; round++) {
    for (const p of [s.bi, s.bri]) await p.deliver();
    for (const p of [s.bi, s.bri]) await p.process();
  }
}

const biPost = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
const biGet = (url: string, session = s.biOperator) => s.bi.stack.app.inject({ method: 'GET', url, cookies: session.cookies });
const briGet = (url: string, session = s.briOperator) => s.bri.stack.app.inject({ method: 'GET', url, cookies: session.cookies });
const awardsAt = async (side: 'bi' | 'bri') => ((side === 'bi' ? await biGet('/v1/primary-awards') : await briGet('/v1/primary-awards')).json() as PrimaryAward[]);

/** Exchanges messages until both sides show the Award in a status `done` accepts. */
async function settle(awardReference: string, done: (status: string) => boolean) {
  for (let i = 0; i < 400; i++) {
    await exchange();
    const [bi, bri] = await Promise.all([awardsAt('bi'), awardsAt('bri')]);
    const [a, b] = [bi.find((w) => w.awardReference === awardReference), bri.find((w) => w.awardReference === awardReference)];
    if (a && b && done(a.status) && done(b.status)) return { bi: a, bri: b };
    await new Promise((r) => setTimeout(r, 10));
  }
  const [bi, bri] = await Promise.all([awardsAt('bi'), awardsAt('bri')]);
  throw new Error(`the Award never settled: ${JSON.stringify({ bi, bri })}`);
}

/** A deployed SRBI Series (Denomination Rp1 bn) with an approved Tranche of Rp50 bn. */
async function deployedSeries(n: number) {
  const product = (await biPost('/v1/products', s.biOperator, { name: `SRBI ${n}`, preset: 'SRBI', contractModule: 'discount-module/1.0.0' })).json();
  const series = (
    await biPost('/v1/series', s.biOperator, { productId: product.id, terms: { name: `SRBI award ${n}`, tokenSymbol: `SRBIW${n}`, issueDate: today(), maturityDate: '2027-07-09' } })
  ).json();
  await biPost(`/v1/series/${series.id}/submit`, s.biOperator);
  await biPost(`/v1/series/${series.id}/approve`, s.biApprover);
  const instance = (await biPost('/v1/asset-instances', s.biOperator, { seriesId: series.id })).json();
  await biPost(`/v1/asset-instances/${instance.id}/submit`, s.biOperator);
  await biPost(`/v1/asset-instances/${instance.id}/approve`, s.biApprover);
  const active = await until(async () => (await biGet(`/v1/asset-instances/${instance.id}`)).json(), (i) => i.status === 'ACTIVE');
  const proposed = (await biPost(`/v1/series/${series.id}/tranches`, s.biOperator, { cap: '50000000000' })).json();
  const tranche = (await biPost(`/v1/tranches/${proposed.id}/approve`, s.biApprover)).json();
  // Bank BRI learns of the Series from AssetRegistry.
  await until(async () => (await briGet('/v1/asset-registry')).json().items, (items: { seriesCode: string; status: string }[]) => items.some((i) => i.seriesCode === active.seriesCode && i.status === 'ACTIVE'));
  return { tranche: tranche as { id: string; trancheReference: string }, noto: active.noto as string };
}

/** An Auction for Bank BRI; its bid of `nominal` at 98.25 is awarded in full and approved. Returns the Award. */
async function awarded(tranche: { id: string }, nominal: string, settlementDate = wibDate(windowEnd())) {
  const auction = (
    await biPost('/v1/auctions', s.biOperator, {
      trancheId: tranche.id,
      settlementDate,
      targetNominal: '30000000000',
      windowStart: new Date(Date.now() - 60_000).toISOString(),
      windowEnd: windowEnd().toISOString(),
      method: 'MULTIPLE_PRICE',
      quote: 'PRICE',
      participants: ['bri'],
    })
  ).json();
  await exchange();
  const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'auction.bid', payload: { auctionId: auction.id, nominal, price: '98.25' } } });
  await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
  await exchange();
  detpClock.offsetMs = 2 * hour;
  const [bid] = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string }[];
  await s.bi.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...s.biOperator, payload: { awards: [{ bidId: bid!.id, nominal, price: '98.25' }] } });
  const approved = (await biPost(`/v1/auctions/${auction.id}/awards/approve`, s.biApprover)).json();
  detpClock.offsetMs = 0;
  return approved.awards[0] as { awardReference: string; nominal: string; settlementAmount: string };
}

/** A BI Operator proposes the Tranche's mint authorization, a BI Approver approves it; the clock reaches the settlement date. */
async function authorizeMint(tranche: { id: string }) {
  clock.offsetMs = hour;
  const proposed = await biPost(`/v1/tranches/${tranche.id}/mint-authorizations`, s.biOperator);
  expect(proposed.statusCode).toBe(201);
  const approved = await biPost(`/v1/mint-authorizations/${proposed.json().id}/approve`, s.biApprover);
  expect(approved.statusCode).toBe(200);
  return approved.json() as { id: string };
}

describe('a Primary Award settles as one atomic DvP between BI and Bank BRI', () => {
  let award: { awardReference: string; nominal: string; settlementAmount: string };
  let settled: Awaited<ReturnType<typeof settle>>;

  beforeAll(async () => {
    const series = await deployedSeries(1);
    seriesNoto = series.noto;
    award = await awarded(series.tranche, '10000000000');
    // Nothing is minted or notified before the mint authorization: the Awards of the Tranche are not final for BI yet.
    await exchange();
    expect(await awardsAt('bi')).toEqual([]);
    const mint = await authorizeMint(series.tranche);
    settled = await settle(award.awardReference, (status) => status === 'SETTLED');
    // The mint itself is BI's canonical evidence: shown with the authorization.
    const authorizations = (await biGet('/v1/mint-authorizations')).json() as { id: string; minted: { transactionHash: string } | null }[];
    expect(authorizations.find((m) => m.id === mint.id)!.minted).toMatchObject({ transactionHash: expect.stringMatching(/^0x/) });
  }, 60_000);

  it('AC-07.1: bi.dfabi.minter mints the total approved Award Nominal to bi.custodian once, by Tranche Reference', async () => {
    const hooks = [...s.ledger.hooks].filter(([, h]) => h.kind === 'dfabi' && h.noto === seriesNoto);
    expect(hooks).toHaveLength(1);
    expect(s.ledger.minters.get(hooks[0]![0])).toEqual([s.ledger.addressOf('bi', 'bi.dfabi.minter')]);
    // Minted Rp10 bn to the custodian; all of it went to Bank BRI.
    expect(await s.ledger.balances.get(seriesNoto)?.get(s.ledger.addressOf('bi', 'bi.custodian'))).toBe(0n);
  });

  it('both sides follow AWARDED → … → SETTLED, the status coming from their own node', async () => {
    expect(settled.bi.history.map((h) => h.status)).toEqual(forward);
    // Bank BRI first hears of the Award in the notification; it never executes, BI does.
    expect(settled.bri.history.map((h) => h.status)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'LEDGER_SETTLED', 'SETTLED']);
    expect(settled.bi.attempt).toMatchObject({ status: 'SETTLED' });
    expect(settled.bri.attempt).toMatchObject({ status: 'SETTLED' });
    expect(settled.bi.atom).toBe(settled.bri.atom);
    expect(s.ledger.atoms.get(settled.bi.atom!)!.status).toBe('EXECUTED');
  });

  it('the atom spends the DFABI leg bi.custodian → bri.dfabi.holding and the RD leg bri.rd.settlement → bi.rd.treasury, after the settlement guard', async () => {
    const atom = s.ledger.atoms.get(settled.bi.atom!)!;
    expect(atom.legs.map((l) => l.noto)).toEqual([seriesNoto, s.noto]);
    const locks = atom.legs.map((l) => s.ledger.locks.get(l.lockId)!);
    expect(locks[0]).toMatchObject({ owner: s.ledger.addressOf('bi', 'bi.custodian'), recipients: [{ to: s.ledger.addressOf('bri', 'bri.dfabi.holding'), amount: BigInt(award.nominal) * unitsPerRupiah }] });
    expect(locks[1]).toMatchObject({ owner: s.ledger.addressOf('bri', 'bri.rd.settlement'), recipients: [{ to: s.ledger.addressOf('bi', 'bi.rd.treasury'), amount: BigInt(award.settlementAmount) }] });
    expect(s.ledger.atomSettlements.get(settled.bi.atom!)).toMatchObject({ kind: 'PRIMARY', tradeCommitment: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
  });

  it("after finality Bank BRI's DFABI Holding Wallet and BI's Treasury Wallet show the new balances from canonical state; the rest is issuer inventory", async () => {
    const holdings = (await briGet('/v1/dfabi/balances', briViewer)).json();
    expect(holdings).toContainEqual(expect.objectContaining({ noto: seriesNoto, wallet: 'bri.dfabi.holding', balance: (BigInt(award.nominal) * unitsPerRupiah).toString() }));
    expect((await biGet('/v1/rd/balance')).json()).toEqual({ wallet: 'bi.rd.treasury', balance: award.settlementAmount });
    expect((await biGet('/v1/dfabi/balances')).json()).toContainEqual(
      expect.objectContaining({ noto: seriesNoto, issuerInventory: '0', circulatingSupply: (BigInt(award.nominal) * unitsPerRupiah).toString() }),
    );
  });

  it('AC-07.2: one Award yields at most one settlement: the notification again changes nothing', async () => {
    const before = await awardsAt('bri');
    const notice = (await s.bri.stack.pool.query("SELECT envelope FROM inbox_message WHERE message_type = 'award.notification'")).rows[0].envelope;
    const again = await call(s.bri.url, s.biCreds, 'POST', '/v1/messages', signed(s.biCreds, 'bri', { messageType: 'award.notification', payload: notice.payload }));
    expect(again.status).toBe(202);
    await exchange();
    expect(await awardsAt('bri')).toEqual(before);
    expect([...s.ledger.atoms.values()].filter((a) => a.status === 'EXECUTED')).toHaveLength(1);
  });
});

describe('the bank delegates only after verifying the atom (AC-07.2, T15)', () => {
  it('an atom that does not let Bank BRI execute and cancel is never delegated to; recovery returns both legs and the Award ends CANCELLED', async () => {
    const series = await deployedSeries(2);
    const award = await awarded(series.tranche, '5000000000');
    // Bank BRI prepares its leg; BI's atom is held in its node's queue and a forged atom message, signed by BI's key, comes first.
    s.biScript.queue = 'createAtom';
    await authorizeMint(series.tranche);
    const prepared = await settle(award.awardReference, (status) => status === 'PREPARED');
    expect(prepared.bri.status).toBe('PREPARED');
    const forged = '0x00000000000000000000000000000000000000fe';
    s.ledger.atoms.set(forged, { status: 'PENDING', legs: [], releases: [], executors: [], cancellers: [] });
    const res = await call(s.bri.url, s.biCreds, 'POST', '/v1/messages', signed(s.biCreds, 'bri', { messageType: 'award.atom', payload: { awardReference: award.awardReference, atom: forged } }));
    expect(res.status).toBe(202);
    await s.bri.process();

    const refused = await until(async () => (await awardsAt('bri')).find((w) => w.awardReference === award.awardReference)!, (w) => !!w.failure);
    expect(refused).toMatchObject({ status: 'PREPARED', atom: forged });
    expect(refused.failure).toMatch(/cannot execute/);
    const rdLock = s.ledger.locks.get(refused.attempt!.locks[0]!.lockId)!;
    expect(rdLock.spender).not.toBe(forged);

    // Past the deadline and grace period, each side's Recovery Engine returns its own lock: nothing settled.
    clock.offsetMs += 3 * hour;
    s.biScript.queue = undefined;
    s.ledger.flush();
    try {
      const ended = await settle(award.awardReference, (status) => status === 'CANCELLED');
      expect(ended.bi.attempt).toMatchObject({ status: 'CANCELLED' });
      expect(rdLock.active).toBe(false);
      expect(s.ledger.balances.get(series.noto)?.get(s.ledger.addressOf('bi', 'bi.custodian'))).toBe(BigInt(award.nominal) * unitsPerRupiah);
    } finally {
      clock.offsetMs = 0;
    }
  }, 60_000);
});

describe('BI holds a Primary Award until its settlement date (spec §5.6)', () => {
  it('an Award settling tomorrow stays AWARDED with nothing locked; on its settlement date it settles', async () => {
    const series = await deployedSeries(3);
    const tomorrow = wibDate(new Date(Date.now() + 24 * hour));
    const award = await awarded(series.tranche, '1000000000', tomorrow);
    await authorizeMint(series.tranche);
    clock.offsetMs = 0;
    const held = await until(async () => (await awardsAt('bi')).find((w) => w.awardReference === award.awardReference), (w) => !!w?.failure);
    for (let i = 0; i < 5; i++) await exchange();
    const still = (await awardsAt('bi')).find((w) => w.awardReference === award.awardReference)!;
    expect(still).toMatchObject({ status: 'AWARDED', attempt: null });
    expect(held.failure).toMatch(new RegExp(`settlement date ${tomorrow}`));
    expect((await awardsAt('bri')).find((w) => w.awardReference === award.awardReference)).toBeUndefined();
    expect(s.ledger.balances.get(series.noto)?.get(s.ledger.addressOf('bi', 'bi.custodian'))).toBe(BigInt(award.nominal) * unitsPerRupiah);

    // On the settlement date (09:00 WIB) the hold ends and D_trade starts from then.
    clock.offsetMs = Date.parse(`${tomorrow}T09:00:00+07:00`) - Date.now();
    const done = await settle(award.awardReference, (status) => status === 'SETTLED');
    expect(new Date((done.bi as unknown as { deadline: string }).deadline).getTime()).toBeGreaterThan(Date.parse(`${tomorrow}T09:00:00+07:00`));
  }, 60_000);
});
