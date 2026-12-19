// S1: Primary Award DvP settlement (#93, spec §5.6, ADR-0008). BI's and Bank BRI's backends with their peer listeners, the
// real Mock D-ETP and Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD and DFABI core hooks,
// Noto locks and RestrictedAtom. An SRBI Series is deployed, its Tranche approved, an Auction run and its Awards approved;
// the mint authorization then lets BI mint the awarded total to its Custodian Wallet and settle each Award atomically.
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { wibDate } from '../src/business-calendar.ts';
import { mockDetpAdapter } from '../src/mock-detp.ts';
import type { MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, detpClock, startMockDetp } from '../../../services/mock-detp/test/stack.ts';
import { refuseFirstTries, retriedWrites, startIssuanceStacks, until } from './issuance-stacks.ts';
import { call, clock, signed } from './peer-stack.ts';
import type { Session } from './stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';

const hour = 3_600_000;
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
  dfabiLockId: string | null;
  failure: string | null;
  attempt: { status: string; locks: { lockId: string }[] } | null;
}

let detp: Awaited<ReturnType<typeof startMockDetp>>;
let s: Stacks;
let policyAdmin: Session;
let briViewer: Session;
let seriesNoto: string;
let creditsFail = false;
let awardsHidden = false;

beforeAll(async () => {
  detp = await startMockDetp();
  await detp.app.listen({ host: '127.0.0.1', port: 0 });
  const adapter = mockDetpAdapter(`http://127.0.0.1:${(detp.app.server.address() as AddressInfo).port}`, apiToken);
  // While `awardsHidden` is set, BI cannot read an Auction's bids from Mock D-ETP, so its Awards are not discovered yet.
  const mockDetp = { ...adapter, bids: (auctionId: string) => (awardsHidden ? Promise.reject(new Error('Mock D-ETP unreachable (scripted)')) : adapter.bids(auctionId)) };
  // While `creditsFail` is set, Mock RTGS cannot be reached for a credit: nothing is booked.
  const rtgs = (a: MockRtgsAdapter): MockRtgsAdapter => ({ ...a, move: (r) => (creditsFail && r.type === 'credit' ? Promise.reject(new Error('Mock RTGS unreachable (scripted)')) : a.move(r)) });
  s = await startIssuanceStacks(rtgs, { atomDeadlineMs: hour }, { atomDeadlineMs: hour, reconciliationIntervalMs: 300 }, { mockDetp });
  await refuseFirstTries(s, '(dfabi-mint|dfabi-eligibility|dfabi-inventory-burn|proceeds-sweep|dfabi-pause)/.+');
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
  briViewer = await s.bri.stack.signIn('bank.viewer');

  // Bank BRI holds RD, and BI's RD policy lets its RD Settlement Wallet pay BI's Treasury Wallet.
  const requestId = await s.requestIssuance('500000000000000'); // Rp50 bn, funded in Mock RTGS: T = S
  await exchange();
  await s.biUntil(requestId, (c) => c.status === 'ISSUED');
  await exchange();
  for (const [organizationId, wallet] of [['bri', 'bri.rd.settlement'], ['bi', 'bi.rd.treasury']]) {
    expect(await approvedRdPolicyChange(s.bi.stack.app, policyAdmin, s.biApprover, { change: 'eligibility', organizationId, wallet, eligible: true })).not.toBeNull();
  }
}, 60_000);

afterAll(async () => {
  expect(await retriedWrites(s)).toEqual(['dfabi-eligibility/bri', 'dfabi-eligibility/custodian', 'dfabi-inventory-burn', 'dfabi-mint', 'dfabi-pause', 'proceeds-sweep/authorize', 'proceeds-sweep/burn']);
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

  it('writes an audit event for each automatic eligibility grant: the custodian and the winning Holding Wallet', async () => {
    const supervisor = await s.bi.stack.signIn('bi.supervisor');
    const events: { action: string; target: string | null }[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: typeof events; nextCursor: string | null } = (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/audit-events?limit=100${cursor ? `&cursor=${cursor}` : ''}`, cookies: supervisor.cookies })).json();
      events.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const grants = events.filter((e) => e.action === 'grant-dfabi-eligibility').map((e) => e.target);
    expect(grants.filter((t) => t?.includes('bi.custodian for Tranche'))).toHaveLength(1);
    expect(grants.filter((t) => t?.includes(`bri.dfabi.holding for Award ${award.awardReference}`))).toHaveLength(1);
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

  it('reconciles the Series after settlement; a mirror difference raises its own incident and pauses only that Series until a lift (AC-14.1, #105)', async () => {
    type Run = { id: string; findings: { scope: string; subject: string | null; class: string; incidentId: string | null; detail: Record<string, unknown> }[] };
    const [supervisor, policyAdmin] = await Promise.all([s.bi.stack.signIn('bi.supervisor'), s.bi.stack.signIn('bi.policy-admin')]);
    const runs = async () => (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=20', cookies: supervisor.cookies })).json().items as Run[];
    const nextRun = async (done: (r: Run) => boolean) => {
      const before = new Set((await runs()).map((r) => r.id));
      return (await until(runs, (rs) => rs.some((r) => !before.has(r.id) && done(r)))).find((r) => !before.has(r.id) && done(r))!;
    };
    // Minted = finalized Awards = circulating supply; nothing settling, every attempt's lock and atom ended.
    expect((await nextRun(() => true)).findings).toEqual([]);

    const [, hook] = [...s.ledger.hooks].find(([, h]) => h.kind === 'dfabi' && h.noto === seriesNoto)!;
    const holding = s.ledger.addressOf('bri', 'bri.dfabi.holding');
    hook.mirror.set(holding, hook.mirror.get(holding)! + 1n);
    const found = await nextRun((r) => r.findings.some((f) => f.scope === 'DFABI_MIRROR' && f.class === 'MISMATCH'));
    const mirror = found.findings.find((f) => f.scope === 'DFABI_MIRROR')!;
    expect(mirror.incidentId).not.toBeNull();
    expect(found.findings.filter((f) => f.scope === 'RD_SUPPLY' || f.scope === 'RD_MIRROR')).toEqual([]); // not the conversion pause
    await until(async () => hook.paused, (paused) => paused);
    expect(s.ledger.hooks.get(s.hook)!.conversionPaused).toBe(false);

    hook.mirror.set(holding, hook.mirror.get(holding)! - 1n);
    const [held] = (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/dfabi/pauses', cookies: policyAdmin.cookies })).json() as { id: string; seriesCode: string; incidentId: string | null }[];
    expect(held).toMatchObject({ seriesCode: mirror.subject, incidentId: mirror.incidentId });
    const lift = await s.bi.stack.app.inject({
      method: 'POST',
      url: '/v1/instructions',
      ...policyAdmin,
      payload: { operation: 'dfabi.pause.lift', payload: { seriesCode: mirror.subject, reason: 'Checked', pauseId: held!.id } },
    });
    expect(lift.statusCode).toBe(201);
    expect((await s.bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${lift.json().id}/approve`, ...policyAdmin })).statusCode).toBe(403);
    const approved = await s.bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${lift.json().id}/approve`, ...s.biApprover });
    expect(approved.json()).toMatchObject({ status: 'approved', from: 'bi.policy.admin', method: 'setPaused' });
    await until(async () => hook.paused, (paused) => !paused);
  });
});

describe('the DFABI mint write is keyed by its mint authorization, not by the Tranche Reference', () => {
  it("a node that already holds another deployment's mint under the same Tranche Reference still mints this Tranche", async () => {
    const series = await deployedSeries(11);
    // Another BI deployment with its own application database (an S3 run, a rebuilt stack) on the same node numbered its
    // Tranche the same way and wrote its mint under that reference: the node answers that key with the old transaction.
    s.ledger.receipts.set(`dfabi-mint/${series.tranche.trancheReference}`, { transactionId: '0x01', transactionHash: `0x${'ab'.repeat(32)}`, blockNumber: 1 });
    const award = await awarded(series.tranche, '1000000000');
    await authorizeMint(series.tranche);
    expect((await settle(award.awardReference, (status) => status === 'SETTLED')).bi.status).toBe('SETTLED');
  }, 30_000);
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
    const res = await call(s.bri.url, s.biCreds, 'POST', '/v1/messages', signed(s.biCreds, 'bri', { messageType: 'award.atom', payload: { awardReference: award.awardReference, atom: forged, transactionHash: `0x${'ab'.repeat(32)}` } }));
    expect(res.status).toBe(202);
    await s.bri.process();

    const refused = await until(async () => (await awardsAt('bri')).find((w) => w.awardReference === award.awardReference)!, (w) => !!w.failure);
    expect(refused).toMatchObject({ status: 'PREPARED', atom: forged });
    expect(refused.failure).toMatch(/no leg spends lock/);
    // A contract the factory never deployed is refused whatever its getters say (spec §5.0).
    expect(refused.failure).toMatch(/the atom factory did not deploy this address/);
    expect(refused.failure).toMatch(/the code at this address is not RestrictedAtom/);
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
    expect(held!.failure).toMatch(new RegExp(`settlement date ${tomorrow}`));
    expect((await awardsAt('bri')).find((w) => w.awardReference === award.awardReference)).toBeUndefined();
    expect(s.ledger.balances.get(series.noto)?.get(s.ledger.addressOf('bi', 'bi.custodian'))).toBe(BigInt(award.nominal) * unitsPerRupiah);

    // On the settlement date (09:00 WIB) the hold ends and D_trade starts from then.
    clock.offsetMs = Date.parse(`${tomorrow}T09:00:00+07:00`) - Date.now();
    const done = await settle(award.awardReference, (status) => status === 'SETTLED');
    expect(new Date((done.bi as unknown as { deadline: string }).deadline).getTime()).toBeGreaterThan(Date.parse(`${tomorrow}T09:00:00+07:00`));
  }, 60_000);
});

describe('Primary Award recovery by lock state (spec §5.6, §9.3, AC-07.3, T16-B)', () => {
  const raw = (nominal: string) => BigInt(nominal) * unitsPerRupiah;
  const custodianHolds = (noto: string) => s.ledger.balances.get(noto)?.get(s.ledger.addressOf('bi', 'bi.custodian')) ?? 0n;
  const briRd = () => s.ledger.balances.get(s.noto)?.get(s.ledger.addressOf('bri', 'bri.rd.settlement')) ?? 0n;
  const at = async (side: 'bi' | 'bri', ref: string) => (await awardsAt(side)).find((w) => w.awardReference === ref);
  const cancel = (ref: string, session = s.briOperator) => s.bri.stack.app.inject({ method: 'POST', url: `/v1/primary-awards/${ref}/cancel`, ...session });
  /** Exchanges messages until `done` holds for both sides' views of the Award. */
  async function reach(ref: string, done: (bi?: PrimaryAward, bri?: PrimaryAward) => boolean) {
    for (let i = 0; i < 400; i++) {
      await exchange();
      const [bi, bri] = [await at('bi', ref), await at('bri', ref)];
      if (done(bi, bri)) return { bi: bi!, bri: bri! };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`never reached: ${JSON.stringify({ bi: await at('bi', ref), bri: await at('bri', ref) })}`);
  }
  const ended = ['SETTLED', 'CANCELLED', 'FAILED'];
  const statuses = (w: PrimaryAward) => w.history.map((h) => h.status);

  afterEach(() => {
    s.biScript.queue = undefined;
    s.briScript.queue = undefined;
    s.briScript.down = false;
    s.ledger.flush();
    s.ledger.now = () => Date.now();
  });

  it("the bank checks BI's figures against its own bid and the Auction announcement: a price other than its bid, another settlement amount or date is refused", async () => {
    const series = await deployedSeries(12);
    const award = await awarded(series.tranche, '1000000000');
    // What the bank holds disagrees with BI's figures, as it would if BI's message did: its bid named Rp98.00, the
    // announcement another settlement date and a coupon convention that accrues interest.
    const bank = s.bri.stack.pool;
    const { rows } = await bank.query<{ id: string }>("SELECT a.id FROM auction a WHERE a.announcement->>'trancheReference' = $1", [series.tranche.trancheReference]);
    await bank.query("UPDATE bid SET price = '98' WHERE auction_id = $1", [rows[0]!.id]);
    await bank.query(
      `UPDATE auction SET announcement = announcement || jsonb_build_object('settlementDate', '2030-01-02', 'convention', announcement->'convention' || '{"type": "fixed-coupon-act-act-icma", "issueDate": "2026-01-15", "couponRate": "6", "firstCouponDate": "2026-07-15"}'::jsonb) WHERE id = $1`,
      [rows[0]!.id],
    );
    await authorizeMint(series.tranche);

    const refused = await reach(award.awardReference, (bi, bri) => bri?.status === 'CANCELLING' || ended.includes(bri?.status ?? ''));
    expect(refused.bri.failure).toMatch(/refused the Award before locking anything/);
    expect(refused.bri.failure).toMatch(/price 98.25 is not the bid's 98/);
    expect(refused.bri.failure).toMatch(/settlement date .* is not the announced 2030-01-02/);
    expect(refused.bri.failure).toMatch(/settlement amount .* is not the .* the convention gives/);
    s.ledger.flush();
    await reach(award.awardReference, (bi, bri) => ended.includes(bi?.status ?? '') && ended.includes(bri?.status ?? ''));
  }, 60_000);

  it('not locked / prepared, not delegated: a bank refusal reaches BI, which recovers its leg at once; neither side ends while that lock is active', async () => {
    const series = await deployedSeries(4);
    const award = await awarded(series.tranche, '1000000000');
    const rdBefore = briRd();
    await authorizeMint(series.tranche);
    const notified = await until(async () => at('bi', award.awardReference), (w) => w?.status === 'NOTIFIED');
    // The prepared DFABI output does not pay the Award Nominal: the bank refuses before it locks anything.
    s.ledger.states.get(s.ledger.locks.get(notified!.dfabiLockId!)!.outputs![0]!)!.amount = 1n;
    s.biScript.queue = 'delegateLock'; // BI's recovery (§9.4: delegate to itself) waits in its node's queue

    const stopped = await reach(award.awardReference, (bi, bri) => bi?.status === 'CANCELLING' && bri?.status === 'CANCELLING');
    expect(stopped.bri.failure).toMatch(/refused the Award before locking anything/);
    expect(stopped.bi.failure).toMatch(/Bank bri refused the Award/);
    for (let i = 0; i < 5; i++) await exchange();
    expect((await at('bri', award.awardReference))!.status).toBe('CANCELLING');
    expect((await at('bi', award.awardReference))!.status).toBe('CANCELLING');
    expect(s.ledger.locks.get(notified!.dfabiLockId!)!.active).toBe(true);

    s.biScript.queue = undefined;
    s.ledger.flush();
    const done = await reach(award.awardReference, (bi, bri) => ended.includes(bi?.status ?? '') && ended.includes(bri?.status ?? ''));
    expect(done.bi.status).toBe('CANCELLED');
    expect(done.bri.status).toBe('FAILED');
    expect(statuses(done.bri)).toEqual(['NOTIFIED', 'CANCELLING', 'FAILED']);
    expect(statuses(done.bi)).toEqual(['AWARDED', 'NOTIFIED', 'CANCELLING', 'CANCELLED']);
    expect(s.ledger.locks.get(notified!.dfabiLockId!)!.active).toBe(false);
    expect(custodianHolds(series.noto)).toBe(raw(award.nominal));
    expect(briRd()).toBe(rdBefore);
    expect(clock.offsetMs).toBe(hour); // well before D_trade: nobody waited for it
  }, 60_000);

  it('one leg delegated (T16-B): the bank cancels the atom, which releases its delegated leg, and the Recovery Engine recovers the other', async () => {
    const series = await deployedSeries(5);
    const award = await awarded(series.tranche, '1000000000');
    const rdBefore = briRd();
    s.biScript.queue = 'delegateLock'; // BI's delegation never lands before the cancellation
    await authorizeMint(series.tranche);
    const delegated = await reach(award.awardReference, (_bi, bri) => s.ledger.queued.size > 0 && !!bri?.atom && !!bri.attempt && s.ledger.locks.get(bri.attempt.locks.find((l) => s.ledger.locks.get(l.lockId)?.owner === s.ledger.addressOf('bri', 'bri.rd.settlement'))?.lockId ?? '')?.spender === bri.atom);
    expect(delegated.bri.status).toBe('DELEGATING');

    expect((await cancel(award.awardReference)).statusCode).toBe(202);
    const cancelled = await until(async () => s.ledger.atoms.get(delegated.bri.atom!)!.status, (status) => status === 'CANCELLED');
    expect(cancelled).toBe('CANCELLED');
    // BI's leg is still prepared and undelegated: the bank's Award does not end while it is locked.
    for (let i = 0; i < 3; i++) await exchange();
    expect((await at('bri', award.awardReference))!.status).toBe('CANCELLING');

    // BI's delegation lands late, to the cancelled atom: its Recovery Engine retries the release.
    s.biScript.queue = undefined;
    s.ledger.flush();
    const done = await reach(award.awardReference, (bi, bri) => ended.includes(bi?.status ?? '') && ended.includes(bri?.status ?? ''));
    expect(done.bi.status).toBe('CANCELLED');
    expect(done.bri.status).toBe('CANCELLED');
    expect(statuses(done.bri)).toContain('CANCELLING');
    const recovered = (w: PrimaryAward) => Object.keys((w.attempt as unknown as { transactions: object }).transactions);
    expect(recovered(done.bri)).toContain('recover/cancel-atom');
    // Either canceller of the atom may retry the release of the late-delegated leg (spec §9.3, "release failed").
    expect([...recovered(done.bi), ...recovered(done.bri)]).toContainEqual(expect.stringMatching(/^recover\/retry-release\//));
    expect(custodianHolds(series.noto)).toBe(raw(award.nominal));
    expect(briRd()).toBe(rdBefore);
  }, 60_000);

  it('both legs delegated: the bank cancels the atom, which returns both legs; BI ends once its execution is refused', async () => {
    const series = await deployedSeries(6);
    const award = await awarded(series.tranche, '1000000000');
    const rdBefore = briRd();
    s.biScript.queue = 'executeAtom';
    await authorizeMint(series.tranche);
    const delegated = await reach(award.awardReference, (bi, bri) => bi?.status === 'EXECUTING' && bri?.status === 'DELEGATED' && s.ledger.queued.size > 0);

    expect((await cancel(award.awardReference)).statusCode).toBe(202);
    const bank = await reach(award.awardReference, (_bi, bri) => bri?.status === 'CANCELLED');
    expect(s.ledger.atoms.get(delegated.bi.atom!)!.status).toBe('CANCELLED');
    expect(briRd()).toBe(rdBefore);
    expect(statuses(bank.bri)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'CANCELLING', 'CANCELLED']);

    s.biScript.queue = undefined;
    s.ledger.flush(); // BI's execution lands after the cancellation: reverted
    const done = await reach(award.awardReference, (bi) => ended.includes(bi?.status ?? ''));
    expect(done.bi.status).toBe('CANCELLED');
    expect(custodianHolds(series.noto)).toBe(raw(award.nominal));
  }, 60_000);

  it('atom expired: past D_trade its execution is refused, and recovery cancels it', async () => {
    const series = await deployedSeries(7);
    const award = await awarded(series.tranche, '1000000000');
    const rdBefore = briRd();
    s.biScript.queue = 'executeAtom';
    await authorizeMint(series.tranche);
    const delegated = await reach(award.awardReference, (bi, bri) => bi?.status === 'EXECUTING' && bri?.status === 'DELEGATED' && s.ledger.queued.size > 0);

    // Besu time passes D_trade: the queued execution reaches the ledger and the settlement guard refuses it.
    s.ledger.now = () => clock.now().getTime() + hour + 10 * 60_000;
    s.biScript.queue = undefined;
    s.ledger.flush();
    expect([...s.ledger.failures.values()]).toContain('reverted: DeadlinePassed');
    clock.offsetMs += hour + 10 * 60_000; // the backends follow, past the grace period
    const done = await reach(award.awardReference, (bi, bri) => ended.includes(bi?.status ?? '') && ended.includes(bri?.status ?? ''));
    expect(done.bi.status).toBe('CANCELLED');
    expect(done.bri.status).toBe('CANCELLED');
    expect(s.ledger.atoms.get(delegated.bi.atom!)!.status).toBe('CANCELLED');
    expect(custodianHolds(series.noto)).toBe(raw(award.nominal));
    expect(briRd()).toBe(rdBefore);
  }, 60_000);

  it('atom final: a cancellation that comes too late never ends the Award CANCELLED or FAILED; it settles', async () => {
    const series = await deployedSeries(8);
    const award = await awarded(series.tranche, '1000000000');
    s.biScript.queue = 'executeAtom';
    await authorizeMint(series.tranche);
    await reach(award.awardReference, (bi, bri) => bi?.status === 'EXECUTING' && bri?.status === 'DELEGATED' && s.ledger.queued.size > 0);
    // The atom executes while Bank BRI's node is unreachable; its Operator cancels before the bank has seen it.
    s.briScript.down = true;
    s.biScript.queue = undefined;
    s.ledger.flush();
    expect((await cancel(award.awardReference)).statusCode).toBe(202);
    s.briScript.down = false;
    const done = await reach(award.awardReference, (bi, bri) => bi?.status === 'SETTLED' && bri?.status === 'SETTLED');
    expect(statuses(done.bri)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'CANCELLING', 'LEDGER_SETTLED', 'SETTLED']);
    // Once final, there is nothing left to cancel.
    expect((await cancel(award.awardReference)).statusCode).toBe(409);
  }, 60_000);

  it('locked, not prepared: past D_trade recovery prepares the lock back to its owner and returns it', async () => {
    const series = await deployedSeries(9);
    const award = await awarded(series.tranche, '1000000000');
    s.biScript.queue = 'prepareUnlock';
    await authorizeMint(series.tranche);
    await until(async () => at('bi', award.awardReference), (w) => w?.attempt?.locks.length === 1);
    // The queued prepare then reverts: the bank's DFABI Holding Wallet is no longer eligible.
    [...s.ledger.hooks.values()].find((h) => h.noto === series.noto)!.eligible.delete(s.ledger.addressOf('bri', 'bri.dfabi.holding'));
    s.biScript.queue = undefined;
    s.ledger.flush();
    clock.offsetMs += hour + 10 * 60_000;
    const done = await until(async () => at('bi', award.awardReference), (w) => ended.includes(w?.status ?? ''));
    expect(done!.status).toBe('CANCELLED');
    // Never notified: the Award went from AWARDED (through RECOVERY_PENDING, if a pass saw it first) to CANCELLED.
    expect(statuses(done!)).not.toContain('NOTIFIED');
    expect(Object.keys((done!.attempt as unknown as { transactions: object }).transactions).some((k) => k.startsWith('recover/prepare/'))).toBe(true);
    expect(custodianHolds(series.noto)).toBe(raw(award.nominal));
    expect(await at('bri', award.awardReference)).toBeUndefined(); // never notified
  }, 60_000);
});

describe('Unsold inventory: BI burns it once distribution is terminal (spec §5.6, AC-07.3)', () => {
  interface Burn {
    id: string;
    trancheId: string;
    trancheReference: string;
    amount: string;
    settled: string;
    status: string;
    burned: { transactionHash: string } | null;
    failure: string | null;
  }
  interface Finding {
    scope: string;
    subject: string | null;
    class: string;
    detail: Record<string, string>;
  }
  const raw = (nominal: string) => BigInt(nominal) * unitsPerRupiah;
  const custodian = () => s.ledger.addressOf('bi', 'bi.custodian');
  const at = async (side: 'bi' | 'bri', ref: string) => (await awardsAt(side)).find((w) => w.awardReference === ref);
  const propose = (tranche: { id: string }) => biPost(`/v1/tranches/${tranche.id}/inventory-burns`, s.biOperator);
  const ended = ['SETTLED', 'CANCELLED', 'FAILED'];
  let supervisor: Session;

  /** One Auction for Bank BRI with two bids, Rp1 bn at 98.25 and Rp2 bn at 98.00, both awarded in full. */
  async function twoAwards(tranche: { id: string }) {
    const auction = (
      await biPost('/v1/auctions', s.biOperator, {
        trancheId: tranche.id,
        settlementDate: wibDate(windowEnd()),
        targetNominal: '30000000000',
        windowStart: new Date(Date.now() - 60_000).toISOString(),
        windowEnd: windowEnd().toISOString(),
        method: 'MULTIPLE_PRICE',
        quote: 'PRICE',
        participants: ['bri'],
      })
    ).json();
    await exchange();
    for (const [nominal, price] of [['1000000000', '98.25'], ['2000000000', '98.00']]) {
      const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'auction.bid', payload: { auctionId: auction.id, nominal, price } } });
      await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
    }
    await exchange();
    detpClock.offsetMs = 2 * hour;
    const bids = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string; nominal: string; price: string }[];
    const put = await s.bi.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...s.biOperator, payload: { awards: bids.map((b) => ({ bidId: b.id, nominal: b.nominal, price: b.price })) } });
    expect(put.statusCode).toBe(200);
    const approved = (await biPost(`/v1/auctions/${auction.id}/awards/approve`, s.biApprover)).json();
    detpClock.offsetMs = 0;
    return approved.awards as { awardReference: string; nominal: string }[];
  }

  const findings = async () =>
    ((await biGet('/v1/reconciliation/runs?limit=1', supervisor)).json().items as { findings: Finding[] }[])[0]?.findings.filter((f) => f.scope === 'DFABI_DISTRIBUTION') ?? [];

  beforeAll(async () => {
    supervisor = await s.bi.stack.signIn('bi.supervisor');
  });

  it('one Award settles, one is refused; the unsold Rp2 bn is burned by maker-checker, once, and reconciliation checks M = N_s + N_b', async () => {
    const series = await deployedSeries(10);
    const awards = await twoAwards(series.tranche);
    const [sold, unsold] = [awards.find((w) => w.nominal === '1000000000'), awards.find((w) => w.nominal === '2000000000')];
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:not-minted' });

    await authorizeMint(series.tranche);
    const notified = await until(async () => Promise.all([at('bi', sold!.awardReference), at('bi', unsold!.awardReference)]), (ws) => ws.every((w) => w?.status === 'NOTIFIED'));
    // Before every Award is terminal there is nothing to burn yet.
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:distribution-not-terminal' });
    // The bank refuses the second Award: its prepared DFABI output does not pay the Award Nominal.
    s.ledger.states.get(s.ledger.locks.get(notified[1]!.dfabiLockId!)!.outputs![0]!)!.amount = 1n;
    for (const ref of [sold!.awardReference, unsold!.awardReference]) {
      await settle(ref, (status) => ended.includes(status));
    }
    expect((await at('bi', sold!.awardReference))!.status).toBe('SETTLED');
    expect((await at('bi', unsold!.awardReference))!.status).toBe('CANCELLED');
    expect(s.ledger.balances.get(series.noto)?.get(custodian())).toBe(raw(unsold!.nominal));

    // Another BI deployment on the same node already burned under this Tranche Reference (an S3 run's own database).
    s.ledger.receipts.set(`dfabi-inventory-burn/${series.tranche.trancheReference}`, { transactionId: '0x02', transactionHash: `0x${'cd'.repeat(32)}`, blockNumber: 1 });
    // A BI Operator proposes the burn of M − N_s; the maker never approves it; a BI Approver does.
    const proposed = await propose(series.tranche);
    expect(proposed.statusCode).toBe(201);
    const burn = proposed.json() as Burn;
    expect(burn).toMatchObject({ trancheId: series.tranche.id, amount: unsold!.nominal, settled: sold!.nominal, status: 'PENDING_APPROVAL', burned: null });
    expect((await biPost(`/v1/inventory-burns/${burn.id}/approve`, s.biOperator)).statusCode).toBe(403);
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:inventory-burn-exists' });
    expect((await biPost(`/v1/inventory-burns/${burn.id}/approve`, s.biApprover)).statusCode).toBe(200);
    const burned = await until(async () => ((await biGet('/v1/inventory-burns')).json() as Burn[]).find((b) => b.id === burn.id)!, (b) => !!b.burned);
    expect(burned).toMatchObject({ status: 'APPROVED', burned: { transactionHash: expect.stringMatching(/^0x/) } });

    // Nothing left in bi.custodian: what remains is Bank BRI's settled holding, the only supply counted from now on.
    expect(s.ledger.balances.get(series.noto)?.get(custodian())).toBe(0n);
    expect((await biGet('/v1/dfabi/balances')).json()).toContainEqual(expect.objectContaining({ noto: series.noto, issuerInventory: '0', circulatingSupply: raw(sold!.nominal).toString() }));
    // Once per Tranche Reference: the burn went out under its own key, and a second proposal is refused.
    expect(s.ledger.receipts.has(`dfabi-inventory-burn/${burned.id}/retry-1`)).toBe(true);
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:inventory-burn-exists' });

    // Reconciliation: M = N_s + N_b holds for the Tranche; a mint around the hook into bi.custodian breaks it.
    // A run before the burn was seen final finds it UNKNOWN; a run after it finds nothing to report.
    await until(findings, (f) => !f.some((x) => x.subject === burned.trancheReference));
    s.ledger.fund(series.noto, custodian(), raw('1000000000'));
    try {
      const broken = await until(findings, (f) => f.some((x) => x.subject === burned.trancheReference && x.class === 'MISMATCH'));
      expect(broken.find((x) => x.subject === burned.trancheReference)).toMatchObject({
        class: 'MISMATCH',
        detail: { minted: '3000000000', settled: '1000000000', burned: '2000000000', inventory: '1000000000' },
      });
    } finally {
      s.ledger.fund(series.noto, custodian(), -raw('1000000000'));
    }
  }, 90_000);

  it('refuses a burn proposed before the Awards are discovered, and voids an approved burn that can no longer run', async () => {
    const series = await deployedSeries(31);
    const awards = await twoAwards(series.tranche);
    const [sold, unsold] = [awards.find((w) => w.nominal === '1000000000'), awards.find((w) => w.nominal === '2000000000')];
    awardsHidden = true;
    try {
      await authorizeMint(series.tranche);
      await until(async () => s.ledger.balances.get(series.noto)?.get(custodian()), (held) => held === raw('3000000000'));
      expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:awards-not-discovered' });
    } finally {
      awardsHidden = false;
    }
    const notified = await until(async () => Promise.all([at('bi', sold!.awardReference), at('bi', unsold!.awardReference)]), (ws) => ws.every((w) => w?.status === 'NOTIFIED'));
    s.ledger.states.get(s.ledger.locks.get(notified[1]!.dfabiLockId!)!.outputs![0]!)!.amount = 1n;
    for (const ref of [sold!.awardReference, unsold!.awardReference]) await settle(ref, (status) => ended.includes(status));

    // Approved, then the inventory changes before it burns: the burn waits, and a BI Approver voids it.
    const burn = (await propose(series.tranche)).json() as Burn;
    s.ledger.fund(series.noto, custodian(), raw('1'));
    try {
      expect((await biPost(`/v1/inventory-burns/${burn.id}/approve`, s.biApprover)).statusCode).toBe(200);
      await until(async () => ((await biGet('/v1/inventory-burns')).json() as Burn[]).find((b) => b.id === burn.id)!, (b) => !!b.failure);
      expect((await biPost(`/v1/inventory-burns/${burn.id}/void`, s.biOperator)).statusCode).toBe(403);
      const voided = await biPost(`/v1/inventory-burns/${burn.id}/void`, s.biApprover);
      expect(voided.statusCode, voided.body).toBe(200);
      expect(voided.json()).toMatchObject({ status: 'VOIDED', burned: null });
      expect((await biPost(`/v1/inventory-burns/${burn.id}/void`, s.biApprover)).statusCode).toBe(409);
    } finally {
      s.ledger.fund(series.noto, custodian(), -raw('1'));
    }
    expect(s.ledger.balances.get(series.noto)?.get(custodian())).toBe(raw(unsold!.nominal)); // nothing burned
    const again = await propose(series.tranche);
    expect(again.statusCode, again.body).toBe(201); // a new proposal is open again
  }, 90_000);
});

describe('Primary Award proceeds sweep: the RD a Tranche received goes to the issuer (spec §5.11, AC-12.2)', () => {
  interface Sweep {
    id: string;
    trancheId: string;
    trancheReference: string;
    conversionReference: string;
    amount: string;
    issuerAccount: string;
    status: string;
    makerId: string;
    checkerId: string | null;
    authorization: { transactionHash: string } | null;
    burned: { transactionHash: string; blockNumber: number } | null;
    credit: { confirmationId: string } | null;
    failure: string | null;
  }
  interface Run {
    t: string;
    s: string;
    iP: string;
    rP: string;
    findings: { scope: string; subject: string | null; class: string }[];
  }
  const ended = ['SETTLED', 'CANCELLED', 'FAILED'];
  const treasury = () => s.ledger.addressOf('bi', 'bi.rd.treasury');
  const treasuryHeld = () => s.ledger.balances.get(s.noto)?.get(treasury()) ?? 0n;
  const at = async (ref: string) => (await awardsAt('bi')).find((w) => w.awardReference === ref);
  const propose = (tranche: { id: string }) => biPost(`/v1/tranches/${tranche.id}/proceeds-sweeps`, s.biOperator);
  const sweeps = async () => (await biGet('/v1/proceeds-sweeps')).json() as Sweep[];
  const sweep = async (id: string, done: (w: Sweep) => boolean) => until(async () => (await sweeps()).find((w) => w.id === id)!, done);
  const conversionsLock = 'rd-conversions'; // reconciliation.ts: shared by every RD conversion step, exclusive for a run
  /** Mock RTGS's credit under the Conversion Reference: at most one per reference (spec §7.3). */
  const credit = (reference: string) => s.mockRtgs.find('credit', reference);
  let supervisor: Session;
  /** A reconciliation run that started after `after`. */
  const runAfter = async (after: number) =>
    (await until(
      async () => ((await biGet('/v1/reconciliation/runs?limit=1', supervisor)).json().items as (Run & { startedAt: string })[])[0],
      (r) => !!r && Date.parse(r.startedAt) > after,
    ))!;

  /** A Coupon Event's allocation in the Treasury Wallet, funded from the Government account (spec §5.9 step 6): T = S holds. */
  async function allocateToCouponEvent(amount: bigint) {
    const db = await s.bi.stack.pool.connect();
    try {
      await db.query('SELECT pg_advisory_lock_shared(hashtext($1))', [conversionsLock]);
      await s.mockRtgs.move({ reference: `coupon-funding-${amount}`, type: 'debit', account: 'government.rkun', amount: amount.toString() });
      s.ledger.fund(s.noto, treasury(), amount);
      const rd = [...s.ledger.hooks.values()].find((h) => h.kind === 'rd')!;
      rd.mirror.set(treasury(), (rd.mirror.get(treasury()) ?? 0n) + amount);
    } finally {
      await db.query('SELECT pg_advisory_unlock_shared(hashtext($1))', [conversionsLock]);
      db.release();
    }
  }

  /** Two Awards of one Auction for Bank BRI, Rp1 bn at 98.25 and Rp2 bn at 98.00; the second is refused by the bank. */
  async function oneSettledOneRefused(n: number) {
    const series = await deployedSeries(n);
    const auction = (
      await biPost('/v1/auctions', s.biOperator, {
        trancheId: series.tranche.id,
        settlementDate: wibDate(windowEnd()),
        targetNominal: '30000000000',
        windowStart: new Date(Date.now() - 60_000).toISOString(),
        windowEnd: windowEnd().toISOString(),
        method: 'MULTIPLE_PRICE',
        quote: 'PRICE',
        participants: ['bri'],
      })
    ).json();
    await exchange();
    for (const [nominal, price] of [['1000000000', '98.25'], ['2000000000', '98.00']]) {
      const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'auction.bid', payload: { auctionId: auction.id, nominal, price } } });
      await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
    }
    await exchange();
    detpClock.offsetMs = 2 * hour;
    const bids = (await biGet(`/v1/auctions/${auction.id}/bids`)).json() as { id: string; nominal: string; price: string }[];
    await s.bi.stack.app.inject({ method: 'PUT', url: `/v1/auctions/${auction.id}/awards`, ...s.biOperator, payload: { awards: bids.map((b) => ({ bidId: b.id, nominal: b.nominal, price: b.price })) } });
    const awards = (await biPost(`/v1/auctions/${auction.id}/awards/approve`, s.biApprover)).json().awards as { awardReference: string; nominal: string; settlementAmount: string }[];
    detpClock.offsetMs = 0;
    const [sold, refused] = [awards.find((w) => w.nominal === '1000000000')!, awards.find((w) => w.nominal === '2000000000')!];
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:not-minted' });
    await authorizeMint(series.tranche);
    const notified = await until(async () => Promise.all([at(sold.awardReference), at(refused.awardReference)]), (ws) => ws.every((w) => w?.status === 'NOTIFIED'));
    expect((await propose(series.tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:distribution-not-terminal' });
    s.ledger.states.get(s.ledger.locks.get(notified[1]!.dfabiLockId!)!.outputs![0]!)!.amount = 1n;
    for (const ref of [sold.awardReference, refused.awardReference]) await settle(ref, (status) => ended.includes(status));
    expect((await at(refused.awardReference))!.status).toBe('CANCELLED');
    return { ...series, sold, refused };
  }

  beforeAll(async () => {
    supervisor = await s.bi.stack.signIn('bi.supervisor');
  });

  afterEach(() => {
    creditsFail = false;
  });

  it('AC-12.2: once distribution is terminal and the inventory burned, the RD the settled Award paid is burned from bi.rd.treasury under ISSUANCE_PROCEEDS_SWEEP and credited to BI Monetary Operations; the Coupon allocation stays; T = S + I_p + R_p', async () => {
    const { tranche, sold } = await oneSettledOneRefused(20);
    // Unsold inventory still in bi.custodian: not reconciled yet.
    expect((await propose(tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:inventory-not-reconciled' });
    const burn = (await biPost(`/v1/tranches/${tranche.id}/inventory-burns`, s.biOperator)).json();
    await biPost(`/v1/inventory-burns/${burn.id}/approve`, s.biApprover);
    await until(async () => ((await biGet('/v1/inventory-burns')).json() as { id: string; burned: unknown }[]).find((b) => b.id === burn.id)!, (b) => !!b.burned);

    const allocated = 5_000_000n * unitsPerRupiah;
    await allocateToCouponEvent(allocated);
    const before = treasuryHeld();
    const monetaryOperations = async () => BigInt((await s.mockRtgs.accounts()).find((a) => a.id === 'bi.monetary-operations')!.balance);
    const issuerBefore = await monetaryOperations();

    // The amount is the RD the settled Award paid, not the Awards' total (the refused one paid nothing).
    const proposed = await propose(tranche);
    expect(proposed.statusCode).toBe(201);
    const made = proposed.json() as Sweep;
    expect(made).toMatchObject({ trancheId: tranche.id, amount: sold.settlementAmount, issuerAccount: 'bi.monetary-operations', status: 'PENDING_APPROVAL', burned: null, credit: null });
    expect(made.conversionReference).toMatch(/^CR-/);
    expect((await propose(tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:proceeds-sweep-exists' });
    expect((await biPost(`/v1/proceeds-sweeps/${made.id}/approve`, s.biOperator)).statusCode).toBe(403);
    expect((await biPost(`/v1/proceeds-sweeps/${made.id}/approve`, s.biApprover)).statusCode).toBe(200);

    const swept = await sweep(made.id, (w) => w.status === 'SWEPT');
    expect(swept).toMatchObject({ authorization: { transactionHash: expect.stringMatching(/^0x/) }, burned: { transactionHash: expect.stringMatching(/^0x/) }, credit: { confirmationId: expect.any(String) } });
    // The burn from the Treasury Wallet carried the authorization's key; nothing else left it.
    expect(treasuryHeld()).toBe(before - BigInt(sold.settlementAmount));
    expect(treasuryHeld()).toBeGreaterThanOrEqual(allocated);
    expect(s.ledger.transfers.find((t) => t.transactionHash === swept.burned!.transactionHash)).toMatchObject({ noto: s.noto, outputs: [] });
    expect(await credit(made.conversionReference)).toMatchObject({ account: 'bi.monetary-operations', amount: sold.settlementAmount });
    expect(await monetaryOperations()).toBe(issuerBefore + BigInt(sold.settlementAmount));
    // Once per Tranche: the authorization and the burn went out under one key each; a second proposal is refused.
    expect(s.ledger.receipts.has(`proceeds-sweep/${made.conversionReference}/burn/retry-1`)).toBe(true);
    expect((await propose(tranche)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:proceeds-sweep-exists' });

    // AC-03.4: a run after the sweep finds T = S + I_p + R_p.
    const run = await runAfter(Date.now());
    expect(BigInt(run.t)).toBe(BigInt(run.s) + BigInt(run.iP) + BigInt(run.rP));
    expect(run.findings.filter((f) => f.scope === 'RD_SUPPLY' && f.class === 'MISMATCH')).toEqual([]);
  }, 120_000);

  it('a burn final but a credit failed is CREDIT_PENDING, counted in R_p, and recovered by credit retry, never by re-mint', async () => {
    const series = await deployedSeries(21);
    const award = await awarded(series.tranche, '1000000000');
    await authorizeMint(series.tranche);
    await settle(award.awardReference, (status) => status === 'SETTLED');

    creditsFail = true;
    const made = (await propose(series.tranche)).json() as Sweep;
    expect(made.amount).toBe(award.settlementAmount);
    await biPost(`/v1/proceeds-sweeps/${made.id}/approve`, s.biApprover);
    const pending = await sweep(made.id, (w) => w.status === 'CREDIT_PENDING' && !!w.failure);
    expect(pending).toMatchObject({ burned: { transactionHash: expect.stringMatching(/^0x/) }, credit: null });
    expect(await credit(made.conversionReference)).toBeNull();
    const minted = [...s.ledger.minters.values()].flat().length;

    // Burned, not yet credited: R_p explains the difference, T = S + R_p.
    const run = await runAfter(Date.now());
    expect(run.rP).toBe(award.settlementAmount);
    expect(BigInt(run.t)).toBe(BigInt(run.s) + BigInt(run.iP) + BigInt(run.rP));
    // EXPECTED, or OVERDUE: the test clock runs an hour ahead (authorizeMint), past the conversion settlement time limit.
    expect(run.findings).toContainEqual(expect.objectContaining({ scope: 'RD_SUPPLY', subject: made.conversionReference, class: expect.stringMatching(/^(EXPECTED|OVERDUE)$/) }));

    creditsFail = false;
    const swept = await sweep(made.id, (w) => w.status === 'SWEPT');
    expect(swept.failure).toBeNull();
    expect(await credit(made.conversionReference)).toMatchObject({ confirmationId: swept.credit!.confirmationId, amount: award.settlementAmount });
    expect([...s.ledger.minters.values()].flat()).toHaveLength(minted); // never a re-mint
  }, 120_000);
});

describe('each Award carries the Business Calendar version in effect on its own settlement date (#93)', () => {
  it('two Auctions of one Tranche settling on dates under different calendar versions', async () => {
    const series = await deployedSeries(13);
    const today_ = wibDate(windowEnd());
    const later = wibDate(new Date(Date.now() + 3 * 24 * hour));
    const first = await awarded(series.tranche, '1000000000', today_);
    const second = await awarded(series.tranche, '2000000000', later);
    await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (2, $1) ON CONFLICT DO NOTHING', [{ ...calendar, version: 2, effectiveDate: later }]);
    await authorizeMint(series.tranche);
    clock.offsetMs = 0;
    const versions = await until(
      async () => (await s.bi.stack.pool.query<{ award_reference: string; calendar_version: number }>('SELECT award_reference, calendar_version FROM primary_award')).rows,
      (rows) => rows.some((r) => r.award_reference === second.awardReference),
    );
    expect(versions.find((r) => r.award_reference === first.awardReference)?.calendar_version).toBe(1);
    expect(versions.find((r) => r.award_reference === second.awardReference)?.calendar_version).toBe(2);
  }, 60_000);
});
