// S1: Secondary DvP settlement (#97, spec §5.8, §4.5, §4.6, FR-09, AC-09.1, AC-09.3, T15 secondary direction, T20 atom
// part), and BI's DFABI policy flow behind maker-checker. BI, Bank BRI (the seller), Bank Mandiri (the buyer) and Bank BCA
// (no party), each backend on its own scripted node of one shared ledger that enforces both core hooks and the settlement
// guard on the atom, and each reading the Series terms from its own node of one IPFS swarm. The banks agree an SBN trade
// by signed Business Messages BI never sees, compute the same Settlement Amount with accrued interest, and settle it in
// one atom the seller creates and both verify before delegating.
import { randomBytes, randomUUID } from 'node:crypto';
import { hexlify } from 'ethers';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { tradeCommitment } from '../src/commitments.ts';
import type { OrganizationConfig } from '../src/config.ts';
import { seriesPolicyChange } from '../src/series-policy.ts';
import { startIssuanceStacks, until, type PeerStack } from './issuance-stacks.ts';
import { call, clock, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedPaladin, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

const minute = 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' };
const unitsPerRupiah = 10_000n;
const NOMINAL = 1_000_000_000n; // Rp1 bn: 1,000 SBN Denominations
// Worked from the spec formulas (test/trade-pricing.test.ts): settlement 2027-03-15 at 99.25, coupon 6.5% from 2027-01-15.
const ACCRUED = '105939226500';
const AMOUNT = '10030939226500';
const forward = ['PROPOSED', 'ACCEPTED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED'];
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
  status: string;
  settlementMode: string;
  cleanPrice: string | null;
  accruedInterest: string | null;
  settlementAmount: string | null;
  commitment: string;
  history: { status: string }[];
  failure: string | null;
  atom: string | null;
  dfabiLockId: string | null;
  rdLockId: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
  attempt: { status: string } | null;
}

let s: Awaited<ReturnType<typeof startIssuanceStacks>>;
let mandiri: Awaited<ReturnType<typeof startPeerStack>>;
let bca: Awaited<ReturnType<typeof startPeerStack>>;
let mandiriOperator: Session;
let mandiriApprover: Session;
let policyAdmin: Session;
const swarm = new Map<string, Uint8Array>();
const mandiriCreds = credentials('mandiri');
const bcaCreds = credentials('bca');
const bcaScript: PaladinScript = { node: 'bca', blockHeight: 1 };
let series: { seriesCode: string; noto: string; instanceId: string };
/** Runs once, inside the next atom read on Bank Mandiri's node: while one of its steps is mid-way. */
let duringAtomRead: (() => Promise<void>) | undefined;
const mandiriPaladin = () => {
  const adapter = scriptedPaladin({ node: 'mandiri', blockHeight: 1, submitted: [] }, s.ledger);
  const read = adapter.atom.bind(adapter);
  adapter.atom = async (address) => {
    const hook = duringAtomRead;
    duringAtomRead = undefined;
    await hook?.();
    return read(address);
  };
  return adapter;
};
const holding = (org: string) => s.ledger.addressOf(org, `${org}.dfabi.holding`);
const rdWallet = (org: string) => s.ledger.addressOf(org, `${org}.rd.settlement`);
const dfabiHeld = (org: string) => s.ledger.balances.get(series.noto)?.get(holding(org)) ?? 0n;
const rdHeld = (org: string) => s.ledger.balances.get(s.noto)?.get(rdWallet(org)) ?? 0n;
const dfabiHook = () => [...s.ledger.hooks.values()].find((h) => h.noto === series.noto)!;
const registryEntry = () => [...s.ledger.registries.values()][0]!.entries.get(series.instanceId)!;

const post = (stack: PeerStack, url: string, session: Session, payload?: object) => stack.stack.app.inject({ method: 'POST', url, ...session, payload });
/** A maker makes an Instruction and a checker approves it; returns the approval's response. */
async function instruct(stack: typeof s.bi, maker: Session, checker: Session, operation: string, payload: object) {
  const made = await post(stack, '/v1/instructions', maker, { operation, payload });
  expect(made.statusCode, made.body).toBe(201);
  const approved = await post(stack, `/v1/instructions/${made.json().id}/approve`, checker);
  return { id: made.json().id as string, approved };
}

beforeAll(async () => {
  s = await startIssuanceStacks(undefined, { reconciliationIntervalMs: 100 }, {}, { ipfs: scriptedIpfs(swarm) }, { ipfs: scriptedIpfs(swarm) });
  for (const pool of [s.bi.stack.pool, s.bri.stack.pool]) await pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  [mandiri, bca] = await Promise.all([
    startPeerStack('bank', mandiriCreds, { paladin: mandiriPaladin(), besu: scriptedBesu(s.ledger), ipfs: scriptedIpfs(swarm) }, { ...s.polling, organization: bank('mandiri', 'Bank Mandiri') }),
    startPeerStack('bank', bcaCreds, { paladin: scriptedPaladin(bcaScript, s.ledger), ipfs: scriptedIpfs(swarm) }, { ...s.polling, organization: bank('bca', 'Bank BCA') }),
  ]);
  await s.bi.reloadPeers([peerEntry(s.briCreds, s.bri.url), peerEntry(mandiriCreds, mandiri.url), peerEntry(bcaCreds, bca.url)]);
  await s.bri.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(mandiriCreds, mandiri.url), peerEntry(bcaCreds, bca.url)]);
  await mandiri.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(s.briCreds, s.bri.url), peerEntry(bcaCreds, bca.url)]);
  await bca.reloadPeers([peerEntry(s.biCreds, s.bi.url), peerEntry(s.briCreds, s.bri.url), peerEntry(mandiriCreds, mandiri.url)]);
  [mandiriOperator, mandiriApprover, policyAdmin] = await Promise.all([mandiri.stack.signIn('bank.operator'), mandiri.stack.signIn('bank.approver'), s.bi.stack.signIn('bi.policy-admin')]);

  // An SBN Series through BI's saga, approved by the BI Approver and the Issuer Representative; every bank learns of it
  // from AssetRegistry and reads its terms from its own IPFS node.
  const issuer = await s.bi.stack.signIn('bi.issuer-rep');
  const product = (await post(s.bi, '/v1/products', s.biOperator, { name: 'SBN DvP', preset: 'SBN', contractModule: 'cashflow-module/1.0.0' })).json();
  await post(s.bi, `/v1/products/${product.id}/approve`, s.biApprover);
  const created = (
    await post(s.bi, '/v1/series', s.biOperator, {
      productId: product.id,
      terms: { name: 'SBN DvP', tokenSymbol: 'SBNDVP', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' },
    })
  ).json();
  await post(s.bi, `/v1/series/${created.id}/submit`, s.biOperator);
  await post(s.bi, `/v1/series/${created.id}/approve`, s.biApprover);
  await post(s.bi, `/v1/series/${created.id}/issuer-approve`, issuer);
  const instance = (await post(s.bi, '/v1/asset-instances', s.biOperator, { seriesId: created.id })).json();
  await post(s.bi, `/v1/asset-instances/${instance.id}/submit`, s.biOperator);
  await post(s.bi, `/v1/asset-instances/${instance.id}/approve`, s.biApprover);
  const active = await until(async () => (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${instance.id}`, cookies: s.biOperator.cookies })).json(), (i) => i.status === 'ACTIVE');
  series = { seriesCode: active.seriesCode, noto: active.noto, instanceId: active.instanceId };
  for (const [stack, session] of [[s.bri.stack, s.briOperator], [mandiri.stack, mandiriOperator]] as const) {
    await until(async () => (await stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items, (items: { seriesCode: string; status: string }[]) =>
      items.some((i) => i.seriesCode === series.seriesCode && i.status === 'ACTIVE'),
    );
  }
  // Bank BRI holds Rp5 bn of the Series; Bank Mandiri holds RD. The DFABI hook starts with its market closed, as deployed.
  s.ledger.fund(series.noto, holding('bri'), 5n * NOMINAL * unitsPerRupiah);
  dfabiHook().mirror.set(holding('bri'), 5n * NOMINAL * unitsPerRupiah);
  dfabiHook().marketOpen = false;
  s.ledger.fund(s.noto, rdWallet('mandiri'), 5n * BigInt(AMOUNT));
  // Both RD Settlement Wallets may lock and receive RD (spec §5.3), through BI's RD policy.
  for (const org of ['bri', 'mandiri']) {
    expect(await approvedRdPolicyChange(s.bi.stack.app, policyAdmin, s.biApprover, { change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true })).not.toBeNull();
  }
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
async function both(tradeId: string, done: (bri?: Trade, mandiri?: Trade) => boolean) {
  for (let i = 0; i < 400; i++) {
    await exchange();
    const [a, b] = [(await tradesAt('bri')).find((t) => t.tradeId === tradeId), (await tradesAt('mandiri')).find((t) => t.tradeId === tradeId)];
    if (done(a, b)) return { bri: a!, mandiri: b! };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never reached: ${JSON.stringify({ bri: await tradesAt('bri'), mandiri: await tradesAt('mandiri') })}`);
}

const terms = (overrides: Record<string, unknown> = {}) => ({
  buyer: 'mandiri',
  seriesCode: series.seriesCode,
  settlementMode: 'DVP',
  nominal: NOMINAL.toString(),
  cleanPrice: '99.25',
  settlementDate: '2027-03-15',
  deadline: new Date(clock.now().getTime() + 30 * minute).toISOString(),
  ...overrides,
});
const propose = async (payload: object) => {
  const { id, approved } = await instruct(s.bri, s.briOperator, s.briApprover, 'trade.proposal', payload);
  expect(approved.statusCode, approved.body).toBe(200);
  return id;
};
async function accept(tradeId: string, version = 1) {
  const { approved } = await instruct(mandiri, mandiriOperator, mandiriApprover, 'trade.acceptance', { tradeId, version });
  expect(approved.statusCode, approved.body).toBe(200);
}
/** Proposes and accepts a DvP; returns the trade id once both sides show `done`. */
async function agree(done: (bri?: Trade, mandiri?: Trade) => boolean, overrides: Record<string, unknown> = {}) {
  const tradeId = await propose(terms(overrides));
  await both(tradeId, (a, b) => b?.status === 'PROPOSED');
  await accept(tradeId);
  return { tradeId, ...(await both(tradeId, done)) };
}

describe("BI's DFABI policy, behind maker-checker: a Series' market status and a bank's DvP eligibility", () => {
  it('a BI Policy Administrator makes the change, a BI Approver checks it, then bi.policy.admin applies it to the DFABI core hook', async () => {
    const market = await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.market-status', { seriesCode: series.seriesCode, open: true });
    expect(market.approved.statusCode, market.approved.body).toBe(200);
    for (const org of ['bri', 'mandiri']) {
      const eligible = await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.eligibility', { seriesCode: series.seriesCode, organizationId: org, eligible: true });
      expect(eligible.approved.statusCode, eligible.approved.body).toBe(200);
    }
    const changes = await until(
      async () => (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/dfabi/policy/changes', cookies: policyAdmin.cookies })).json() as { status: string; change: object }[],
      (cs) => cs.length === 3 && cs.every((c) => c.status === 'APPLIED'),
    );
    expect(changes.map((c) => c.change)).toContainEqual({ change: 'eligibility', organizationId: 'mandiri', eligible: true });
    expect(dfabiHook().marketOpen).toBe(true);
    expect(dfabiHook().eligible).toEqual(new Set([holding('bri'), holding('mandiri')]));
    // Two persons also say which RD Wallet each of them is paid in, never the key that lists the payments.
    const { payees } = s.ledger.moduleOf(dfabiHook(), 'CashflowModule')!;
    for (const org of ['bri', 'mandiri']) expect(payees.get(holding(org))).toBe(s.ledger.addressOf(org, `${org}.rd.settlement`));
  });

  it('changes made at the same time both land, each under the next version', async () => {
    const [address, hook] = [...s.ledger.hooks].find(([, h]) => h.noto === series.noto)!;
    const before = hook.policyVersion!;
    const change = (n: number) => seriesPolicyChange(s.bi.stack.pool, scriptedPaladin(s.biScript, s.ledger), `test/at-once-${n}`, { group: hook.group, hook: address }, 'setMarketOpen', [true]);

    await Promise.all([change(1), change(2), change(3)]);

    expect(hook.policyVersion).toBe(before + 3);
  });

  it('a change whose version another took is sent again, not failed', async () => {
    Object.assign(s.biScript, { refuse: /^dfabi-policy\/[^/]+$/, refusal: 'StalePolicyVersion' });
    const { id } = await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.market-status', { seriesCode: series.seriesCode, open: true });
    const change = async () => (await s.bi.stack.pool.query<{ status: string; failure: string | null }>('SELECT status, failure FROM dfabi_policy_change WHERE instruction_id = $1', [id])).rows[0]!;
    expect((await until(change, (c) => !!c.failure)).status).toBe('PENDING');

    await s.bi.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now() WHERE write_key = $1', [`dfabi-policy/${id}`]);

    expect(await until(change, (c) => c.status !== 'PENDING')).toEqual({ status: 'APPLIED', failure: null });
    Object.assign(s.biScript, { refuse: undefined, refusal: undefined });
  });

  it('nobody checks their own change, a BI Operator makes none, and RD is no DFABI Series', async () => {
    const made = await post(s.bi, '/v1/instructions', policyAdmin, { operation: 'dfabi.market-status', payload: { seriesCode: series.seriesCode, open: false } });
    expect(made.statusCode).toBe(201);
    expect((await post(s.bi, `/v1/instructions/${made.json().id}/approve`, policyAdmin)).statusCode).toBe(403);
    expect((await post(s.bi, `/v1/instructions/${made.json().id}/reject`, s.biApprover)).statusCode).toBe(200);
    expect((await post(s.bi, '/v1/instructions', s.biOperator, { operation: 'dfabi.market-status', payload: { seriesCode: series.seriesCode, open: false } })).statusCode).toBe(403);
    const rd = await post(s.bi, '/v1/instructions', policyAdmin, { operation: 'dfabi.eligibility', payload: { seriesCode: 'RD', organizationId: 'bri', eligible: true } });
    expect(rd.json()).toMatchObject({ type: 'urn:rd-v2:problem:not-a-dfabi-series' });
    // A bank that never had an RD Wallet cannot be paid, so it never becomes a holder.
    const unpaid = await post(s.bi, '/v1/instructions', policyAdmin, { operation: 'dfabi.eligibility', payload: { seriesCode: series.seriesCode, organizationId: 'bca', eligible: true } });
    expect(unpaid.json()).toMatchObject({ type: 'urn:rd-v2:problem:rd-wallet-not-eligible' });
    expect(dfabiHook().marketOpen).toBe(true);
  });
});

describe('a Series paused and a bank frozen or suspended from the app, behind maker-checker', () => {
  /** Bank BRI sends Rp1 bn of the Series to Bank Mandiri on its own node. */
  const transfer = () =>
    scriptedPaladin(s.briScript, s.ledger).transferNoto(`test/transfer-${randomUUID()}`, series.noto, 'bri.dfabi.holding', 'mandiri.dfabi.holding@mandiri', (NOMINAL * unitsPerRupiah).toString(), `0x${'ab'.repeat(32)}`);
  const pauses = async () =>
    (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/dfabi/pauses', cookies: policyAdmin.cookies })).json() as { id: string; seriesCode: string; reason: string; incidentId: string | null; appliedOnLedger: boolean }[];
  const pauseHeldBy = (reason: string) => until(pauses, (ps) => ps.some((p) => p.reason === reason && p.appliedOnLedger)).then((ps) => ps.find((p) => p.reason === reason)!);
  const lift = (pauseId: string) => instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.pause.lift', { seriesCode: series.seriesCode, reason: 'Checked', pauseId });
  const change = async (id: string) => (await s.bi.stack.pool.query<{ status: string }>('SELECT status FROM dfabi_policy_change WHERE instruction_id = $1', [id])).rows[0]!.status;

  it('a frozen bank can neither send nor lock its DFABI, and can again once released', async () => {
    const freeze = (frozen: boolean) => instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.freeze', { seriesCode: series.seriesCode, organizationId: 'bri', frozen });
    const { id } = await freeze(true);
    await until(() => change(id), (status) => status === 'APPLIED');
    expect(dfabiHook().frozen).toEqual(new Set([holding('bri')]));
    await expect(transfer()).rejects.toThrow('WalletFrozen');

    const released = await freeze(false);
    await until(() => change(released.id), (status) => status === 'APPLIED');
    expect(dfabiHook().frozen).toEqual(new Set());
    const held = { bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') };
    await transfer();
    expect(dfabiHeld('bri')).toBe(held.bri - NOMINAL * unitsPerRupiah);
    // Back as it was, for the trades that follow.
    for (const [org, amount] of Object.entries(held)) {
      s.ledger.balances.get(series.noto)!.set(holding(org), amount);
      dfabiHook().mirror.set(holding(org), amount);
    }
  });

  it('a suspended bank sends and locks no DFABI, still receives it, and can send again once released', async () => {
    const suspend = (suspended: boolean) => instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.suspension', { seriesCode: series.seriesCode, organizationId: 'bri', suspended });
    const held = { bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') };
    const restore = () => {
      for (const [org, amount] of Object.entries(held)) {
        s.ledger.balances.get(series.noto)!.set(holding(org), amount);
        dfabiHook().mirror.set(holding(org), amount);
      }
    };
    const { id } = await suspend(true);
    await until(() => change(id), (status) => status === 'APPLIED');
    expect(dfabiHook().suspended).toEqual(new Set([holding('bri')]));
    await expect(transfer()).rejects.toThrow('WalletSuspended');
    s.ledger.fund(series.noto, holding('mandiri'), NOMINAL * unitsPerRupiah);
    await scriptedPaladin({ node: 'mandiri', blockHeight: 1 }, s.ledger).transferNoto(`test/transfer-${randomUUID()}`, series.noto, 'mandiri.dfabi.holding', 'bri.dfabi.holding@bri', (NOMINAL * unitsPerRupiah).toString(), `0x${'ab'.repeat(32)}`);
    expect(dfabiHeld('bri')).toBe(held.bri + NOMINAL * unitsPerRupiah);

    const released = await suspend(false);
    await until(() => change(released.id), (status) => status === 'APPLIED');
    expect(dfabiHook().suspended).toEqual(new Set());
    await transfer();
    restore();
  });

  it('a change still waiting is never applied after a later one of the same kind and bank', async () => {
    Object.assign(s.biScript, { refuse: /^dfabi-policy\/[^/]+$/, refusal: 'Scripted' });
    const freeze = await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.freeze', { seriesCode: series.seriesCode, organizationId: 'bri', frozen: true });
    await until(async () => (await s.bi.stack.pool.query('SELECT 1 FROM ledger_write WHERE write_key = $1', [`dfabi-policy/${freeze.id}`])).rowCount, (n) => n === 1);
    Object.assign(s.biScript, { refuse: undefined, refusal: undefined });

    const release = await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.freeze', { seriesCode: series.seriesCode, organizationId: 'bri', frozen: false });
    await until(() => change(release.id), (status) => status === 'APPLIED');
    await s.bi.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now()');
    await new Promise((r) => setTimeout(r, 200));

    expect(await change(freeze.id)).toBe('FAILED');
    expect(dfabiHook().frozen).toEqual(new Set());
  });

  it.each(['first', 'second'])('two pauses for two reasons hold the Series until both are lifted, the %s lifted first', async (order) => {
    const reason = `Court order ${order}`;
    await instruct(s.bi, policyAdmin, s.biApprover, 'dfabi.pause', { seriesCode: series.seriesCode, reason });
    const byAdmin = await pauseHeldBy(reason);
    expect(byAdmin.incidentId).toBeNull();
    // As reconciliation sets it, on an incident of its own.
    const { rows } = await s.bi.stack.pool.query<{ id: string }>(`INSERT INTO incident (kind, key, detail) VALUES ('dfabi-mirror-mismatch', $1, '{}') RETURNING id`, [`test/${order}`]);
    await s.bi.stack.pool.query('INSERT INTO dfabi_pause (series_code, paused, reason, incident_id) VALUES ($1, true, $2, $3)', [series.seriesCode, `Difference ${order}`, rows[0]!.id]);
    const byIncident = await pauseHeldBy(`Difference ${order}`);
    expect(dfabiHook().paused).toBe(true);
    await expect(transfer()).rejects.toThrow('SeriesPaused');
    const again = await post(s.bi, '/v1/instructions', policyAdmin, { operation: 'dfabi.pause', payload: { seriesCode: series.seriesCode, reason: 'Again' } });
    expect(again.json()).toMatchObject({ type: 'urn:rd-v2:problem:already-paused' });

    const [one, other] = order === 'first' ? [byAdmin, byIncident] : [byIncident, byAdmin];
    expect((await lift(one!.id)).approved.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300)); // several reconciliation polls
    expect((await pauses()).map((p) => p.id)).toEqual([other!.id]);
    expect(dfabiHook().paused).toBe(true);
    const twice = await post(s.bi, '/v1/instructions', policyAdmin, { operation: 'dfabi.pause.lift', payload: { seriesCode: series.seriesCode, reason: 'Twice', pauseId: one!.id } });
    expect(twice.json()).toMatchObject({ type: 'urn:rd-v2:problem:not-paused' });

    expect((await lift(other!.id)).approved.statusCode).toBe(200);
    await until(async () => dfabiHook().paused, (paused) => !paused);
    expect(await pauses()).toEqual([]);
  });
});

describe('a DvP trade settles both legs or neither in one atom the seller creates', () => {
  let settled: Awaited<ReturnType<typeof agree>>;
  const before = { dfabi: { bri: 0n, mandiri: 0n }, rd: { bri: 0n, mandiri: 0n } };

  beforeAll(async () => {
    before.dfabi = { bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') };
    before.rd = { bri: rdHeld('bri'), mandiri: rdHeld('mandiri') };
    settled = await agree((a, b) => a?.status === 'SETTLED' && b?.status === 'SETTLED');
  }, 60_000);

  it('AC-09.1: both banks hold exactly the same Settlement Amount, Nominal × clean price / 100 plus accrued interest, and one commitment', () => {
    for (const t of [settled.bri, settled.mandiri]) expect(t).toMatchObject({ settlementMode: 'DVP', cleanPrice: '99.25000', accruedInterest: ACCRUED, settlementAmount: AMOUNT });
    expect(settled.mandiri.commitment).toBe(settled.bri.commitment);
  });

  it('follows the §5.8 state machine on both sides, through the Recovery Engine', () => {
    expect(settled.bri.history.map((h) => h.status)).toEqual(forward);
    expect(settled.mandiri.history.map((h) => h.status)).toEqual(forward.filter((st) => st !== 'EXECUTING'));
    for (const t of [settled.bri, settled.mandiri]) expect(t).toMatchObject({ attempt: { status: 'SETTLED' }, failure: null, atom: settled.bri.atom });
  });

  it('DFABI moved seller → buyer and RD buyer → seller, exactly the Nominal and the Settlement Amount', () => {
    expect(dfabiHeld('bri')).toBe(before.dfabi.bri - NOMINAL * unitsPerRupiah);
    expect(dfabiHeld('mandiri')).toBe(before.dfabi.mandiri + NOMINAL * unitsPerRupiah);
    expect(rdHeld('mandiri')).toBe(before.rd.mandiri - BigInt(AMOUNT));
    expect(rdHeld('bri')).toBe(before.rd.bri + BigInt(AMOUNT));
  });

  it('AC-09.2: the atom guards a SECONDARY settlement with D_trade; seller, buyer and BI execute, only seller and buyer cancel', () => {
    const atom = s.ledger.atoms.get(settled.bri.atom!)!;
    expect(atom.status).toBe('EXECUTED');
    expect(atom.legs.map((l) => l.lockId)).toEqual([settled.bri.dfabiLockId, settled.bri.rdLockId]);
    expect(atom.executors).toHaveLength(3);
    expect(atom.executors).toContain(s.ledger.addressOf('bi', `bi.atom.${settled.tradeId}-1`));
    expect(atom.cancellers).toHaveLength(2);
    expect(atom.cancellers).not.toContain(s.ledger.addressOf('bi', `bi.atom.${settled.tradeId}-1`));
    expect(s.ledger.atomSettlements.get(settled.bri.atom!)).toMatchObject({ kind: 'SECONDARY', seriesInstance: series.instanceId.toLowerCase(), tradeCommitment: settled.bri.commitment });
  });

  it("T15: each bank's node holds the prepared outputs addressed to it; BI's backend gets no trade message and Bank BCA's node none of the states", async () => {
    for (const p of [s.bi, bca]) expect((await p.stack.pool.query("SELECT 1 FROM inbox_message WHERE message_type LIKE 'trade.%'")).rowCount).toBe(0);
    const atom = s.ledger.atoms.get(settled.bri.atom!)!;
    const outputs = atom.legs.flatMap((l) => l.outputs);
    expect(await scriptedPaladin(bcaScript, s.ledger).notoStates(series.noto, outputs)).toEqual([]);
    expect(await scriptedPaladin(bcaScript, s.ledger).notoStates(s.noto, outputs)).toEqual([]);
  });

  it('one trade, one atom: a settled trade takes no new version and cannot be cancelled', async () => {
    const again = await post(s.bri, '/v1/instructions', s.briOperator, { operation: 'trade.proposal', payload: terms({ tradeId: settled.tradeId }) });
    expect(again.json()).toMatchObject({ type: 'urn:rd-v2:problem:trade-not-revisable' });
    expect((await post(mandiri, `/v1/secondary-trades/${settled.tradeId}/cancel`, mandiriOperator, { reason: 'too late' })).statusCode).toBe(409);
  });

  it("D4: the seller's own reconciler checks its trade against the atom on its node; its Recovery Console shows the run (§9.5, §9.8)", async () => {
    type Run = { organizationId: string; findings: { scope: string; subject: string | null; class: string; detail: { atom?: string } }[] };
    const runs = async () => (await s.bri.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs', cookies: s.briApprover.cookies })).json().items as Run[];
    // A settled trade whose atom executed: nothing to report.
    const clean = await until(runs, (items) => items.length > 1);
    expect(clean[0]).toMatchObject({ organizationId: 'bri' });
    expect(clean[0]!.findings.filter((f) => f.subject === settled.tradeId)).toEqual([]);
    // Its own record now disagrees with the executed atom, long enough ago that no step can still be on its way.
    await s.bri.stack.pool.query(`UPDATE secondary_trade SET status = 'CANCELLED', updated_at = now() - interval '1 hour' WHERE trade_id = $1`, [settled.tradeId]);
    try {
      const found = await until(runs, (items) => items[0]!.findings.some((f) => f.subject === settled.tradeId));
      expect(found[0]!.findings).toContainEqual(expect.objectContaining({ scope: 'TRADE', subject: settled.tradeId, class: 'MISMATCH', detail: expect.objectContaining({ atom: 'EXECUTED' }) }));
    } finally {
      await s.bri.stack.pool.query(`UPDATE secondary_trade SET status = 'SETTLED' WHERE trade_id = $1`, [settled.tradeId]);
    }
    // A bank's runs are its own: Bank BCA, no party, finds nothing of the trade.
    const bcaViewer = await bca.stack.signIn('bank.viewer');
    const bcaRuns = (await bca.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs', cookies: bcaViewer.cookies })).json().items as Run[];
    expect(bcaRuns.flatMap((r) => r.findings)).toEqual([]);
  });
});

describe('AC-09.1: the buyer computes the amounts itself', () => {
  it('a proposal whose Settlement Amount the buyer does not compute the same is REJECTED, its commitment notwithstanding', async () => {
    const tradeId = randomUUID();
    const payload = {
      tradeId,
      version: 1,
      seller: 'bri',
      buyer: 'mandiri',
      seriesCode: series.seriesCode,
      seriesInstance: series.instanceId.toLowerCase(),
      rdInstance: (await s.bri.stack.pool.query("SELECT instance_id FROM registry_instance WHERE series_code = 'RD'")).rows[0].instance_id.toLowerCase(),
      settlementMode: 'DVP',
      nominal: NOMINAL.toString(),
      cleanPrice: '99.25',
      accruedInterest: '0', // the seller left out accrued interest
      settlementAmount: '9925000000000',
      settlementDate: '2027-03-15',
      calendarVersion: 1,
      deadline: Math.floor(Date.now() / 1000) + 3600,
      salt: hexlify(randomBytes(32)),
      commitment: '',
    };
    payload.commitment = tradeCommitment(1337, { ...payload, nominal: (NOMINAL * unitsPerRupiah).toString(), cleanPrice: '9925000' });
    expect((await call(mandiri.url, s.briCreds, 'POST', '/v1/messages', signed(s.briCreds, 'mandiri', { messageType: 'trade.proposal', payload }))).status).toBe(202);
    await mandiri.process();
    const t = (await tradesAt('mandiri')).find((x) => x.tradeId === tradeId)!;
    expect(t.status).toBe('REJECTED');
    expect(t.failure).toContain(`Settlement Amount ${AMOUNT}`);
  });

  it('keeps all five decimals of a clean price on both sides, and refuses a sixth', async () => {
    const six = await post(s.bri, '/v1/instructions', s.briOperator, { operation: 'trade.proposal', payload: terms({ cleanPrice: '93.170115' }) });
    expect(six.statusCode).toBe(400);

    const tradeId = await propose(terms({ cleanPrice: '93.17011' }));
    const { bri, mandiri: buyer } = await both(tradeId, (_, b) => !!b);

    // Rp931,701,100 principal plus the same accrued interest, Rp10,593,922.65.
    for (const t of [bri, buyer]) expect(t).toMatchObject({ status: 'PROPOSED', cleanPrice: '93.17011', settlementAmount: '9422950226500' });
  });

  it('the seller cannot propose a clean price whose principal is not whole sen', async () => {
    const res = await post(s.bri, '/v1/instructions', s.briOperator, { operation: 'trade.proposal', payload: terms({ nominal: '1000001', cleanPrice: '99.1234' }) });
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:price-not-whole-sen' });
  });
});

describe('AC-09.3: a trade priced cum-coupon never crosses the Record Date checkpoint', () => {
  it('the seller cannot set D_trade past the next Record Date checkpoint, nor settle after the Record Date', async () => {
    // Coupon 2027-07-15, Record Date 2027-07-13 (two business days before), checkpoint 00:00 WIB on 2027-07-14.
    const late = await post(s.bri, '/v1/instructions', s.briOperator, { operation: 'trade.proposal', payload: terms({ deadline: '2027-07-14T00:00:01+07:00' }) });
    expect(late.json()).toMatchObject({ type: 'urn:rd-v2:problem:deadline-crosses-record-date' });
    const exCoupon = await post(s.bri, '/v1/instructions', s.briOperator, { operation: 'trade.proposal', payload: terms({ settlementDate: '2027-07-14' }) });
    expect(exCoupon.json()).toMatchObject({ type: 'urn:rd-v2:problem:settlement-ex-coupon' });
  });
});

describe('cancellation and recovery return every lock to its owner', () => {
  it('the buyer cancels after both legs are delegated: the atom is cancelled and both banks end CANCELLED, nothing moved', async () => {
    // The settlement guard refuses execution inside a freeze window (T20), so the delegated atom waits for a decision.
    const entry = registryEntry();
    const now = Math.floor(Date.now() / 1000);
    entry.metadata = { ...entry.metadata, freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 };
    const dfabi = { bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') };
    const rd = { bri: rdHeld('bri'), mandiri: rdHeld('mandiri') };
    try {
      const refused = await agree((a) => a?.status === 'EXECUTING' && !!a.failure?.includes('InsideFreezeWindow'));
      expect(refused.mandiri.status).toBe('DELEGATED');
      expect(s.ledger.atoms.get(refused.bri.atom!)!.status).toBe('PENDING');

      const res = await post(mandiri, `/v1/secondary-trades/${refused.tradeId}/cancel`, mandiriOperator, { reason: 'freeze window' });
      expect(res.statusCode, res.body).toBe(202);
      const ended = await both(refused.tradeId, (a, b) => a?.status === 'CANCELLED' && b?.status === 'CANCELLED');
      expect(ended.bri.history.map((h) => h.status)).toContain('CANCELLING');
      expect(ended.bri.failure).toContain('Cancelled by mandiri: freeze window');
      expect(s.ledger.atoms.get(refused.bri.atom!)!.status).toBe('CANCELLED');
      expect({ bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') }).toEqual(dfabi);
      expect({ bri: rdHeld('bri'), mandiri: rdHeld('mandiri') }).toEqual(rd);
    } finally {
      entry.metadata = { ...entry.metadata, freezeWindowStart: 0, freezeWindowEnd: 0 };
    }
  }, 60_000);

  it("T27-B: a cancellation that lands while the buyer's step is mid-way is never overwritten by that step; both banks end with one outcome", async () => {
    const dfabi = { bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') };
    const rd = { bri: rdHeld('bri'), mandiri: rdHeld('mandiri') };
    const tradeId = await propose(terms());
    await both(tradeId, (a, b) => b?.status === 'PROPOSED');
    // Bank Mandiri's Operator cancels while its node is reading the seller's atom for the PREPARED step that delegates.
    let cancelled: { statusCode: number; body: string } | undefined;
    const arm = () => {
      duringAtomRead = async () => {
        const { rows } = await mandiri.stack.pool.query<{ status: string }>('SELECT status FROM secondary_trade WHERE trade_id = $1', [tradeId]);
        if (rows[0]?.status !== 'PREPARED') return arm();
        cancelled = await post(mandiri, `/v1/secondary-trades/${tradeId}/cancel`, mandiriOperator, { reason: 'mid-step' });
      };
    };
    arm();
    try {
      await accept(tradeId);
      const ended = await both(tradeId, (a, b) => ['CANCELLED', 'SETTLED'].includes(a?.status ?? '') && ['CANCELLED', 'SETTLED'].includes(b?.status ?? ''));
      expect(cancelled?.statusCode, cancelled?.body).toBe(202);
      const history = ended.mandiri.history.map((h) => h.status);
      expect(history.slice(history.indexOf('CANCELLING') + 1)).toEqual(['CANCELLED']);
      expect([ended.bri.status, ended.mandiri.status]).toEqual(['CANCELLED', 'CANCELLED']);
      expect({ bri: dfabiHeld('bri'), mandiri: dfabiHeld('mandiri') }).toEqual(dfabi);
      expect({ bri: rdHeld('bri'), mandiri: rdHeld('mandiri') }).toEqual(rd);
    } finally {
      duringAtomRead = undefined;
    }
  }, 60_000);

  it('ADR-0024: past D_trade a single Bank Operator cannot cancel; recovery goes through the Recovery Console (D2)', async () => {
    const entry = registryEntry();
    const now = Math.floor(Date.now() / 1000);
    entry.metadata = { ...entry.metadata, freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 };
    try {
      const refused = await agree((a, b) => a?.status === 'EXECUTING' && b?.status === 'DELEGATED' && !!a.failure);
      clock.offsetMs = 31 * minute; // past D_trade (30 min), inside the grace period: the atom can no longer execute
      const res = await post(mandiri, `/v1/secondary-trades/${refused.tradeId}/cancel`, mandiriOperator, { reason: 'late' });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ type: expect.stringContaining('trade-in-recovery') });
      clock.offsetMs = 40 * minute;
      await both(refused.tradeId, (a, b) => a?.status === 'CANCELLED' && b?.status === 'CANCELLED');
    } finally {
      clock.offsetMs = 0;
      entry.metadata = { ...entry.metadata, freezeWindowStart: 0, freezeWindowEnd: 0 };
    }
  }, 60_000);

  it('T20 / AC-09.3: a delegated atom the guard refuses is recovered past D_trade (RECOVERY_PENDING → CANCELLED)', async () => {
    const entry = registryEntry();
    const now = Math.floor(Date.now() / 1000);
    entry.metadata = { ...entry.metadata, freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 };
    const dfabi = dfabiHeld('bri');
    try {
      const refused = await agree((a, b) => a?.status === 'EXECUTING' && b?.status === 'DELEGATED' && !!a.failure);
      clock.offsetMs = 40 * minute; // past D_trade (30 min) and the 5 min grace period
      const ended = await both(refused.tradeId, (a, b) => a?.status === 'CANCELLED' && b?.status === 'CANCELLED');
      for (const t of [ended.bri, ended.mandiri]) expect(t.history.map((h) => h.status)).toContain('RECOVERY_PENDING');
      expect(dfabiHeld('bri')).toBe(dfabi);
      // The seller no longer expects the RD, and says so once. The buyer's lock is returned: BI has nothing to write.
      clock.offsetMs = 41 * minute;
      const withdrawals = async () => {
        await s.bri.deliver();
        await s.bi.process();
        const { rows } = await s.bri.stack.pool.query('SELECT rd_acceptance FROM secondary_trade WHERE trade_id = $1', [refused.tradeId]);
        return (await s.bi.stack.pool.query('SELECT payer, done_at FROM rd_acceptance_withdrawal WHERE nonce = $1', [rows[0].rd_acceptance.nonce])).rows;
      };
      expect(await until(withdrawals, ([w]) => !!w?.done_at)).toMatchObject([{ payer: 'mandiri' }]);
    } finally {
      entry.metadata = { ...entry.metadata, freezeWindowStart: 0, freezeWindowEnd: 0 };
    }
  }, 60_000);

  it("the DFABI core hook refuses a lock while the Series' market is closed: the seller's trade FAILS, nothing locked", async () => {
    dfabiHook().marketOpen = false;
    try {
      const failed = await agree((a) => a?.status === 'FAILED');
      expect(failed.bri.failure).toContain('MarketClosed');
      await both(failed.tradeId, (a, b) => b?.status === 'CANCELLED');
    } finally {
      dfabiHook().marketOpen = true;
    }
  }, 60_000);
});
