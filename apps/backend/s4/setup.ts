// What every S4 use case stands on, made through the deployed stacks the way their Users would: BI's Business Calendar, the
// RD Asset Instance (one per AssetRegistry: the first run deploys it, later runs reuse it), the RD eligibility of the party
// banks' Wallets, and RD issued to a bank's RD Settlement Wallet. Bank BCA is never made eligible and holds nothing:
// it is the non-party bank of every S4 scenario.
import { expect } from 'vitest';
import { wibDate } from '../src/business-calendar.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import type { HookGroup, RegistryMetadata } from '../src/paladin.ts';
import { besu, instructed, minutes, nodeOf, psql, runId, until, type User, type Users } from './api.ts';
import { kubectl, namespaceOf, orgs, type Org } from './orgs.ts';

export const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
/** Rupiah as raw ledger units (ADR-0003). */
export const raw = (rupiah: number | bigint) => String(BigInt(rupiah) * 10_000n);

export interface Instance {
  id: string;
  instanceId: string;
  seriesCode: string;
  status: string;
  failure: unknown;
  noto: string;
  hook: string;
  group: string;
  module?: string;
  steps: { step: string; verification: { groupId?: string } }[];
}
export const groupOf = (i: Instance): HookGroup => ({ id: i.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId!, address: i.group });

/**
 * BI's Business Calendar, Monday to Friday, approved by maker-checker and sent to every bank (spec §7.9). A version takes
 * effect the next business day, so the first version of a fresh deployment is then backdated to 1 January in every
 * Organization's database, as the S3 harness seeds it: business dates of this run must already have a version in effect.
 */
export async function ensureCalendar(u: Users) {
  const held = async (user: User) => ((await user.get('/v1/calendar-versions?limit=10')).body.items ?? []).length > 0;
  if (!(await held(u.bi.operator))) {
    const proposed = await u.bi.operator.post('/v1/calendar-changes', { businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect((await u.bi.approver.post(`/v1/calendar-changes/${proposed.body.id}/approve`)).status).toBe(200);
  }
  for (const bank of [u.bri, u.mandiri, u.bca]) await until(() => held(bank.viewer), (h) => h, minutes(2));
  for (const org of orgs) {
    // A version is never changed (a trigger refuses it): the seed lifts that rule for this one statement only.
    await psql(
      org,
      `BEGIN; ALTER TABLE calendar_version DISABLE TRIGGER USER;
       UPDATE calendar_version SET calendar = jsonb_set(calendar, '{effectiveDate}', '"2026-01-01"') WHERE version = 1;
       ALTER TABLE calendar_version ENABLE TRIGGER USER; COMMIT;`,
    );
  }
}

/** Proposes, submits and approves an Asset Instance (RD terms or a Series), and waits until BI's saga made it ACTIVE. */
export async function deployInstance(u: Users, payload: object): Promise<Instance> {
  const made = await u.bi.operator.post('/v1/asset-instances', payload);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await u.bi.operator.post(`/v1/asset-instances/${made.body.id}/submit`)).status).toBe(200);
  expect((await u.bi.approver.post(`/v1/asset-instances/${made.body.id}/approve`)).status).toBe(200);
  const active = (await until(() => u.bi.operator.get(`/v1/asset-instances/${made.body.id}`), (r) => r.body.status === 'ACTIVE' || r.body.failure !== null, minutes(20))).body;
  expect(active).toMatchObject({ status: 'ACTIVE', failure: null });
  return active as Instance;
}

/** Waits until every bank's backend discovered `seriesCode` ACTIVE from AssetRegistry, with no address entered (AC-02.6). */
export async function discoveredByEveryBank(u: Users, seriesCode: string) {
  for (const bank of [u.bri, u.mandiri, u.bca]) {
    await until(
      () => bank.viewer.get('/v1/asset-registry'),
      (r) => r.body.items?.some((i: { seriesCode: string; status: string }) => i.seriesCode === seriesCode && i.status === 'ACTIVE'),
      minutes(3),
    );
  }
}

/** The ACTIVE RD Asset Instance, deployed by BI's saga if this deployment has none yet. */
export async function ensureRd(u: Users): Promise<Instance> {
  const page = (await u.bi.operator.get('/v1/asset-instances?limit=100')).body as { items: Instance[] };
  const existing = page.items.find((i) => i.seriesCode === 'RD' && i.status === 'ACTIVE');
  const rd = existing ? ((await u.bi.operator.get(`/v1/asset-instances/${existing.id}`)).body as Instance) : await deployInstance(u, { terms: rdTerms });
  await discoveredByEveryBank(u, 'RD');
  // The queue reads the Wallets from the policy module, so that one goes first.
  for (const module of ['RdPolicy', 'RdObligation']) await currentModule(u, module);
  return rd;
}

/**
 * Brings a module of RD up to the version these backends carry (ADR-0025), while RD circulates: prepared, approved by a
 * second person, announced to every bank, in use from its time. The policy and every balance stay.
 */
async function currentModule(u: Users, module: string) {
  const modules = async () =>
    (await u.bi.policyAdmin.get('/v1/rd/modules')).body as {
      modules: { module: string; replaceable: boolean }[];
      replacements: { id: string; status: string; failure: string | null }[];
    };
  if (!(await modules()).modules.some((m) => m.module === module && m.replaceable)) return;
  const said = async () => ({ policy: (await u.bi.policyAdmin.get('/v1/rd/policy')).body, balances: await Promise.all([u.bri, u.mandiri, u.bca].map(async (bank) => String(await rdBalance(bank.viewer)))) });
  const before = await said();
  const latest = (status: string, timeoutMs = minutes(5)) => until(async () => (await modules()).replacements[0]!, (r) => r.status === status || r.status === 'CANCELLED', timeoutMs);

  const made = await u.bi.policyAdmin.post('/v1/rd/modules/replacements', { module });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(await latest('READY')).toMatchObject({ status: 'READY' });
  await instructed(u.bi.policyAdmin, u.bi.approver, 'rd.module.replace', { replacementId: made.body.id, activateAt: new Date(Date.now() + minutes(2)).toISOString(), reason: 'The version of this checkout' });
  for (const bank of [u.bri, u.mandiri, u.bca]) {
    await until(() => bank.viewer.get('/v1/rd/module-notices'), (r) => r.body.some((n: { id: string }) => n.id === made.body.id), minutes(3));
  }
  expect(await latest('INSTALLED', minutes(10))).toMatchObject({ status: 'INSTALLED', failure: null });
  expect(await said()).toEqual(before);
}

/** Makes RD Wallets eligible by a BI Policy Administrator's change and a BI Approver's check (rd.policy.change, FR-13). */
export async function ensureRdEligible(u: Users, wallets: { organizationId: string; wallet: string }[]) {
  const eligible = async () => ((await u.bi.policyAdmin.get('/v1/rd/policy')).body as { pending: boolean; eligibleWallets: { wallet: string }[] });
  for (const { organizationId, wallet } of wallets) {
    if ((await eligible()).eligibleWallets.some((w) => w.wallet === wallet)) continue;
    await instructed(u.bi.policyAdmin, u.bi.approver, 'rd.policy.change', { change: 'eligibility', organizationId, wallet, eligible: true });
    await until(eligible, (p) => !p.pending && p.eligibleWallets.some((w) => w.wallet === wallet), minutes(3));
  }
}

/** A bank's RD balance on its own node, as its backend reports it. */
export const rdBalance = async (viewer: User) => BigInt((await viewer.get('/v1/rd/balance')).body.balance as string);

/**
 * RD Issuance (spec §5.2): the bank's Operator requests, its Approver approves; BI funds it from the bank's Giro Account
 * through Mock RTGS and mints through the hook. Resolves once the bank's own node shows the new balance.
 */
export async function issueRd(u: Users, org: Exclude<Org, 'bi'>, amount: bigint) {
  const bank = u[org];
  const before = await rdBalance(bank.viewer);
  const { id } = await instructed(bank.operator, bank.approver, 'rd.issuance', { amount: String(amount) });
  await until(() => rdBalance(bank.viewer), (b) => b === before + amount, minutes(10));
  return id;
}

/**
 * Leaves no test RD with the banks (#111): each bank redeems what its own node shows, in whole sen, through RD Redemption
 * under its own maker-checker, until BI has credited its Giro Account. Every file that moves RD calls it last; the next
 * file issues what it needs.
 */
export async function redeemAllRd(u: Users) {
  for (const org of ['bri', 'mandiri', 'bca'] as const) {
    const bank = u[org];
    const held = await rdBalance(bank.viewer);
    const amount = held - (held % 100n);
    if (amount === 0n) continue;
    const { id } = await instructed(bank.operator, bank.approver, 'rd.redemption', { amount: String(amount) });
    // Done once BI has credited the Giro Account, so the next file's Giro snapshot sees no credit still on its way.
    const atBi = async () => ((await u.bi.operator.get('/v1/conversions?limit=100')).body.items as { requestId: string; status: string }[]).find((c) => c.requestId === id);
    expect(await until(atBi, (c) => ['REDEEMED', 'REJECTED', 'CANCELLED'].includes(c?.status ?? ''), minutes(10))).toMatchObject({ status: 'REDEEMED' });
  }
}

/** A token symbol of this run: letters and digits, at most 11. */
export const symbol = (prefix: string) => `${prefix}${runId.slice(-6).toUpperCase()}`;

export interface Series {
  instance: Instance;
  seriesId: string;
  tranche: { id: string; trancheReference: string };
}

/** A new SRBI Product and its Series through BI's saga, with an approved Tranche of Rp50 bn; every bank discovers it. */
export async function deployedSeries(u: Users, name: string, tokenSymbol: string): Promise<Series> {
  const product = await u.bi.operator.post('/v1/products', { name: `${name} ${runId}`, preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' });
  expect(product.status, JSON.stringify(product.body)).toBe(201);
  expect((await u.bi.approver.post(`/v1/products/${product.body.id}/approve`)).status).toBe(200);
  const made = await u.bi.operator.post('/v1/series', { productId: product.body.id, terms: { name: `${name} ${runId}`, tokenSymbol, issueDate: wibDate(new Date()), maturityDate: '2027-07-09' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await u.bi.operator.post(`/v1/series/${made.body.id}/submit`)).status).toBe(200);
  expect((await u.bi.approver.post(`/v1/series/${made.body.id}/approve`)).status).toBe(200);
  const instance = await deployInstance(u, { seriesId: made.body.id });
  const proposed = await u.bi.operator.post(`/v1/series/${made.body.id}/tranches`, { cap: '50000000000' });
  const tranche = await u.bi.approver.post(`/v1/tranches/${proposed.body.id}/approve`);
  expect(tranche.status, JSON.stringify(tranche.body)).toBe(200);
  await discoveredByEveryBank(u, instance.seriesCode);
  return { instance, seriesId: made.body.id, tranche: tranche.body };
}

export type Bidder = 'bri' | 'mandiri';

/**
 * One Auction of the Tranche, settling today (WIB), for the given bidders: each bids by maker-checker on its own backend, and
 * once the window has closed BI awards every bid in full by maker-checker.
 */
export async function awarded(u: Users, s: Series, bids: Partial<Record<Bidder, { nominal: string; price: string }>>) {
  const bidders = Object.keys(bids) as Bidder[];
  const auction = await u.bi.operator.post('/v1/auctions', {
    trancheId: s.tranche.id,
    settlementDate: wibDate(new Date()),
    targetNominal: '30000000000',
    windowStart: new Date(Date.now() - 60_000).toISOString(),
    windowEnd: new Date(Date.now() + 120_000).toISOString(),
    method: 'MULTIPLE_PRICE',
    quote: 'PRICE',
    participants: bidders,
  });
  expect(auction.status, JSON.stringify(auction.body)).toBe(201);
  const id = auction.body.id as string;
  const instructions: Record<string, string> = {};
  for (const bank of bidders) {
    await until(() => u[bank].operator.get('/v1/auctions'), (r) => JSON.stringify(r.body).includes(id), minutes(2));
    instructions[bank] = (await instructed(u[bank].operator, u[bank].approver, 'auction.bid', { auctionId: id, ...bids[bank] })).id;
  }
  const placed = (await until(() => u.bi.operator.get(`/v1/auctions/${id}/bids`), (r) => Array.isArray(r.body) && r.body.length === bidders.length, minutes(3))).body as {
    id: string;
    bidder: string;
    nominal: string;
    price: string;
  }[];
  // The bid window closes before BI may award.
  await until(async () => Date.now(), (now) => now > Date.parse(auction.body.windowEnd) + 2000, minutes(4));
  const put = await u.bi.operator.put(`/v1/auctions/${id}/awards`, { awards: placed.map((b) => ({ bidId: b.id, nominal: b.nominal, price: b.price })) });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  const approved = await u.bi.approver.post(`/v1/auctions/${id}/awards/approve`);
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return { auctionId: id, placed, instructions, awards: approved.body.awards as { awardReference: string; bidder: string; nominal: string; settlementAmount: string }[] };
}

/** The Tranche's mint authorization, proposed by a BI Operator and approved by a BI Approver: the Awards then settle. */
export async function authorizeMint(u: Users, s: Series) {
  const proposed = await u.bi.operator.post(`/v1/tranches/${s.tranche.id}/mint-authorizations`);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  expect((await u.bi.approver.post(`/v1/mint-authorizations/${proposed.body.id}/approve`)).status).toBe(200);
}

export interface PrimaryAward {
  awardReference: string;
  organizationId: string;
  nominal: string;
  settlementAmount: string;
  status: string;
  history: { status: string }[];
  atom: string | null;
  dfabiLockId: string | null;
  rdLockId: string | null;
  failure: string | null;
  attempt: { status: string; transactions: Record<string, { transactionHash: string }> } | null;
}
const final = (s?: string) => ['SETTLED', 'CANCELLED', 'FAILED'].includes(s ?? '');

export const awardAt = async (user: User, ref: string) => ((await user.get('/v1/primary-awards')).body as PrimaryAward[]).find((w) => w.awardReference === ref);

/** Waits until both BI and the awarded bank record a final status for the Award. */
export const settledAward = (u: Users, ref: string, bank: User) =>
  until(async () => ({ bi: await awardAt(u.bi.operator, ref), bank: await awardAt(bank, ref) }), (s) => final(s.bi?.status) && final(s.bank?.status), minutes(15));

/** The AssetRegistry every backend reads, from BI's ledger-contracts ConfigMap (infra/s4). */
export const registryAddress = async () => (await kubectl(namespaceOf('bi'), 'get', 'configmap', 'ledger-contracts', '-o', 'jsonpath={.data.ASSET_REGISTRY_ADDRESS}')).toLowerCase();
/** The latest block's time on BI's Besu node, in seconds: the clock the settlement guard reads. */
export const besuNow = async () => Number.parseInt((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false], 'bi')).timestamp, 16);
/**
 * Moves a Series' AssetRegistry metadata (its dates, its freeze window) into the run's minutes, as S3 does: a real ledger
 * transaction by BI's registrar on BI's node, on test data. Every backend reads it through its own node.
 */
export async function setRegistryMetadata(instanceId: string, m: Partial<RegistryMetadata>) {
  const registry = await registryAddress();
  const { metadata } = await nodeOf('bi').registryEntry(registry, instanceId);
  await nodeOf('bi').updateRegistryMetadata(`${runId}/metadata/${Date.now()}`, registry, rdSigningIdentities.registrar, instanceId, { ...metadata, ...m });
}
