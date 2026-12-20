// S1: Maturity and Redemption (#101, spec §5.10, FR-11). BI's and Bank BRI's backends with their peer listeners, the real
// Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD and DFABI core hooks, Noto locks, the
// RestrictedAtom and the settlement guard's Redemption check on a Besu clock the test moves. An SBN and an SRBI Series are
// deployed; their ownership at the trading cutoff is scripted: Bank BRI holds all of both.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NotoCoinEvent } from '../src/paladin.ts';
import { distributed, refuseFirstTries, retriedWrites, startIssuanceStacks, until } from './issuance-stacks.ts';
import { reconciliation } from '../src/reconciliation.ts';
import { clock } from './peer-stack.ts';
import { scriptedPaladin } from './scripted-paladin.ts';
import type { Session } from './stack.ts';
import { setCirculationLimit } from './rd-policy-change.ts';

const minute = 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' };
/** Rupiah as raw ledger units (ADR-0003). */
const raw = (rupiah: number) => BigInt(rupiah) * 10_000n;
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const now = () => Math.floor(Date.now() / 1000);
// The Series' trading cutoff an hour ago, its Maturity an hour from now: BI pays from Maturity, each attempt 30 minutes long.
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
const events = async () => (await biGet('/v1/redemption-events')).json() as RedemptionEvent[];
const redemptionsAt = async (side: 'bi' | 'bri') => ((side === 'bi' ? await biGet('/v1/redemptions') : await briGet('/v1/redemptions')).json() as Redemption[]);
/** A reconciliation run of BI's RD supply and hook mirror now (spec §9.5): the latest run with its findings. */
async function reconciled() {
  const log = { warn: () => {}, info: () => {}, error: () => {} } as never;
  const run = reconciliation({ pool: s.bi.stack.pool, paladin: scriptedPaladin(s.biScript, s.ledger), mockRtgs: s.mockRtgs, organizationId: 'bi', intervalMs: 3_600_000, settlementLimitMs: 900_000, pollMs: 3_600_000, now: clock.now, log });
  await run.reconcile();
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
async function series(preset: 'SBN' | 'SRBI', n: number, held: bigint) {
  const product = (
    await biPost('/v1/products', s.biOperator, { name: `${preset} redemption ${n}`, preset, contractModule: 'cashflow-module/1.0.0' })
  ).json();
  await biPost(`/v1/products/${product.id}/approve`, s.biApprover);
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
  // Noto history: all of it was issued to BRI before the cutoff.
  const bri = s.ledger.addressOf('bri', 'bri.dfabi.holding');
  const base = s.ledger.block;
  const coin = id(n * 1000 + 1);
  s.ledger.coinHistory.set(instance.noto, {
    events: [{ transactionHash: id(0xf000 + n * 16), blockNumber: base + 1, transactionIndex: 0, logIndex: 0, inputs: [], outputs: [coin], lockedOutputs: [] } satisfies NotoCoinEvent],
    states: { [coin]: { owner: bri, amount: String(held) } },
  });
  s.ledger.hooks.get(instance.hook)!.mirror = new Map([[bri, held]]);
  checkpointBlock = base + 3;
  s.ledger.block = base + 6;
  s.biScript.blockHeight = s.ledger.block;
  s.ledger.timestampOf = (b) => cutoff + (b - checkpointBlock - 1);
  // The live ledger: what each Wallet holds now.
  s.ledger.fund(instance.noto, bri, held);
  s.ledger.payable(s.hook, instance.hook, 'bri');
  await distributed(s.bi.stack.pool, instance.id, instance.instanceId, Number(held / 10_000n));
  return instance as { id: string; instanceId: string; noto: string; hook: string; seriesCode: string };
}

beforeAll(async () => {
  const config = { atomDeadlineMs: 30 * minute, recoveryGracePeriodMs: 1000 };
  s = await startIssuanceStacks((a) => a, config, config);
  await refuseFirstTries(s, 'dfabi.redemption-funding/.+');
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  issuer = await s.bi.stack.signIn('bi.issuer-rep');
  s.ledger.now = () => clock.now().getTime();
}, 60_000);

afterAll(async () => {
  const steps = (await retriedWrites(s)).map((w) => w.split('/').at(-1));
  expect(new Set(steps)).toEqual(new Set(['trading-closed', 'registry-trading-closed', 'list', 'register', 'mint', 'authorize', 'matured', 'registry-matured']));
  await s.stop();
});
afterEach(() => {
  clock.offsetMs = 0;
});

describe('the Redemption of an SBN Series at Maturity', () => {
  let instance: Awaited<ReturnType<typeof series>>;
  let event: RedemptionEvent;
  const [held, trade] = [raw(4_000_000_000), raw(1_000_000_000)];
  const holding = () => s.ledger.addressOf('bri', 'bri.dfabi.holding');
  const servicing = () => s.ledger.moduleOf(s.ledger.hooks.get(s.hook)!, 'RdServicing')!;
  const treasury = () => s.ledger.addressOf('bi', 'bi.rd.treasury');
  const settlement = () => s.ledger.addressOf('bri', 'bri.rd.settlement');
  const mints = () => s.biScript.submitted!.filter((m) => m === 'mintNoto').length;
  let mintsBefore: number;

  beforeAll(async () => {
    instance = await series('SBN', 1, held);
  });

  it('finalizes each holder bank its Redemption Entitlement from its holding at the trading cutoff', async () => {
    const res = await biPost('/v1/redemption-events', s.biOperator, { assetInstanceId: instance.id });

    expect(res.statusCode).toBe(201);
    event = res.json();
    // BRI's Rp4 bn is paid at face.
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
    // A trade still open holds Rp1 bn of BRI's holding in a lock.
    const { events, states } = s.ledger.coinHistory.get(instance.noto)!;
    const [coin, free, locked, back] = [events[0]!.outputs[0]!, id(0x7a1), id(0x7a2), id(0x7a3)];
    const trading = { transactionIndex: 0, logIndex: 0, blockNumber: s.biScript.blockHeight };
    Object.assign(states, { [free]: { owner: holding(), amount: String(held - trade) }, [locked]: { owner: holding(), amount: String(trade) }, [back]: { owner: holding(), amount: String(trade) } });
    events.push({ ...trading, transactionHash: id(0x7b1), inputs: [coin], outputs: [free], lockedOutputs: [locked] });
    expect((await biPost(`/v1/redemption-events/${event.id}/issuer-approve`, issuer)).json()).toMatchObject({ status: 'APPROVED' });
    // Trading closes at once; the list waits until no unit is in an open lock.
    await fundingFailure(/still in an open lock/);
    expect(s.ledger.hooks.get(instance.hook)!.status).toBe('TRADING_CLOSED');
    events.push({ ...trading, transactionHash: id(0x7b2), logIndex: 1, inputs: [locked], outputs: [back], lockedOutputs: [], endsLock: id(0x7ade) });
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
    await fundingFailure(/stopped after 5 refusals.*AboveMaximum\(CIRCULATION\)/);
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
    // Its own funding reference, reserved for the event and outside the per-issuance limit (spec §5.10, §5.11).
    expect([...servicing().fundings]).toMatchObject([[event.eventId, { wallet: treasury(), amount: held, reserved: held }]]);
    expect([...servicing().authorizations.values()]).toMatchObject([{ status: 'AUTHORIZED', beneficiary: settlement(), amount: held }]);
    // The same list is in the Series' module, which set the whole holding aside.
    expect(s.ledger.hooks.get(instance.hook)!.setAside.get(holding())).toBe(held);
    // After the trading cutoff only Redemption remains.
    expect(s.ledger.hooks.get(instance.hook)!.status).toBe('TRADING_CLOSED');
    // Mirrored in the registry, and reflected by BRI's backend (#102).
    expect(s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(instance.instanceId)!.status).toBe('TRADING_CLOSED');
    await until(async () => (await briGet('/v1/asset-registry')).json().items, (items: { instanceId: string; status: string }[]) => items.some((i) => i.instanceId === instance.instanceId && i.status === 'TRADING_CLOSED'));
    // T = S + I_p + R_p after funding (AC-03.4).
    expect(await reconciled()).toMatchObject({ t: String(held), s: String(held), iP: '0', rP: '0', findings: [] });
  });

  it('tells BRI only its own Entitlement; before Maturity nothing is locked or burned, and the bank has nothing to do (T23)', async () => {
    const { bi, bri } = await both((_a, b) => b.status === 'OPEN');
    await new Promise((done) => setTimeout(done, 300));
    expect(bri).toMatchObject({ organizationId: 'bri', nominal: String(held), amount: String(held), authorizationStatus: null });
    expect((await redemptionsAt('bi'))[0]).toMatchObject({ status: 'OPEN', attemptNumber: bi.attemptNumber, authorizationStatus: 'AUTHORIZED' });
    expect(s.ledger.balances.get(instance.noto)!.get(holding())).toBe(held);
    expect(s.ledger.atoms.size).toBe(0);
    const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation: 'dfabi.redemption', payload: { entitlementId: bri.entitlementId } } });
    expect(made.statusCode).toBe(400);
  });

  it('a missed D_redemption ends the attempt, not the obligation: the principal returns, the authorization is RELEASED and BI tries again (T22)', async () => {
    s.biScript.queue = 'burnNotoFrom'; // the burn waits in BI's node
    clock.offsetMs = 60.5 * minute;
    const { bi: first } = await both((a) => a.status === 'EXECUTING' && s.ledger.queued.size === 1);
    expect(first).toMatchObject({ attemptNumber: 1, authorizationStatus: 'RESERVED' });
    expect(s.ledger.atomSettlements.get(first.atom!)!.kind).toBe('REDEMPTION');
    // Only the Series' hook group may run the atom, with the burn.
    expect(s.ledger.atoms.get(first.atom!)!.executors).toEqual([s.ledger.hooks.get(instance.hook)!.group.address]);
    expect(s.ledger.balances.get(instance.noto)!.get(holding())).toBe(held);

    s.biScript.queue = 'createTransferLock'; // and holds the next attempt before its lock
    clock.offsetMs = 91.5 * minute;
    await both((a) => a.status === 'RECOVERY_PENDING');
    // The late burn reverts: past the deadline the guard refuses its payment, and nothing burns without it.
    s.ledger.flush();
    expect([...s.ledger.failures.values()]).toContain('reverted: DeadlinePassed');
    const { bi: second } = await both((a) => a.status === 'PREPARING' && a.attemptNumber === 2);

    expect(second.authorizationStatus).toBe('RELEASED');
    expect(second.history.map((h) => h.status)).toEqual(expect.arrayContaining(['RECOVERY_PENDING', 'OPEN']));
    expect(s.ledger.atoms.get(first.atom!)!.status).toBe('CANCELLED');
    expect(s.ledger.balances.get(s.noto)!.get(treasury())).toBe(held);
    expect(s.ledger.balances.get(instance.noto)!.get(holding())).toBe(held);
    // Recovery never re-mints, and the event stays funded.
    s.biScript.queue = undefined;
    s.ledger.flush();
    expect(mints() - mintsBefore).toBe(1);
    expect((await events()).find((e) => e.id === event.id)!.status).toBe('FUNDED');
  });

  it('settles a new attempt in one transaction: the holding burns, BRI is paid, the authorization CONSUMED (T21)', async () => {
    clock.offsetMs = 91.5 * minute;

    const { bi } = await both((a, b) => a.status === 'SETTLED' && b.status === 'SETTLED');

    expect(bi).toMatchObject({ attemptNumber: 2, authorizationStatus: 'CONSUMED' });
    expect(bi.history.map((h) => h.status).slice(-6)).toEqual(['PREPARING', 'PREPARED', 'DELEGATING', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
    expect([...servicing().authorizations.values()][0]!.status).toBe('CONSUMED');
    // The DFABI mirror and supply drop by the burned holding.
    expect(s.ledger.hooks.get(instance.hook)!.mirror.get(holding())).toBe(0n);
    const balances = (await biGet('/v1/dfabi/balances')).json() as { seriesCode: string; circulatingSupply: string }[];
    expect(balances.find((b) => b.seriesCode === instance.seriesCode)).toMatchObject({ circulatingSupply: '0' });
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
    const authorization = servicing().authorizations.get(settled!.entitlementId)!;
    const { rows } = await s.bi.stack.pool.query<{ lock_id: string }>(
      `SELECT l->>'lockId' AS lock_id FROM settlement_attempt, jsonb_array_elements(locks) l WHERE status = 'SETTLED' ORDER BY updated_at DESC LIMIT 1`,
    );
    const lock = s.ledger.locks.get(rows[0]!.lock_id)!;
    authorization.status = 'RESERVED'; // the hook disagrees with BI's settled Redemption
    const { amount } = lock;
    Object.assign(lock, { active: true, amount: 0n }); // a settled attempt whose lock the ledger still holds; no RD in it, so the supply still agrees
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
      Object.assign(lock, { active: false, amount });
    }
    expect((await reconciled()).findings).toEqual([]);
  });
});

describe('the Redemption Event of an SRBI Series', () => {
  it('is funded from BI Monetary Operations once the BI Approver approves; no Issuer approval (AC-11.2)', async () => {
    const before = await rtgs('bi.monetary-operations');
    const instance = await series('SRBI', 2, raw(2_000_000_000));
    const made = (await biPost('/v1/redemption-events', s.biOperator, { assetInstanceId: instance.id })).json() as RedemptionEvent;
    expect(made).toMatchObject({ status: 'PENDING_APPROVAL', issuerAccount: 'bi.monetary-operations', total: String(raw(2_000_000_000)) });
    expect((await biPost(`/v1/redemption-events/${made.id}/approve`, s.biOperator)).statusCode).toBe(403);

    expect((await biPost(`/v1/redemption-events/${made.id}/approve`, s.biApprover)).json()).toMatchObject({ status: 'APPROVED' });

    await until(async () => (await events()).find((e) => e.id === made.id)!, (e) => e.status === 'FUNDED');
    expect(before - (await rtgs('bi.monetary-operations'))).toBe(raw(2_000_000_000));
  });

  it('never reuses the authorization of a final atom whose callback is incomplete (T22)', async () => {
    const { bri: open } = await both((_a, b) => b.status === 'OPEN');
    s.ledger.callbacksFail = true;
    clock.offsetMs = 60.5 * minute;

    const { bi } = await both((a) => a.status === 'LEDGER_SETTLED' && !!a.failure);

    expect(bi.failure).toMatch(/callback is incomplete/);
    expect(bi.authorizationStatus).toBe('RESERVED');
    expect(s.ledger.moduleOf(s.ledger.hooks.get(s.hook)!, 'RdServicing')!.authorizations.get(open.entitlementId)!.status).toBe('RESERVED');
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
