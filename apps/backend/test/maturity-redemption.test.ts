// S1: Maturity and Redemption (#101, spec §5.10, FR-11). BI's and Bank BRI's backends with their peer listeners, the real
// Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD and DFABI core hooks, Noto locks, the
// RestrictedAtom and the settlement guard's Redemption check on a Besu clock the test moves. An SBN and an SRBI Series are
// deployed; their ownership at the trading cutoff is scripted (Bank BRI holds Rp4 bn of the SBN, the custodian the rest).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NotoCoinEvent } from '../src/paladin.ts';
import { refuseFirstTries, retriedWrites, startIssuanceStacks, until } from './issuance-stacks.ts';
import { reconciliation } from '../src/reconciliation.ts';
import { clock } from './peer-stack.ts';
import { scriptedPaladin } from './scripted-paladin.ts';
import type { Session } from './stack.ts';
import { approvedRdPolicyChange, setCirculationLimit } from './rd-policy-change.ts';

const minute = 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
/** Rupiah as raw ledger units (ADR-0003). */
const raw = (rupiah: number) => BigInt(rupiah) * 10_000n;
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const now = () => Math.floor(Date.now() / 1000);
// The Series' trading cutoff an hour ago, its Maturity an hour from now: D_redemption (30 min) of a first attempt ends
// before Maturity; a second attempt opened half an hour later spans it.
const cutoff = now() - 3600;
const maturity = now() + 3600;

type Stacks = Awaited<ReturnType<typeof startIssuanceStacks>>;
interface RedemptionEvent {
  id: string;
  eventId: string;
  status: string;
  issuerAccount: string;
  total: string | null;
  holdings: { organizationId: string; unlocked: string; locked: string }[] | null;
  funding: { mint?: object } | null;
  failure: object | null;
}
interface Redemption {
  entitlementId: string;
  organizationId: string;
  nominal: string;
  amount: string;
  status: string;
  authorizationStatus: string | null;
  attemptNumber: number;
  atom: string | null;
  failure: string | null;
  history: { status: string }[];
}

let s: Stacks;
let issuer: Session;
let checkpointBlock: number;

const biPost = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
const biGet = (url: string, session = s.biOperator) => s.bi.stack.app.inject({ method: 'GET', url, cookies: session.cookies });
const briGet = (url: string) => s.bri.stack.app.inject({ method: 'GET', url, cookies: s.briOperator.cookies });
/** BRI's Operator asks to redeem its Entitlement and BRI's Approver approves it (D5, like rd.redemption); the approval's response. */
const redeem = async (entitlementId: string) => {
  const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'dfabi.redemption', payload: { entitlementId } } });
  expect(made.statusCode, made.body).toBe(201);
  return s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
};
const events = async () => (await biGet('/v1/redemption-events')).json() as RedemptionEvent[];
const redemptionsAt = async (side: 'bi' | 'bri') => ((side === 'bi' ? await biGet('/v1/redemptions') : await briGet('/v1/redemptions')).json() as Redemption[]);
/** A reconciliation run of BI's RD supply and hook mirror now (spec §9.5): the latest run with its findings. */
async function reconciled() {
  const log = { warn: () => {}, info: () => {}, error: () => {} } as never;
  const run = reconciliation({ pool: s.bi.stack.pool, paladin: scriptedPaladin(s.biScript, s.ledger), mockRtgs: s.mockRtgs, organizationId: 'bi', intervalMs: 3_600_000, settlementLimitMs: 900_000, pollMs: 3_600_000, now: clock.now, log });
  expect((await run.reconcile()).clean).toBe(true);
  return (await biGet('/v1/reconciliation/runs?limit=1')).json().items[0] as { t: string; s: string; iP: string; rP: string; findings: { class: string }[] };
}
const rtgs = async (account: string) => BigInt((await s.mockRtgs.accounts()).find((a) => a.id === account)!.balance);

async function exchange() {
  for (let round = 0; round < 3; round++) {
    for (const p of [s.bi, s.bri]) await p.deliver();
    for (const p of [s.bi, s.bri]) await p.process();
  }
}

/** Exchanges messages until both sides show BRI's Redemption of `seriesCode` in a state `done` accepts. */
async function both(done: (bi: Redemption, bri: Redemption) => boolean) {
  for (let i = 0; i < 400; i++) {
    await exchange();
    const [[a], [b]] = [await redemptionsAt('bi'), await redemptionsAt('bri')];
    if (a && b && done(a, b)) return { bi: a, bri: b };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never reached the expected state: ${JSON.stringify({ bi: await redemptionsAt('bi'), bri: await redemptionsAt('bri') })}`);
}

/** A deployed, active DFABI Series of `preset`, with its ownership at the trading cutoff and now scripted. */
async function series(preset: 'SBN' | 'SRBI', n: number, holdings: { custodian: bigint; bri: bigint }) {
  const product = (
    await biPost('/v1/products', s.biOperator, { name: `${preset} redemption ${n}`, preset, contractModule: preset === 'SBN' ? 'fixed-coupon-module/1.0.0' : 'discount-module/1.0.0' })
  ).json();
  const terms =
    preset === 'SBN'
      ? { name: `SBN redemption ${n}`, tokenSymbol: `SBNRED${n}`, issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' }
      : { name: `SRBI redemption ${n}`, tokenSymbol: `SRBIRED${n}`, issueDate: '2027-01-08', maturityDate: '2027-07-09' };
  const created = (await biPost('/v1/series', s.biOperator, { productId: product.id, terms })).json();
  await biPost(`/v1/series/${created.id}/submit`, s.biOperator);
  await biPost(`/v1/series/${created.id}/approve`, s.biApprover);
  if (preset === 'SBN') await biPost(`/v1/series/${created.id}/issuer-approve`, issuer);
  const made = (await biPost('/v1/asset-instances', s.biOperator, { seriesId: created.id })).json();
  await biPost(`/v1/asset-instances/${made.id}/submit`, s.biOperator);
  await biPost(`/v1/asset-instances/${made.id}/approve`, s.biApprover);
  const instance = await until(async () => (await biGet(`/v1/asset-instances/${made.id}`)).json(), (i) => i.status === 'ACTIVE');
  await until(async () => (await briGet('/v1/asset-registry')).json().items, (items: { seriesCode: string }[]) => items.some((i) => i.seriesCode === instance.seriesCode));

  // AssetRegistry: the trading cutoff has passed, Maturity has not.
  const entry = s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(instance.instanceId)!;
  Object.assign(entry.metadata, { tradingCutoff: cutoff, maturityDate: maturity });
  // Noto history: the custodian minted it all, then sold BRI its holding, before the cutoff.
  const [custodian, bri] = [s.ledger.addressOf('bi', 'bi.custodian'), s.ledger.addressOf('bri', 'bri.dfabi.holding')];
  const base = s.ledger.block;
  const at = (offset: number, e: Partial<NotoCoinEvent>): NotoCoinEvent => ({ transactionHash: id(0xf000 + n * 16 + offset), blockNumber: base + offset, transactionIndex: 0, logIndex: 0, inputs: [], outputs: [], lockedOutputs: [], ...e });
  const coin = (k: number) => id(n * 1000 + k);
  s.ledger.coinHistory.set(instance.noto, {
    events: [at(1, { outputs: [coin(1)] }), at(2, { inputs: [coin(1)], outputs: [coin(2), coin(3)] })],
    states: {
      [coin(1)]: { owner: custodian, amount: String(holdings.custodian + holdings.bri) },
      [coin(2)]: { owner: bri, amount: String(holdings.bri) },
      [coin(3)]: { owner: custodian, amount: String(holdings.custodian) },
    },
  });
  s.ledger.hooks.get(instance.hook)!.mirror = new Map([
    [custodian, holdings.custodian],
    [bri, holdings.bri],
  ]);
  checkpointBlock = base + 3;
  s.ledger.block = base + 6;
  s.biScript.blockHeight = s.ledger.block;
  s.ledger.timestampOf = (b) => cutoff + (b - checkpointBlock - 1);
  // The live ledger: what each Wallet holds now.
  s.ledger.fund(instance.noto, custodian, holdings.custodian);
  s.ledger.fund(instance.noto, bri, holdings.bri);
  return instance as { id: string; instanceId: string; noto: string; hook: string; seriesCode: string };
}

beforeAll(async () => {
  const config = { atomDeadlineMs: 30 * minute, recoveryGracePeriodMs: 1000 };
  s = await startIssuanceStacks((a) => a, config, config);
  await refuseFirstTries(s, 'dfabi.redemption-funding/.+');
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  issuer = await s.bi.stack.signIn('bi.issuer-rep');
  const policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
  // BI's RD policy lets the Treasury Wallet pay BRI's RD Settlement Wallet.
  for (const [organizationId, wallet] of [['bri', 'bri.rd.settlement'], ['bi', 'bi.rd.treasury']]) {
    expect(await approvedRdPolicyChange(s.bi.stack.app, policyAdmin, s.biApprover, { change: 'eligibility', organizationId, wallet, eligible: true })).not.toBeNull();
  }
  s.ledger.now = () => clock.now().getTime();
}, 60_000);

afterAll(async () => {
  const steps = (await retriedWrites(s)).map((w) => w.split('/').at(-1));
  expect(new Set(steps)).toEqual(new Set(['register', 'mint', 'bri', 'trading-closed', 'registry-trading-closed', 'matured', 'registry-matured']));
  await s.stop();
});
afterEach(() => {
  clock.offsetMs = 0;
});

describe('the Redemption of an SBN Series at Maturity', () => {
  let instance: Awaited<ReturnType<typeof series>>;
  let event: RedemptionEvent;
  const [inventory, held, trade] = [raw(6_000_000_000), raw(4_000_000_000), raw(1_000_000_000)];
  const treasury = () => s.ledger.addressOf('bi', 'bi.rd.treasury');
  const settlement = () => s.ledger.addressOf('bri', 'bri.rd.settlement');
  const mints = () => s.biScript.submitted!.filter((m) => m === 'mintNoto').length;
  let mintsBefore: number;

  beforeAll(async () => {
    instance = await series('SBN', 1, { custodian: inventory, bri: held });
  });

  it('finalizes each holder bank its Redemption Entitlement from its holding at the trading cutoff', async () => {
    const res = await biPost('/v1/redemption-events', s.biOperator, { assetInstanceId: instance.id });

    expect(res.statusCode).toBe(201);
    event = res.json();
    // The custodian's unsold inventory is redeemed by nobody; BRI's Rp4 bn is paid at face.
    expect(event).toMatchObject({ status: 'PENDING_APPROVAL', issuerAccount: 'government.rkun', total: String(held), holdings: [{ organizationId: 'bri', unlocked: String(held), locked: '0' }] });
    expect((await biPost('/v1/redemption-events', s.biOperator, { assetInstanceId: instance.id })).statusCode).toBe(409);
  });

  const hours = async (open: boolean) => expect((await s.rtgs.app.inject({ method: 'PUT', url: '/v1/service-hours', headers: s.rtgs.auth, payload: { open } })).statusCode).toBe(200);
  const fundingFailure = (expected: RegExp) =>
    until(async () => (await s.bi.stack.pool.query<{ message: string | null }>(`SELECT failure->>'message' AS message FROM redemption_event WHERE id = $1`, [event.id])).rows[0]!.message, (m) => expected.test(m ?? ''));

  it("needs the BI Approver's then the Issuer Representative's approval, never its maker's", async () => {
    expect((await biPost(`/v1/redemption-events/${event.id}/issuer-approve`, issuer)).statusCode).toBe(409);
    const approved = await biPost(`/v1/redemption-events/${event.id}/approve`, s.biApprover);
    expect(approved.json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL' });
    // Nothing moves before the Issuer's approval.
    expect(await rtgs('government.rkun')).toBe(100_000_000_000_000_000n);
    mintsBefore = mints();
    const policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
    await setCirculationLimit(s.bi.stack.app, policyAdmin, s.biApprover, '100');
    expect((await biPost(`/v1/redemption-events/${event.id}/issuer-approve`, issuer)).json()).toMatchObject({ status: 'APPROVED' });
    // Nothing is debited while the RD hook would refuse the mint; once it would not, the event is funded by itself.
    await fundingFailure(/limit on RD in circulation/);
    expect(await rtgs('government.rkun')).toBe(100_000_000_000_000_000n);
    await hours(false);
    await setCirculationLimit(s.bi.stack.app, policyAdmin, s.biApprover);
    await fundingFailure(/outside/i);
  });

  it('goes on after the hook refused the mint of a debit already booked: the limit raised, the event is funded without a second debit', async () => {
    const policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
    // Lowered between the check and the mint, which no check before the debit can see.
    await setCirculationLimit(s.bi.stack.app, policyAdmin, s.biApprover, '100');
    await hours(true);
    await fundingFailure(/stopped after 5 refusals.*CirculationLimitExceeded/);
    expect(await rtgs('government.rkun')).toBe(100_000_000_000_000_000n - held);
    expect(mints()).toBe(mintsBefore);
    // Nobody ends the funding's attempt by hand, deadline passed or not: it holds no lock or atom, and its mint may still land.
    const attempt = (await s.bi.stack.pool.query<{ id: string }>(`SELECT id FROM settlement_attempt WHERE operation_type = 'dfabi.redemption-funding' AND business_reference = $1`, [event.eventId])).rows[0]!;
    clock.offsetMs = 10 * 365 * 24 * 60 * minute;
    const recovery = await biPost('/v1/instructions', s.biOperator, { operation: 'settlement-attempt.recover', payload: { attemptId: attempt.id } });
    clock.offsetMs = 0;
    expect(recovery.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:nothing-to-recover' });

    await setCirculationLimit(s.bi.stack.app, policyAdmin, s.biApprover);
    await s.bi.stack.pool.query(`UPDATE incident SET status = 'RESOLVED' WHERE kind = 'ledger-write-refused'`);
  });

  it('funds the event once: the Government is debited, BI mints the total to the Treasury Wallet once and reserves it (AC-11.1)', async () => {
    event = await until(async () => (await events()).find((e) => e.id === event.id)!, (e) => e.status === 'FUNDED');

    expect(await rtgs('government.rkun')).toBe(100_000_000_000_000_000n - held);
    expect(await rtgs('bi.rd.technical')).toBe(held);
    expect(s.ledger.balances.get(s.noto)!.get(treasury())).toBe(held);
    expect(mints() - mintsBefore).toBe(1);
    const rdHook = s.ledger.hooks.get(s.hook)!;
    // Its own funding reference, reserved for the event and outside the per-issuance limit (spec §5.10, §5.11).
    expect([...rdHook.redemptionFundings.values()]).toEqual([held]);
    expect([...rdHook.authorizations.values()]).toMatchObject([{ status: 'AUTHORIZED', beneficiary: settlement(), amount: held, paymentType: 1 }]);
    // After the trading cutoff only Redemption remains.
    expect(s.ledger.hooks.get(instance.hook)!.status).toBe('TRADING_CLOSED');
    // Mirrored in the registry, and reflected by BRI's backend (#102).
    expect(s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(instance.instanceId)!.status).toBe('TRADING_CLOSED');
    await until(async () => (await briGet('/v1/asset-registry')).json().items, (items: { instanceId: string; status: string }[]) => items.some((i) => i.instanceId === instance.instanceId && i.status === 'TRADING_CLOSED'));
    // T = S + I_p + R_p after funding (AC-03.4).
    expect(await reconciled()).toMatchObject({ t: String(held), s: String(held), iP: '0', rP: '0', findings: [] });
  });

  it("tells BRI only its own Entitlement, and burns nothing until BRI's Operator redeems", async () => {
    const { bri } = await both((_a, b) => b.status === 'OPEN');
    expect(bri).toMatchObject({ organizationId: 'bri', nominal: String(held), amount: String(held), authorizationStatus: null });
    expect(s.ledger.balances.get(instance.noto)!.get(s.ledger.addressOf('bri', 'bri.dfabi.holding'))).toBe(held);
  });

  it('burn-locks nothing on the Operator alone: redeeming needs a Bank Approver, never its maker (D5)', async () => {
    const [r] = await redemptionsAt('bri');
    expect((await s.bri.stack.app.inject({ method: 'POST', url: `/v1/redemptions/${r!.entitlementId}/redeem`, ...s.briOperator })).statusCode).toBe(404);
    const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'dfabi.redemption', payload: { entitlementId: r!.entitlementId } } });
    expect(made.statusCode, made.body).toBe(201);
    expect((await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briOperator })).statusCode).toBe(403);
    await new Promise((done) => setTimeout(done, 100));
    expect((await redemptionsAt('bri'))[0]!.status).toBe('OPEN');
    // A second request while one waits is refused; the waiting one is rejected so later tests redeem afresh.
    const again = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'dfabi.redemption', payload: { entitlementId: r!.entitlementId } } });
    expect(again.statusCode).toBe(409);
    expect((await s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/reject`, ...s.briApprover })).statusCode).toBe(200);
  });

  const tradeLock = id(0x7ade);
  it('redeems only the spendable holding: holdings locked in an expired trade are recovered first', async () => {
    const bri = s.ledger.addressOf('bri', 'bri.dfabi.holding');
    // An expired trade still holds Rp1 bn of BRI's holding in a lock.
    s.ledger.balances.get(instance.noto)!.set(bri, held - trade);
    s.ledger.locks.set(tradeLock, { noto: instance.noto, owner: bri, amount: trade, spender: bri, recipients: [{ to: bri, amount: trade }], active: true });
    const [r] = await redemptionsAt('bri');

    const res = await redeem(r!.entitlementId);

    expect(res.statusCode).toBe(200);
    const after = await until(async () => (await redemptionsAt('bri'))[0]!, (x) => x.status === 'OPEN' && !!x.failure);
    expect(after.failure).toMatch(/recover the locked holdings first/);
    expect([...s.ledger.locks.values()].filter((l) => l.noto === instance.noto && l.active)).toHaveLength(1);
    // The trade's recovery returns the holding.
    s.ledger.unlock(tradeLock, 'cancel');
  });

  it('holds the atom until Maturity: both legs delegated, the Payment Authorization RESERVED (T23)', async () => {
    const [r] = await redemptionsAt('bri');
    await redeem(r!.entitlementId);

    const { bi } = await both((a, b) => a.status === 'DELEGATED' && b.status === 'DELEGATED' && !!a.failure);

    expect(bi.failure).toMatch(/waits for the maturity date/);
    expect(bi.authorizationStatus).toBe('RESERVED');
    expect(s.ledger.atoms.get(bi.atom!)!.status).toBe('PENDING');
    expect(s.ledger.atomSettlements.get(bi.atom!)!.kind).toBe('REDEMPTION');
    // The burn-lock is BRI's own holding, locked with its own Signing Identity.
    const burn = [...s.ledger.locks.values()].find((l) => l.noto === instance.noto && l.active)!;
    expect(burn).toMatchObject({ owner: s.ledger.addressOf('bri', 'bri.dfabi.holding'), amount: held, burn: true, spender: bi.atom });
  });

  it('a missed D_redemption ends the attempt, not the obligation: both locks return, then the authorization is RELEASED (T22)', async () => {
    clock.offsetMs = 31 * minute;

    const { bi, bri } = await both((a, b) => a.status === 'OPEN' && b.status === 'OPEN' && a.authorizationStatus === 'RELEASED');

    expect(bi.history.map((h) => h.status).slice(-2)).toEqual([expect.stringMatching(/^(DELEGATED|RECOVERY_PENDING)$/), 'OPEN']);
    expect(bri.failure).toMatch(/stays open/);
    expect(s.ledger.atoms.get(bi.atom ?? [...s.ledger.atoms.keys()].at(-1)!)!.status).toBe('CANCELLED');
    expect(s.ledger.balances.get(instance.noto)!.get(s.ledger.addressOf('bri', 'bri.dfabi.holding'))).toBe(held);
    expect(s.ledger.balances.get(s.noto)!.get(treasury())).toBe(held);
    // Recovery never re-mints, and the event stays funded.
    expect(mints() - mintsBefore).toBe(1);
    expect((await events()).find((e) => e.id === event.id)!.status).toBe('FUNDED');
  });

  it('settles a new attempt atomically from Maturity: the holding burns, BRI is paid, the authorization CONSUMED (T21)', async () => {
    clock.offsetMs = 31 * minute;
    const [r] = await redemptionsAt('bri');
    await redeem(r!.entitlementId);
    await both((a, b) => a.status === 'DELEGATED' && b.status === 'DELEGATED');
    clock.offsetMs = 60.5 * minute;

    const { bi, bri } = await both((a, b) => a.status === 'SETTLED' && b.status === 'SETTLED');

    // Attempt 1 ended on the locked holdings, attempt 2 at D_redemption.
    expect(bri.attemptNumber).toBe(3);
    expect(bi.authorizationStatus).toBe('CONSUMED');
    expect(bi.history.map((h) => h.status).slice(-4)).toEqual(['DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
    expect([...s.ledger.hooks.get(s.hook)!.authorizations.values()][0]!.status).toBe('CONSUMED');
    // The DFABI mirror and supply drop by the burned holding; the custodian's inventory stays.
    expect(s.ledger.hooks.get(instance.hook)!.mirror.get(s.ledger.addressOf('bri', 'bri.dfabi.holding'))).toBe(0n);
    const balances = (await biGet('/v1/dfabi/balances')).json() as { seriesCode: string; issuerInventory: string; circulatingSupply: string }[];
    expect(balances.find((b) => b.seriesCode === instance.seriesCode)).toMatchObject({ issuerInventory: String(inventory), circulatingSupply: '0' });
    expect(s.ledger.balances.get(s.noto)!.get(settlement())).toBe(held);
    expect(s.ledger.balances.get(s.noto)!.get(treasury())).toBe(0n);
    const settled = await until(async () => (await events()).find((e) => e.id === event.id)!, (e) => e.status === 'SETTLED');
    expect(settled.status).toBe('SETTLED');
    expect(s.ledger.hooks.get(instance.hook)!.status).toBe('MATURED');
    await until(async () => (await briGet('/v1/asset-registry')).json().items, (items: { instanceId: string; status: string }[]) => items.some((i) => i.instanceId === instance.instanceId && i.status === 'MATURED'));
    expect(mints() - mintsBefore).toBe(1);
    expect(await reconciled()).toMatchObject({ t: String(held), s: String(held), iP: '0', findings: [] });
  }, 30_000);

  it('reconciles payment authorizations and Settlement Attempts against the ledger: a difference past the settlement time limit is a mismatch with its own incident, no pause (AC-14.1, #105)', async () => {
    const [settled] = (await redemptionsAt('bi')).filter((r) => r.status === 'SETTLED');
    const authorization = s.ledger.hooks.get(s.hook)!.authorizations.get(settled!.entitlementId)!;
    const { rows } = await s.bi.stack.pool.query<{ lock_id: string }>(
      `SELECT l->>'lockId' AS lock_id FROM settlement_attempt, jsonb_array_elements(locks) l WHERE status = 'SETTLED' ORDER BY updated_at DESC LIMIT 1`,
    );
    const lock = s.ledger.locks.get(rows[0]!.lock_id)!;
    authorization.status = 'RESERVED'; // the hook disagrees with BI's settled Redemption
    lock.active = true; // a settled attempt whose lock the ledger still holds
    try {
      const log = { warn: () => {}, info: () => {}, error: () => {} } as never;
      const later = () => new Date(clock.now().getTime() + 16 * minute);
      const run = reconciliation({ pool: s.bi.stack.pool, paladin: scriptedPaladin(s.biScript, s.ledger), mockRtgs: s.mockRtgs, organizationId: 'bi', intervalMs: 3_600_000, settlementLimitMs: 900_000, pollMs: 3_600_000, now: later, log });
      expect((await run.reconcile('INTERVAL')).clean).toBe(false);
      const { findings } = (await biGet('/v1/reconciliation/runs?limit=1')).json().items[0] as { findings: { scope: string; subject: string; class: string; incidentId: string | null }[] };
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ scope: 'PAYMENT_AUTHORIZATION', subject: settled!.entitlementId, class: 'MISMATCH', incidentId: expect.any(String) }),
          expect.objectContaining({ scope: 'SETTLEMENT_ATTEMPT', class: 'MISMATCH', incidentId: expect.any(String) }),
        ]),
      );
      expect(s.ledger.hooks.get(s.hook)!.conversionPaused).toBe(false);
    } finally {
      authorization.status = 'CONSUMED';
      lock.active = false;
    }
    expect((await reconciled()).findings).toEqual([]);
  });
});

describe('the Redemption Event of an SRBI Series', () => {
  it('is funded from BI Monetary Operations once the BI Approver approves; no Issuer approval (AC-11.2)', async () => {
    const before = await rtgs('bi.monetary-operations');
    const instance = await series('SRBI', 2, { custodian: raw(9_000_000_000), bri: raw(2_000_000_000) });
    const made = (await biPost('/v1/redemption-events', s.biOperator, { assetInstanceId: instance.id })).json() as RedemptionEvent;
    expect(made).toMatchObject({ status: 'PENDING_APPROVAL', issuerAccount: 'bi.monetary-operations', total: String(raw(2_000_000_000)) });
    expect((await biPost(`/v1/redemption-events/${made.id}/approve`, s.biOperator)).statusCode).toBe(403);

    expect((await biPost(`/v1/redemption-events/${made.id}/approve`, s.biApprover)).json()).toMatchObject({ status: 'APPROVED' });

    await until(async () => (await events()).find((e) => e.id === made.id)!, (e) => e.status === 'FUNDED');
    expect(before - (await rtgs('bi.monetary-operations'))).toBe(raw(2_000_000_000));
  });

  it('never reuses the authorization of a final atom whose callback is incomplete (T22)', async () => {
    const { bri: open } = await both((_a, b) => b.status === 'OPEN');
    clock.offsetMs = 31 * minute;
    await redeem(open.entitlementId);
    await both((a, b) => a.status === 'DELEGATED' && b.status === 'DELEGATED');
    s.ledger.callbacksFail = true;
    clock.offsetMs = 60.5 * minute;

    const { bi } = await both((a, b) => a.status === 'LEDGER_SETTLED' && b.status === 'SETTLED' && !!a.failure);

    expect(bi.failure).toMatch(/callback is incomplete/);
    expect(bi.authorizationStatus).toBe('RESERVED');
    expect(s.ledger.hooks.get(s.hook)!.authorizations.get(open.entitlementId)!.status).toBe('RESERVED');
    // Past D_redemption nothing reopens it: the atom is final, and no second attempt starts.
    clock.offsetMs = 120 * minute;
    const atoms = s.ledger.atoms.size;
    await new Promise((r) => setTimeout(r, 300));
    await exchange();
    expect((await redemptionsAt('bi'))[0]).toMatchObject({ status: 'LEDGER_SETTLED', authorizationStatus: 'RESERVED' });
    expect(s.ledger.atoms.size).toBe(atoms);
    s.ledger.callbacksFail = false;
  }, 30_000);
});
