// S1: Secondary FoP settlement (#96, spec §5.7, §5.8 agreement, §7.9, FR-08, AC-08.1, AC-09.1 agreement part). BI, Bank BRI
// (the seller), Bank Mandiri (the buyer) and Bank BCA (no party), each backend on its own scripted node of one shared ledger
// that enforces the DFABI core hook and the public settlement guard. The banks agree the trade by signed Business Messages
// BI never sees; the seller's backend then makes one plain Noto transfer between the two DFABI Holding Wallets.
import { randomBytes, randomUUID } from 'node:crypto';
import { hexlify, ZeroHash } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OrganizationConfig } from '../src/config.ts';
import { notoDataCommitment, tradeCommitment } from '../src/commitments.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';
import { call, clock, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { scriptedPaladin, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

const minute = 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' };
const unitsPerRupiah = 10_000n;
const BN = 1_000_000_000n; // Rp1 bn, the SRBI Denomination
const forward = ['PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED', 'SETTLED'];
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
  side: 'SELL' | 'BUY';
  seller: string;
  buyer: string;
  seriesCode: string;
  settlementMode: string;
  nominal: string;
  settlementDate: string;
  calendarVersion: number;
  deadline: string;
  commitment: string;
  status: string;
  history: { status: string; version: number }[];
  acceptance: { version: number; commitment: string } | null;
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
  attempt: { status: string } | null;
}

let s: Awaited<ReturnType<typeof startIssuanceStacks>>;
let mandiri: Awaited<ReturnType<typeof startPeerStack>>;
let bca: Awaited<ReturnType<typeof startPeerStack>>;
let mandiriOperator: Session;
let mandiriApprover: Session;
let supervisor: Session;
const mandiriCreds = credentials('mandiri');
const bcaCreds = credentials('bca');
const mandiriScript: PaladinScript = { node: 'mandiri', blockHeight: 1, submitted: [] };
let series: { seriesCode: string; noto: string; instanceId: string };
const holding = (org: string) => s.ledger.addressOf(org, `${org}.dfabi.holding`);
const held = (org: string) => s.ledger.balances.get(series.noto)?.get(holding(org)) ?? 0n;
const registryEntry = () => [...s.ledger.registries.values()][0]!.entries.get(series.instanceId)!;

beforeAll(async () => {
  s = await startIssuanceStacks(undefined, {}, {});
  // BI's Business Calendar version 1; Bank BRI holds it as BI distributed it (spec §7.9), Bank Mandiri fetches it when needed.
  for (const pool of [s.bi.stack.pool, s.bri.stack.pool]) await pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  [mandiri, bca] = await Promise.all([
    startPeerStack('bank', mandiriCreds, { paladin: scriptedPaladin(mandiriScript, s.ledger) }, { ...s.polling, organization: bank('mandiri', 'Bank Mandiri') }),
    startPeerStack('bank', bcaCreds, { paladin: scriptedPaladin({ node: 'bca', blockHeight: 1 }, s.ledger) }, { ...s.polling, organization: bank('bca', 'Bank BCA') }),
  ]);
  await s.bi.reloadPeers([peerEntry(s.briCreds, s.bri.url), peerEntry(mandiriCreds, mandiri.url), peerEntry(bcaCreds, bca.url)]);
  await s.bri.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(mandiriCreds, mandiri.url), peerEntry(bcaCreds, bca.url)]);
  await mandiri.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(s.briCreds, s.bri.url), peerEntry(bcaCreds, bca.url)]);
  await bca.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(s.briCreds, s.bri.url), peerEntry(mandiriCreds, mandiri.url)]);
  [mandiriOperator, mandiriApprover, supervisor] = await Promise.all([mandiri.stack.signIn('bank.operator'), mandiri.stack.signIn('bank.approver'), s.bi.stack.signIn('bi.supervisor')]);

  // An SRBI Series through BI's saga; every bank learns of it from AssetRegistry.
  const post = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
  const product = (await post('/v1/products', s.biOperator, { name: 'SRBI FoP', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).json();
  await post(`/v1/products/${product.id}/approve`, s.biApprover);
  const created = (await post('/v1/series', s.biOperator, { productId: product.id, terms: { name: 'SRBI FoP', tokenSymbol: 'SRBIF', issueDate: '2027-01-08', maturityDate: '2027-07-09' } })).json();
  await post(`/v1/series/${created.id}/submit`, s.biOperator);
  await post(`/v1/series/${created.id}/approve`, s.biApprover);
  const instance = (await post('/v1/asset-instances', s.biOperator, { seriesId: created.id })).json();
  await post(`/v1/asset-instances/${instance.id}/submit`, s.biOperator);
  await post(`/v1/asset-instances/${instance.id}/approve`, s.biApprover);
  const active = await until(async () => (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${instance.id}`, cookies: s.biOperator.cookies })).json(), (i) => i.status === 'ACTIVE');
  series = { seriesCode: active.seriesCode, noto: active.noto, instanceId: active.instanceId };
  for (const [stack, session] of [[s.bri.stack, s.briOperator], [mandiri.stack, mandiriOperator]] as const) {
    await until(async () => (await stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items, (items: { seriesCode: string; status: string }[]) =>
      items.some((i) => i.seriesCode === series.seriesCode && i.status === 'ACTIVE'),
    );
  }
  // Bank BRI holds Rp20 bn of the Series (as after its Primary Award); both banks' DFABI Holding Wallets are eligible.
  s.ledger.fund(series.noto, holding('bri'), 20n * BN * unitsPerRupiah);
  const hook = [...s.ledger.hooks.values()].find((h) => h.noto === series.noto)!;
  hook.mirror.set(holding('bri'), 20n * BN * unitsPerRupiah);
  hook.eligible.add(holding('bri'));
  hook.eligible.add(holding('mandiri'));
  hook.marketOpen = true;
}, 60_000);

afterAll(async () => {
  await Promise.all([mandiri?.stop(), bca?.stop()]);
  await s.stop();
});

afterEach(() => {
  clock.offsetMs = 0;
});

const peers = () => [s.bi, s.bri, mandiri, bca];
async function exchange() {
  for (let round = 0; round < 3; round++) {
    for (const p of peers()) await p.deliver();
    for (const p of peers()) await p.process();
  }
}

const tradesAt = async (side: 'bri' | 'mandiri') =>
  (side === 'bri'
    ? await s.bri.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: s.briOperator.cookies })
    : await mandiri.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: mandiriOperator.cookies })
  ).json() as Trade[];

/** Exchanges messages until both banks show the trade in a status `done` accepts. */
async function both(tradeId: string, done: (bri?: Trade, mandiri?: Trade) => boolean) {
  for (let i = 0; i < 300; i++) {
    await exchange();
    const [a, b] = [(await tradesAt('bri')).find((t) => t.tradeId === tradeId), (await tradesAt('mandiri')).find((t) => t.tradeId === tradeId)];
    if (done(a, b)) return { bri: a!, mandiri: b! };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never reached: ${JSON.stringify({ bri: await tradesAt('bri'), mandiri: await tradesAt('mandiri') })}`);
}

/** Bank BRI's Bank Operator makes a Trade Proposal (or a new version of one), its Bank Approver approves it. */
async function propose(payload: Record<string, unknown>) {
  const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'trade.proposal', payload } });
  expect(made.statusCode, made.body).toBe(201);
  const approved = await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
  expect(approved.statusCode, approved.body).toBe(200);
  return (payload.tradeId as string | undefined) ?? (made.json().id as string);
}

const terms = (nominal: bigint, deadlineMs = 30 * minute) => ({
  buyer: 'mandiri',
  seriesCode: series.seriesCode,
  settlementMode: 'FOP',
  nominal: nominal.toString(),
  settlementDate: '2027-01-08',
  deadline: new Date(clock.now().getTime() + deadlineMs).toISOString(),
});

/** Bank Mandiri's Bank Operator makes a Trade Acceptance or Rejection of one version; returns the Instruction id. */
async function respond(operation: 'trade.acceptance' | 'trade.rejection', payload: Record<string, unknown>) {
  const made = await mandiri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...mandiriOperator, payload: { operation, payload } });
  expect(made.statusCode, made.body).toBe(201);
  return made.json().id as string;
}
const approveAtMandiri = (id: string) => mandiri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${id}/approve`, ...mandiriApprover });

describe('a FoP trade agreed bank to bank settles in one Noto transfer between the DFABI Holding Wallets', () => {
  let tradeId: string;
  let settled: Awaited<ReturnType<typeof both>>;
  const briWrites = () => s.briScript.submitted!.filter((m) => m !== 'renewLease');
  let writesBefore: number;

  beforeAll(async () => {
    writesBefore = briWrites().length;
    tradeId = await propose(terms(2n * BN));
    const proposed = await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    expect(proposed.mandiri).toMatchObject({ side: 'BUY', seller: 'bri', buyer: 'mandiri', version: 1, commitment: proposed.bri.commitment, calendarVersion: 1 });
    expect((await approveAtMandiri(await respond('trade.acceptance', { tradeId, version: 1 }))).statusCode).toBe(200);
    settled = await both(tradeId, (a, b) => a?.status === 'SETTLED' && b?.status === 'SETTLED');
  }, 60_000);

  it('the seller follows PROPOSED → ACCEPTED → TRANSFER_PENDING → LEDGER_SETTLED → SETTLED; the buyer learns of it on its own node', () => {
    expect(settled.bri.history.map((h) => h.status)).toEqual(forward);
    expect(settled.bri).toMatchObject({ side: 'SELL', acceptance: { version: 1, commitment: settled.bri.commitment }, attempt: { status: 'SETTLED' }, failure: null });
    expect(settled.mandiri.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'LEDGER_SETTLED', 'SETTLED']);
    expect(settled.mandiri.ledger).toEqual(settled.bri.ledger);
  });

  it('settlement is one transfer bri.dfabi.holding → mandiri.dfabi.holding: no lock, no atom, no RD leg', () => {
    expect(briWrites().slice(writesBefore)).toEqual(['transferNoto']);
    expect(mandiriScript.submitted).toEqual([]);
    expect(held('mandiri')).toBe(2n * BN * unitsPerRupiah);
    expect(held('bri')).toBe(18n * BN * unitsPerRupiah);
    const transfer = s.ledger.transfers.find((t) => t.transactionHash === settled.bri.ledger!.transactionHash)!;
    // Noto data carries only a NotoData commitment: no Organization, Wallet, amount or trade id in plaintext.
    expect(s.ledger.notoData.get(transfer.transactionHash)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('the NotoData commitment has a salt of its own, never the Trade Proposal salt (spec §2.8)', async () => {
    const transfer = s.ledger.transfers.find((t) => t.transactionHash === settled.bri.ledger!.transactionHash)!;
    const { rows } = await s.bri.stack.pool.query<{ trade_id: string; salt: string; nominal: string }>("SELECT trade_id, salt, nominal::text AS nominal FROM secondary_trade WHERE side = 'SELL'");
    const trade = rows.find((r) => r.trade_id === settled.bri.tradeId)!;
    const withProposalSalt = notoDataCommitment(1337, { operationType: 'dfabi.secondary-fop', reference: trade.trade_id, wallet: 'mandiri.dfabi.holding', amount: (BigInt(trade.nominal) * unitsPerRupiah).toString(), salt: trade.salt });
    expect(s.ledger.notoData.get(transfer.transactionHash)).not.toBe(withProposalSalt);
  });

  it("BI's backend runs no matching service and receives no negotiation message; a non-party bank receives nothing either", async () => {
    for (const p of [s.bi, bca]) {
      const { rows } = await p.stack.pool.query("SELECT message_type FROM inbox_message WHERE message_type LIKE 'trade.%'");
      expect(rows).toEqual([]);
    }
    expect((await s.bi.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: s.biOperator.cookies })).statusCode).toBe(404);
    const bcaViewer = await bca.stack.signIn('bank.viewer');
    expect((await bca.stack.app.inject({ method: 'GET', url: '/v1/secondary-trades', cookies: bcaViewer.cookies })).json()).toEqual([]);
  });

  it('a trade.proposal sent to BI is not taken: BI holds no trade', async () => {
    const res = await call(s.bi.url, s.briCreds, 'POST', '/v1/messages', signed(s.briCreds, 'bi', { messageType: 'trade.proposal', payload: (await proposalPayload()).payload }));
    expect(res.status).toBe(202);
    await s.bi.process();
    expect((await s.bi.stack.pool.query('SELECT 1 FROM secondary_trade')).rowCount).toBe(0);
  });

  it("BI's supervisory view shows the transfer as it reached the ledger: Series, both DFABI Holding Wallets and the amount, never the terms", async () => {
    const res = await s.bi.stack.app.inject({ method: 'GET', url: '/v1/supervision/ledger', cookies: supervisor.cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json().movements).toContainEqual(
      expect.objectContaining({
        seriesCode: series.seriesCode,
        transactionHash: settled.bri.ledger!.transactionHash,
        kind: 'transfer',
        from: expect.objectContaining({ organizationId: 'bri', wallet: 'bri.dfabi.holding' }),
        to: expect.objectContaining({ organizationId: 'mandiri', wallet: 'mandiri.dfabi.holding' }),
        amount: (2n * BN * unitsPerRupiah).toString(),
      }),
    );
  });
});

/** A valid trade.proposal payload Bank BRI never recorded, its commitment over the given calendar version. */
async function proposalPayload(calendarVersion = 1) {
  const payload = {
    tradeId: randomUUID(),
    version: 1,
    seller: 'bri',
    buyer: 'mandiri',
    seriesCode: series.seriesCode,
    seriesInstance: series.instanceId.toLowerCase(),
    rdInstance: ZeroHash,
    settlementMode: 'FOP',
    nominal: BN.toString(),
    cleanPrice: '0',
    accruedInterest: '0',
    settlementAmount: '0',
    settlementDate: '2027-01-08',
    calendarVersion,
    deadline: Math.floor(Date.now() / 1000) + 3600,
    salt: hexlify(randomBytes(32)),
    commitment: '',
  };
  payload.commitment = tradeCommitment(1337, { ...payload, nominal: (BN * unitsPerRupiah).toString() });
  return { payload };
}

describe('AC-09.1: a Trade Acceptance binds one proposal version and its commitment', () => {
  it('a new version after the buyer made its acceptance needs a new acceptance; the old one is refused on both sides', async () => {
    const tradeId = await propose(terms(BN));
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    const stale = await respond('trade.acceptance', { tradeId, version: 1 });
    const v1 = (await tradesAt('bri')).find((t) => t.tradeId === tradeId)!;

    await propose({ ...terms(3n * BN), tradeId });
    const revised = await both(tradeId, (a, b) => b?.version === 2);
    expect(revised.mandiri).toMatchObject({ status: 'PROPOSED', nominal: (3n * BN).toString(), commitment: revised.bri.commitment });
    expect(revised.bri.commitment).not.toBe(v1.commitment);

    // The buyer's approval of its acceptance of version 1 is refused: the proposal changed.
    const refused = await approveAtMandiri(stale);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().type).toMatch(/proposal-superseded/);
    // A trade.acceptance of version 1 reaching the seller anyway, signed by the buyer, changes nothing.
    // So does one naming the current version with the earlier version's commitment.
    for (const version of [1, 2]) {
      const forged = signed(mandiriCreds, 'bri', { messageType: 'trade.acceptance', payload: { tradeId, version, commitment: v1.commitment } });
      expect((await call(s.bri.url, mandiriCreds, 'POST', '/v1/messages', forged)).status).toBe(202);
    }
    await s.bri.process();
    expect((await tradesAt('bri')).find((t) => t.tradeId === tradeId)).toMatchObject({ status: 'PROPOSED', version: 2, acceptance: null });

    const before = held('mandiri');
    expect((await approveAtMandiri(await respond('trade.acceptance', { tradeId, version: 2 }))).statusCode).toBe(200);
    const done = await both(tradeId, (a, b) => a?.status === 'SETTLED' && b?.status === 'SETTLED');
    expect(done.bri.acceptance).toEqual({ version: 2, commitment: revised.bri.commitment });
    expect(held('mandiri') - before).toBe(3n * BN * unitsPerRupiah);
  }, 60_000);

  it('a rejected proposal ends REJECTED on both sides; nothing reaches the ledger', async () => {
    const transfers = s.ledger.transfers.length;
    const tradeId = await propose(terms(BN));
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    expect((await approveAtMandiri(await respond('trade.rejection', { tradeId, version: 1, reason: 'Price no longer agreed' }))).statusCode).toBe(200);
    const ended = await both(tradeId, (a, b) => a?.status === 'REJECTED' && b?.status === 'REJECTED');
    expect(ended.bri.failure).toMatch(/Price no longer agreed/);
    expect(s.ledger.transfers.length).toBe(transfers);
  });

  it('§7.9: a proposal naming a calendar version not in effect on its settlement date is refused by the buyer', async () => {
    const { payload } = await proposalPayload(2);
    const res = await call(mandiri.url, s.briCreds, 'POST', '/v1/messages', signed(s.briCreds, 'mandiri', { messageType: 'trade.proposal', payload }));
    expect(res.status).toBe(202);
    await mandiri.process();
    const trade = (await tradesAt('mandiri')).find((t) => t.tradeId === payload.tradeId)!;
    expect(trade).toMatchObject({ status: 'REJECTED', calendarVersion: 2 });
    expect(trade.failure).toMatch(/Business Calendar version 2/);
  });

  it('a proposal whose commitment does not match its terms is refused by the buyer', async () => {
    const { payload } = await proposalPayload();
    const res = await call(mandiri.url, s.briCreds, 'POST', '/v1/messages', signed(s.briCreds, 'mandiri', { messageType: 'trade.proposal', payload: { ...payload, nominal: (2n * BN).toString() } }));
    expect(res.status).toBe(202);
    await mandiri.process();
    const trade = (await tradesAt('mandiri')).find((t) => t.tradeId === payload.tradeId)!;
    expect(trade).toMatchObject({ status: 'REJECTED' });
    expect(trade.failure).toMatch(/commitment/);
  });
});

describe('AC-08.1: the seller creates the transfer only after a verified acceptance and before the FoP trade deadline', () => {
  it('an acceptance arriving after the deadline: the trade is EXPIRED and nothing reaches the ledger', async () => {
    const transfers = s.ledger.transfers.length;
    const tradeId = await propose(terms(BN, 10 * minute));
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    expect((await approveAtMandiri(await respond('trade.acceptance', { tradeId, version: 1 }))).statusCode).toBe(200);
    clock.offsetMs = 15 * minute;
    const ended = await both(tradeId, (a) => a?.status === 'EXPIRED');
    expect(ended.bri.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'EXPIRED']);
    expect(s.ledger.transfers.length).toBe(transfers);
  });

  it('the buyer refuses to accept a proposal past its deadline', async () => {
    const tradeId = await propose(terms(BN, 10 * minute));
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    clock.offsetMs = 15 * minute;
    const made = await mandiri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...mandiriOperator, payload: { operation: 'trade.acceptance', payload: { tradeId, version: 1 } } });
    expect(made.statusCode).toBe(409);
    expect(made.json().type).toMatch(/trade-deadline-passed/);
  });

  it('the seller proposes only to another bank, never to itself or BI', async () => {
    for (const buyer of ['bri', 'bi']) {
      const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'trade.proposal', payload: { ...terms(BN), buyer } } });
      expect(made.statusCode).toBe(409);
    }
  });
});

describe('T17-B, T20 (FoP part): the DFABI hook and the public settlement guard refuse the transfer on Besu time', () => {
  afterEach(() => {
    registryEntry().metadata = { ...registryEntry().metadata, tradingCutoff: 0, freezeWindowStart: 0, freezeWindowEnd: 0 };
  });

  async function refusedOnTheLedger(why: RegExp) {
    const before = held('mandiri');
    const tradeId = await propose(terms(BN));
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    expect((await approveAtMandiri(await respond('trade.acceptance', { tradeId, version: 1 }))).statusCode).toBe(200);
    const ended = await both(tradeId, (a) => a?.status === 'FAILED');
    expect(ended.bri.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'FAILED']);
    expect(ended.bri.failure).toMatch(why);
    expect(held('mandiri')).toBe(before);
  }

  it('past the Series tradingCutoff, with the Series still ACTIVE (BI scheduler late), the transfer reverts', async () => {
    registryEntry().metadata.tradingCutoff = Math.floor(Date.now() / 1000) - 60;
    expect(registryEntry().status).toBe('ACTIVE');
    await refusedOnTheLedger(/TradingCutoffPassed/);
  });

  it('inside an AssetRegistry freeze window the transfer reverts', async () => {
    const now = Math.floor(Date.now() / 1000);
    Object.assign(registryEntry().metadata, { freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 });
    await refusedOnTheLedger(/InsideFreezeWindow/);
  });
});
