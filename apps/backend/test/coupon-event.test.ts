// S1: a Coupon Event's Record Date snapshot and Entitlements (#99, spec §5.9 steps 1 to 5 and 8), then its funding and
// Coupon Payments on the payment date (#100, steps 6, 7 and 9). BI's and Bank BRI's
// backends with their peer listeners and scripted Paladin and Besu nodes on one shared ledger. An SBN Series whose Product
// has a Record Date freeze window is deployed; its Noto history and hook mirror are scripted: Bank BRI and Bank Mandiri
// hold it, one through a final DvP, one with part of its holding locked for an unsettled trade.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { couponPaymentKey } from '../src/commitments.ts';
import { MockRtgsRefusal, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import type { NotoCoinEvent } from '../src/paladin.ts';
import { refuseFirstTries, retriedWrites, startIssuanceStacks, until } from './issuance-stacks.ts';
import { call, clock, signed } from './peer-stack.ts';
import { scriptedPaladin } from './scripted-paladin.ts';
import type { Session } from './stack.ts';
import { approvedRdPolicyChange, setCirculationLimit } from './rd-policy-change.ts';

const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
// The first coupon, Thursday 15 July 2027, has its Record Date two business days before: Tuesday 13 July.
const sbnTerms = { name: 'SBN coupon 1', tokenSymbol: 'SBNCPN1', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };
const checkpointInstant = Date.parse('2027-07-13T17:00:00Z') / 1000; // 00:00 WIB on 14 July
/** Rupiah as raw ledger units (ADR-0003). */
const raw = (rupiah: number) => BigInt(rupiah) * 10_000n;
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

type Stacks = Awaited<ReturnType<typeof startIssuanceStacks>>;
interface CouponEvent {
  id: string;
  eventId: string;
  instanceId: string;
  couponDate: string;
  status: string;
  makerId: string | null;
  checkpoint: { blockNumber: number } | null;
  commitment: string | null;
  total: string | null;
  failure: { code: string } | null;
  /** Whether a coupon-event.retry override would release something. */
  held: boolean;
  entitlements: { entitlementId: string; organizationId: string; beneficiary: string; nominal: string; amount: string; status: string }[];
}

/** Mock RTGS as BI's backend reaches it: a test makes it refuse the Government account's debit, or answer no balances. */
const rtgsFault = { refuseDebit: false, accountsDown: false };
const faultyRtgs = (a: MockRtgsAdapter): MockRtgsAdapter => ({
  ...a,
  move: (r) => (rtgsFault.refuseDebit && r.account === 'government.rkun' ? Promise.reject(new MockRtgsRefusal('Insufficient funds (scripted)', 'urn:rd-v2:problem:insufficient-funds')) : a.move(r)),
  accounts: () => (rtgsFault.accountsDown ? Promise.reject(new Error('Mock RTGS unreachable (scripted)')) : a.accounts()),
});

let s: Stacks;
let issuer: Session;
let instance: { id: string; instanceId: string; noto: string; hook: string; status: string };
let checkpointBlock: number;

const biPost = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
const events = async (side: 'bi' | 'bri') =>
  (await (side === 'bi' ? s.bi : s.bri).stack.app.inject({ method: 'GET', url: '/v1/coupon-events', cookies: (side === 'bi' ? s.biOperator : s.briOperator).cookies })).json() as CouponEvent[];

beforeAll(async () => {
  s = await startIssuanceStacks(faultyRtgs, {}, { settlementGuardAddress: '0x00000000000000000000000000000000000000a1', reconciliationIntervalMs: 50 });
  await refuseFirstTries(s, 'coupon-event/.+/register|freeze-window/.+');
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  issuer = await s.bi.stack.signIn('bi.issuer-rep');
  // No RD may circulate until the funding tests say so.
  await setCirculationLimit(s.bi.stack.app, await s.bi.stack.signIn('bi.policy-admin'), s.biApprover, '100');
  const product = (await biPost('/v1/products', s.biOperator, { name: 'SBN freeze', preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0', recordDateFreezeWindow: true })).json();
  const series = (await biPost('/v1/series', s.biOperator, { productId: product.id, terms: sbnTerms })).json();
  await biPost(`/v1/series/${series.id}/submit`, s.biOperator);
  await biPost(`/v1/series/${series.id}/approve`, s.biApprover);
  await biPost(`/v1/series/${series.id}/issuer-approve`, issuer);
  const created = (await biPost('/v1/asset-instances', s.biOperator, { seriesId: series.id })).json();
  await biPost(`/v1/asset-instances/${created.id}/submit`, s.biOperator);
  await biPost(`/v1/asset-instances/${created.id}/approve`, s.biApprover);
  instance = await until(async () => (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${created.id}`, cookies: s.biOperator.cookies })).json(), (i) => i.status === 'ACTIVE');

  // The Series' history: the custodian mints Rp10m; sells Rp3m to BRI; sells Rp2m to Mandiri by DvP (locked, then spent:
  // final before the Checkpoint); BRI locks Rp1m of its holding for a trade still unsettled at the Checkpoint, spent to
  // Mandiri only after it.
  const [custodian, bri, mandiri] = [s.ledger.addressOf('bi', 'bi.custodian'), s.ledger.addressOf('bri', 'bri.dfabi.holding'), s.ledger.addressOf('mandiri', 'mandiri.dfabi.holding')];
  const base = s.ledger.block;
  const at = (offset: number, e: Partial<NotoCoinEvent>): NotoCoinEvent => ({ transactionHash: id(0xe000 + offset), blockNumber: base + offset, transactionIndex: 0, logIndex: 0, inputs: [], outputs: [], lockedOutputs: [], ...e });
  s.ledger.coinHistory.set(instance.noto, {
    events: [
      at(1, { outputs: [id(1)] }),
      at(2, { inputs: [id(1)], outputs: [id(2), id(3)] }),
      at(3, { inputs: [id(3)], outputs: [id(5)], lockedOutputs: [id(4)] }),
      at(4, { inputs: [id(4)], outputs: [id(6)], endsLock: id(0x41) }),
      at(5, { inputs: [id(2)], outputs: [id(8)], lockedOutputs: [id(7)] }),
      at(7, { inputs: [id(7)], outputs: [id(9)], endsLock: id(0x42) }),
    ],
    states: {
      [id(1)]: { owner: custodian, amount: String(raw(10_000_000)) },
      [id(2)]: { owner: bri, amount: String(raw(3_000_000)) },
      [id(3)]: { owner: custodian, amount: String(raw(7_000_000)) },
      [id(4)]: { owner: custodian, amount: String(raw(2_000_000)) },
      [id(5)]: { owner: custodian, amount: String(raw(5_000_000)) },
      [id(6)]: { owner: mandiri, amount: String(raw(2_000_000)) },
      [id(7)]: { owner: bri, amount: String(raw(1_000_000)) },
      [id(8)]: { owner: bri, amount: String(raw(2_000_000)) },
      [id(9)]: { owner: mandiri, amount: String(raw(1_000_000)) },
    },
  });
  // The hook's callbacks have caught up with all of it, and canonical Noto at the head agrees: reconciliation is clean.
  const head = () =>
    new Map([
      [custodian, raw(5_000_000)],
      [bri, raw(2_000_000)],
      [mandiri, raw(3_000_000)],
    ]);
  s.ledger.hooks.get(instance.hook)!.mirror = head();
  s.ledger.balances.set(instance.noto, head());
  await distributed(created.id, instance.instanceId, 10_000_000, 5_000_000);
  checkpointBlock = base + 5;
  s.ledger.block = base + 10;
  // BI's node reports the ledger's head as it grows: reconciliation runs past each Coupon Payment's block.
  Object.defineProperty(s.biScript, 'blockHeight', { get: () => s.ledger.block });
}, 60_000);

/**
 * A Series' distribution records, as its Tranche mint and Primary Awards leave them: `minted` rupiah to bi.custodian, of
 * which `settled` went to the banks. Reconciliation finds in them what the scripted Noto holds.
 */
async function distributed(assetInstanceId: string, instanceId: string, minted: number, settled: number) {
  const reference = `T-${instanceId.slice(2, 10)}`;
  await s.bi.stack.pool.query(
    `WITH u AS (SELECT array_agg(id ORDER BY id) AS ids FROM app_user),
          t AS (INSERT INTO tranche (asset_instance_id, tranche_reference, cap, status, maker_id, checker_id) SELECT $1, $2, $3, 'APPROVED', ids[1], ids[2] FROM u RETURNING id)
     INSERT INTO mint_authorization (tranche_id, amount, status, maker_id, checker_id, minted) SELECT t.id, $3, 'APPROVED', ids[1], ids[2], '{}' FROM t, u`,
    [assetInstanceId, reference, minted],
  );
  if (!settled) return;
  await s.bi.stack.pool.query(
    `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference, nominal, price,
                                settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history)
     SELECT 'AW-' || $1, 'bri', gen_random_uuid(), gen_random_uuid(), series_code, instance_id, $1, $1, $2, '100', $2::numeric * 10000, '2027-01-15', 1, now(), '0x', '0x', 'SETTLED', '[]'
       FROM asset_instance WHERE id = $3`,
    [reference, settled, assetInstanceId],
  );
}

afterAll(async () => {
  clock.offsetMs = 0;
  expect(await retriedWrites(s)).toEqual(['coupon-event/register', 'freeze-window']);
  await s.stop();
});

/** Lets the scheduler run several times. */
const schedulerRuns = () => new Promise((r) => setTimeout(r, 400));
/** Moves both Organizations' clock to an instant. */
const payAt = (iso: string) => {
  clock.offsetMs = Date.parse(iso) - Date.now();
};
/** Besu block timestamps for a Checkpoint instant: block checkpointBlock is the last before it. */
const checkpointAt = (instant: number) => {
  s.ledger.timestampOf = (n) => instant + (n - checkpointBlock - 1);
};
const override = async (couponEventId: string) => {
  const made = await biPost('/v1/instructions', s.biOperator, { operation: 'coupon-event.retry', payload: { couponEventId } });
  expect(made.statusCode).toBe(201);
  return made.json().id as string;
};
const auditTrail = async (target: string) => {
  const supervisor = await s.bi.stack.signIn('bi.supervisor');
  const all: { action: string; target: string; actorId: string | null; outcome: string }[] = [];
  for (let cursor = ''; ; ) {
    const page = (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/audit-events?limit=100${cursor}`, cookies: supervisor.cookies })).json();
    all.push(...page.items);
    if (!page.nextCursor) break;
    cursor = `&cursor=${encodeURIComponent(page.nextCursor)}`;
  }
  return all.filter((a) => a.target === target).map((a) => [a.action, a.outcome, a.actorId]);
};

describe('a Coupon Event of an SBN Series, run from its approved terms with no human step', () => {
  it('gives the first coupon its Record Date freeze window at deployment when the Product has one', async () => {
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: checkpointInstant, freezeWindowEnd: Date.parse('2027-07-14T17:00:00Z') / 1000 });
  });

  it('takes no snapshot before the Checkpoint is final, and records nothing', async () => {
    await schedulerRuns();
    expect(await events('bi')).toEqual([]);
    payAt('2027-07-13T17:01:00Z'); // the Checkpoint instant has passed, but no final block after it yet
    s.ledger.timestampOf = () => checkpointInstant - 1;
    await schedulerRuns();
    expect(await events('bi')).toEqual([]);
  });

  it('holds a snapshot whose hook mirror disagrees with the replayed ledger: SNAPSHOT_FAILED finalizes nothing and is never retaken by itself (T18-A)', async () => {
    // The mirror and the node's balances agree, so reconciliation is clean; the replayed history says otherwise.
    const [mirror, balances] = [s.ledger.hooks.get(instance.hook)!.mirror, s.ledger.balances.get(instance.noto)!];
    const [bri, mandiri] = [s.ledger.addressOf('bri', 'bri.dfabi.holding'), s.ledger.addressOf('mandiri', 'mandiri.dfabi.holding')];
    const swap = (briHolds: number, mandiriHolds: number) => {
      for (const m of [mirror, balances]) m.set(bri, raw(briHolds)).set(mandiri, raw(mandiriHolds));
    };
    swap(3_000_000, 2_000_000);
    checkpointAt(checkpointInstant);

    const failed = await until(() => events('bi'), (list) => list.length > 0);

    expect(failed).toMatchObject([{ status: 'SNAPSHOT_FAILED', failure: { code: 'mirror-mismatch' }, entitlements: [], held: true }]);
    // Reconciled before the Checkpoint was read (spec §9.5, AC-14.1).
    const supervisor = await s.bi.stack.signIn('bi.supervisor');
    const runs = (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=100', cookies: supervisor.cookies })).json().items;
    expect(runs.map((r: { trigger: string }) => r.trigger)).toContain('CHECKPOINT');
    swap(2_000_000, 3_000_000);
    await schedulerRuns();
    expect(await events('bi')).toHaveLength(1);
    expect(await auditTrail(`coupon-event ${failed[0]!.id}`)).toContainEqual(['take-record-date-snapshot', 'refused', null]);
  });

  it('releases a hold only by an override a BI Operator makes and a different BI Approver approves', async () => {
    const [failed] = await events('bi');
    const instruction = await override(failed!.id);
    expect((await biPost(`/v1/instructions/${instruction}/approve`, s.biOperator)).statusCode).toBe(403);
    expect((await biPost(`/v1/instructions/${instruction}/approve`, s.biApprover)).statusCode).toBe(200);
    // Once released, there is nothing left to override.
    expect((await events('bi')).find((e) => e.id === failed!.id)!.held).toBe(false);
    const again = await biPost('/v1/instructions', s.biOperator, { operation: 'coupon-event.retry', payload: { couponEventId: failed!.id } });
    expect(again.statusCode).toBe(409);
    // No route takes a snapshot, approves, retries or pays a Coupon Event outside the scheduler and this override.
    for (const path of ['/v1/coupon-events', `/v1/coupon-events/${failed!.id}/approve`, `/v1/coupon-events/${failed!.id}/retry`, `/v1/coupon-events/${failed!.id}/pay`]) {
      expect((await biPost(path, s.biApprover, {})).statusCode).toBe(404);
    }
    // Entitlement corrections and coupon parameter changes are not built: no Instruction makes one (fails closed).
    for (const operation of ['entitlement.correction', 'coupon-parameter.change']) {
      expect((await biPost('/v1/instructions', s.biOperator, { operation, payload: { couponEventId: failed!.id } })).statusCode).toBe(400);
    }
  });

  let event: CouponEvent;
  it("calculates each bank's Entitlement from ownership at the Checkpoint and registers it in the Fixed Coupon Module from bi.coupon.servicer, with no approval", async () => {
    const registered = await until(() => events('bi'), (list) => list.some((e) => e.status === 'REGISTERED'));
    event = registered.find((e) => e.status === 'REGISTERED')!;

    expect(event).toMatchObject({
      status: 'REGISTERED',
      makerId: null,
      checkerId: null,
      checkpoint: { blockNumber: checkpointBlock },
      recordDate: '2027-07-13',
      total: String(raw(162_500)),
      registration: { transactionHash: expect.any(String) },
    });
    // BRI: Rp2m unlocked and Rp1m locked for its unsettled trade → Rp3m × 6.5% / 2 = Rp97,500. Mandiri: Rp2m from its final
    // DvP → Rp65,000. The custodian's unsold Rp5m earns nothing.
    expect(Object.fromEntries(event.entitlements.map((e) => [e.organizationId, [e.nominal, e.amount, e.status]]))).toEqual({
      bri: [String(raw(3_000_000)), String(raw(97_500)), 'APPROVED'],
      mandiri: [String(raw(2_000_000)), String(raw(65_000)), 'APPROVED'],
    });
    expect(event.entitlements.find((e) => e.organizationId === 'bri')!.beneficiary).toBe(s.ledger.addressOf('bri', 'bri.rd.settlement'));
    // The double's module recomputes the commitment from the list, as the Fixed Coupon Module does.
    const module = s.ledger.modules.get(s.ledger.hooks.get(instance.hook)!.module!)!;
    expect(module.couponEvents.get(event.eventId)).toMatchObject({ checkpoint: checkpointBlock, batchVersion: 1, commitment: event.commitment });
    // The window runs from the Record Date checkpoint to the payment date (spec §2.6): it moves only once the payment date has come.
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: checkpointInstant, freezeWindowEnd: Date.parse('2027-07-14T17:00:00Z') / 1000 });
    // Every automatic step is in the audit trail, as the system (no actor).
    expect(await auditTrail(`coupon-event ${event.id}`)).toEqual(
      expect.arrayContaining([
        ['take-record-date-snapshot', 'allowed', null],
        ['register-coupon-event', 'allowed', null],
      ]),
    );
  });

  it("tells each bank only its own Entitlement's calculation: eligible Nominal, rate, period, amount and Checkpoint", async () => {
    const received = await until(
      async () => {
        for (const p of [s.bi, s.bri]) await p.deliver();
        for (const p of [s.bi, s.bri]) await p.process();
        return events('bri');
      },
      (list) => list.length > 0,
    );
    expect(received).toMatchObject([
      {
        eventId: event.eventId,
        status: 'REGISTERED',
        checkpoint: { blockNumber: checkpointBlock },
        couponDate: '2027-07-15',
        calculation: { couponRate: '6.5', periodStart: '2027-01-15', periodEnd: '2027-07-15' },
      },
    ]);
    expect(received[0]!.entitlements).toEqual([
      expect.objectContaining({ organizationId: 'bri', nominal: String(raw(3_000_000)), amount: String(raw(97_500)), status: 'APPROVED' }),
    ]);
  });
});

/** The Series' AssetRegistry entry, as the base ledger holds it. */
const registryEntry = () => s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(instance.instanceId)!;

// #100 (spec §5.9 steps 6, 7 and 9, FR-10): funding once from the Government account, the Payment Authorizations in the RD
// hook and one COUPON transfer per Entitlement, Treasury Wallet → the bank's RD Settlement Wallet.
const government = async () => BigInt((await s.mockRtgs.accounts()).find((a) => a.id === 'government.rkun')!.balance);
const governmentSeed = 100_000_000_000_000_000n;
const rdHook = () => s.ledger.hooks.get(s.hook)!;
const rdMints = () => s.ledger.minters.get(s.hook) ?? [];
const treasuryAddress = () => s.ledger.addressOf('bi', 'bi.rd.treasury');
const rdBalance = (node: string, wallet: string) => s.ledger.balances.get(s.noto)?.get(s.ledger.addressOf(node, wallet)) ?? 0n;

interface Run {
  t: string;
  s: string;
  iP: string;
  rP: string;
}
interface PaidCouponEvent extends CouponEvent {
  paymentStatus: string | null;
  paymentFailure: string | null;
  funding: { conversionReference: string; rtgsConfirmation: { account: string; amount: string } | null; mint: { transactionHash: string } | null } | null;
  authorization: { transactionHash: string; commitment: string } | null;
  entitlements: (CouponEvent['entitlements'][number] & { failure: string | null; payment: { transactionHash: string } | null })[];
}
const paidEvent = async (eventId: string) => (await events('bi')).find((e) => e.eventId === eventId) as PaidCouponEvent;
const untilEvent = (eventId: string, done: (e: PaidCouponEvent) => boolean) => until(() => paidEvent(eventId), (e) => !!e && done(e));
const entitlementOf = (e: PaidCouponEvent, organizationId: string) => e.entitlements.find((n) => n.organizationId === organizationId)!;
const byCouponDate = (couponDate: string) => async () => (await events('bi')).find((e) => e.couponDate === couponDate && e.status === 'REGISTERED') as PaidCouponEvent | undefined;

describe('paying a Coupon Event', () => {
  let event: PaidCouponEvent;
  let policyAdmin: Session;
  const eligible = async (organizationId: string, wallet: string) => {
    expect(await approvedRdPolicyChange(s.bi.stack.app, policyAdmin, s.biApprover, { change: 'eligibility', organizationId, wallet, eligible: true })).not.toBeNull();
  };

  beforeAll(async () => {
    policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
    event = (await events('bi')).find((e) => e.status === 'REGISTERED') as PaidCouponEvent;
  });

  it('debits nothing while the RD hook would refuse the mint, and funds the event by itself once it would not', async () => {
    const held = await untilEvent(event.eventId, (e) => !!e.paymentFailure);
    expect(held).toMatchObject({ paymentStatus: null, paymentFailure: expect.stringMatching(/limit on RD in circulation/) });
    expect(await government()).toBe(governmentSeed);

    await setCirculationLimit(s.bi.stack.app, policyAdmin, s.biApprover);
  });

  it('funds the approved total once from the Government account and mints it to the Treasury Wallet under one funding Conversion Reference (AC-10.1)', async () => {
    const funded = await untilEvent(event.eventId, (e) => e.paymentStatus === 'SCHEDULED');

    expect(funded.funding).toMatchObject({ conversionReference: expect.stringMatching(/^CR-/), rtgsConfirmation: { account: 'government.rkun', amount: String(raw(162_500)) } });
    expect(await s.mockRtgs.find('debit', funded.funding!.conversionReference)).toMatchObject({ account: 'government.rkun', amount: String(raw(162_500)) });
    expect(await government()).toBe(governmentSeed - raw(162_500));
    expect(rdMints()).toEqual([s.ledger.addressOf('bi', 'bi.rd.minter')]);
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(162_500));
    expect(rdHook().couponFundings.get(event.eventId)).toMatchObject({ treasury: treasuryAddress(), amount: raw(162_500), reserved: raw(162_500) });
  });

  it('registers the Payment Authorizations, which produce the EntitlementBatch commitment registered in the Fixed Coupon Module (AC-10.4)', async () => {
    const authorized = await paidEvent(event.eventId);
    expect(authorized.authorization).toMatchObject({ transactionHash: expect.any(String), commitment: event.commitment });
    expect(rdHook().couponFundings.get(event.eventId)!.commitment).toBe(event.commitment);
  });

  it('pays nothing before the payment date: the scheduler fires on the payment date, WIB, on the BI calendar', async () => {
    await new Promise((r) => setTimeout(r, 500)); // several scheduler runs
    const scheduled = await paidEvent(event.eventId);
    expect(scheduled).toMatchObject({ paymentStatus: 'SCHEDULED', held: false });
    expect(scheduled.entitlements.map((n) => n.status)).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(162_500));
    expect(rdBalance('bri', 'bri.rd.settlement')).toBe(0n);
    // 23:59 WIB the day before: still not.
    payAt('2027-07-14T16:59:00Z');
    await new Promise((r) => setTimeout(r, 300));
    expect((await paidEvent(event.eventId)).paymentStatus).toBe('SCHEDULED');
  });

  it('pays each Entitlement by a COUPON transfer to its RD Settlement Wallet; a blocked one stays an obligation with its funds reserved, and the event stays open (AC-10.3)', async () => {
    payAt('2027-07-14T17:00:00Z'); // 00:00 WIB on Thursday 15 July 2027, the payment date
    // Nobody is eligible yet: every Entitlement is held, nothing leaves the Treasury Wallet.
    await untilEvent(event.eventId, (e) => e.entitlements.every((n) => n.status === 'PAYMENT_BLOCKED'));
    await eligible('bi', 'bi.rd.treasury');
    await eligible('bri', 'bri.rd.settlement');

    const paid = await untilEvent(event.eventId, (e) => entitlementOf(e, 'bri').status === 'PAID');

    expect(entitlementOf(paid, 'bri').payment).toMatchObject({ transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(entitlementOf(paid, 'mandiri')).toMatchObject({ status: 'PAYMENT_BLOCKED', failure: expect.stringMatching(/eligible/) });
    expect(paid.paymentStatus).toBe('PAYING');
    expect(rdBalance('bri', 'bri.rd.settlement')).toBe(raw(97_500));
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(65_000));
    expect(rdHook().couponFundings.get(event.eventId)!.reserved).toBe(raw(65_000));
    // BI records the payment in the Series' Fixed Coupon Module, on its word.
    const module = s.ledger.modules.get(s.ledger.hooks.get(instance.hook)!.module!)!;
    expect(module.paid.has(`${event.eventId}/${entitlementOf(paid, 'bri').entitlementId}`)).toBe(true);
    // The window ends on the payment date (spec §2.6): it moves on to the next coupon although Mandiri's is still blocked.
    // Next coupon: Saturday 15 January 2028; its Record Date two business days before is Thursday 13 January.
    await until(async () => registryEntry().metadata, (m) => m.freezeWindowStart === Date.parse('2028-01-13T17:00:00Z') / 1000);
    expect(registryEntry().metadata).toMatchObject({ freezeWindowEnd: Date.parse('2028-01-14T17:00:00Z') / 1000 });
  });

  it("refuses a COUPON transfer to another beneficiary or of another amount than the Entitlement's authorization", async () => {
    const { rows } = await s.bi.stack.pool.query<{ salt: string }>('SELECT salt FROM coupon_event WHERE id = $1', [event.id]);
    const mandiri = entitlementOf(await paidEvent(event.eventId), 'mandiri');
    const key = couponPaymentKey(mandiri.entitlementId, rows[0]!.salt);
    const paladin = scriptedPaladin(s.biScript, s.ledger);
    await expect(paladin.transferNoto('wrong-beneficiary', s.noto, 'bi.rd.treasury', 'bri.rd.settlement@bri', mandiri.amount, key)).rejects.toThrow(/AuthorizationMismatch/);
    // Mandiri's RD Settlement Wallet eligible in the hook only, so the amount is what is refused; BI still holds its payment.
    const mandiriWallet = s.ledger.addressOf('mandiri', 'mandiri.rd.settlement');
    rdHook().eligible.add(mandiriWallet);
    await expect(paladin.transferNoto('wrong-amount', s.noto, 'bi.rd.treasury', 'mandiri.rd.settlement@mandiri', String(raw(65_001)), key)).rejects.toThrow(/AuthorizationMismatch/);
    rdHook().eligible.delete(mandiriWallet);
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(65_000));
    expect(rdHook().authorizations.get(mandiri.entitlementId)).toMatchObject({ status: 'AUTHORIZED' });
  });

  it('tells the paid bank its Entitlement is paid, with the ledger evidence', async () => {
    const received = await until(
      async () => {
        for (const p of [s.bi, s.bri]) await p.deliver();
        for (const p of [s.bi, s.bri]) await p.process();
        return events('bri');
      },
      (list) => list[0]?.entitlements[0]?.status === 'PAID',
    );
    expect((received[0] as PaidCouponEvent).entitlements[0]).toMatchObject({ organizationId: 'bri', status: 'PAID', payment: { transactionHash: expect.any(String) } });
  });

  it('retries a failed payment under a new Settlement Attempt without re-minting; a second payment of the same Entitlement is refused (T19-B S1 part)', async () => {
    rdHook().frozen.add(treasuryAddress()); // the hook refuses the transfer; BI's own policy record does not know why
    await eligible('mandiri', 'mandiri.rd.settlement');
    const failed = await untilEvent(event.eventId, (e) => entitlementOf(e, 'mandiri').status === 'RETRY_PENDING');
    expect(entitlementOf(failed, 'mandiri').failure).toMatch(/WalletFrozen/);
    expect(failed.held).toBe(true);
    expect(rdHook().couponFundings.get(event.eventId)!.reserved).toBe(raw(65_000));
    // An anomaly holds the payment and never pays it by itself.
    await schedulerRuns();
    expect(entitlementOf(await paidEvent(event.eventId), 'mandiri').status).toBe('RETRY_PENDING');
    expect(rdBalance('mandiri', 'mandiri.rd.settlement')).toBe(0n);

    rdHook().frozen.delete(treasuryAddress());
    const instruction = await override(event.id);
    expect((await biPost(`/v1/instructions/${instruction}/approve`, s.biApprover)).statusCode).toBe(200);

    const closed = await untilEvent(event.eventId, (e) => e.paymentStatus === 'CLOSED');
    expect(closed.entitlements.map((n) => n.status)).toEqual(['PAID', 'PAID']);
    expect(rdBalance('mandiri', 'mandiri.rd.settlement')).toBe(raw(65_000));
    expect(rdMints()).toHaveLength(1);
    expect(await government()).toBe(governmentSeed - raw(162_500));
    expect(rdHook().couponFundings.get(event.eventId)!.reserved).toBe(0n);

    const { rows } = await s.bi.stack.pool.query<{ salt: string }>('SELECT salt FROM coupon_event WHERE id = $1', [event.id]);
    const bri = entitlementOf(closed, 'bri');
    await expect(
      scriptedPaladin(s.biScript, s.ledger).transferNoto('second-payment', s.noto, 'bi.rd.treasury', 'bri.rd.settlement@bri', bri.amount, couponPaymentKey(bri.entitlementId, rows[0]!.salt)),
    ).rejects.toThrow(/AuthorizationConsumed/);
  });

  it('keeps the Record Date freeze window on the next coupon once the Coupon Event is paid in full', async () => {
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: Date.parse('2028-01-13T17:00:00Z') / 1000, freezeWindowEnd: Date.parse('2028-01-14T17:00:00Z') / 1000 });
  });

  it('takes no Record Date snapshot while the latest reconciliation run is UNKNOWN, and takes it once a run is clean (spec §9.5)', async () => {
    // Saturday 15 January 2028: Record Date Thursday 13 January. Reconciliation cannot read Mock RTGS: every run is UNKNOWN.
    rtgsFault.accountsDown = true;
    rtgsFault.refuseDebit = true; // for the next test: the Government account cannot fund the event
    checkpointAt(Date.parse('2028-01-13T17:00:00Z') / 1000);
    payAt('2028-01-15T05:00:00Z');
    await schedulerRuns();
    expect((await events('bi')).filter((e) => e.couponDate === '2028-01-15')).toEqual([]);

    rtgsFault.accountsDown = false;
    expect(await until(byCouponDate('2028-01-15'), (e) => !!e)).toMatchObject({ status: 'REGISTERED' });
  });

  it('holds the whole Coupon Event when the Government account cannot fund it, and resumes only through the override, under the same funding Conversion Reference (spec §5.9)', async () => {
    const held = (await until(byCouponDate('2028-01-15'), (e) => /refused/.test(e?.paymentFailure ?? '')))!;
    expect(held).toMatchObject({ paymentStatus: 'FUNDING_PENDING', held: true });
    const before = await government();
    // Funds are there again: still nothing moves by itself.
    rtgsFault.refuseDebit = false;
    await schedulerRuns();
    expect((await paidEvent(held.eventId)).paymentStatus).toBe('FUNDING_PENDING');
    expect(await government()).toBe(before);
    expect(rdMints()).toHaveLength(1);

    const instruction = await override(held.id);
    expect((await biPost(`/v1/instructions/${instruction}/approve`, s.biApprover)).statusCode).toBe(200);
    const scheduled = await untilEvent(held.eventId, (e) => e.paymentStatus === 'SCHEDULED');
    expect(scheduled.funding!.conversionReference).toBe(held.funding!.conversionReference);
    expect(await government()).toBe(before - raw(162_500));
  });

  it('pays a later coupon on its own payment date, rolled to the next business day on the BI calendar', async () => {
    // Paid on Monday 17 January.
    const scheduled = await until(byCouponDate('2028-01-15'), (e) => e?.paymentStatus === 'SCHEDULED');
    await schedulerRuns();
    expect((await paidEvent(scheduled!.eventId)).paymentStatus).toBe('SCHEDULED');
    payAt('2028-01-16T17:00:00Z');
    const closed = await untilEvent(scheduled!.eventId, (e) => e.paymentStatus === 'CLOSED');
    expect(closed.entitlements.map((n) => n.status)).toEqual(['PAID', 'PAID']);
    expect(rdMints()).toHaveLength(2);
  });

  it('holds the whole Coupon Event on a commitment mismatch, or on a read-back of the RD hook that disagrees, even on its payment date, until an override releases it', async () => {
    s.biScript.queue = 'mintNoto';
    checkpointAt(Date.parse('2028-07-13T17:00:00Z') / 1000);
    payAt('2028-07-16T17:00:00Z'); // Monday 17 July, WIB: the payment date
    const funding = await until(byCouponDate('2028-07-15'), (e) => e?.paymentStatus === 'MINT_PENDING' && s.ledger.queued.size === 1);
    const { rows } = await s.bi.stack.pool.query<{ commitment: string }>('SELECT commitment FROM coupon_event WHERE id = $1', [funding!.id]);
    await s.bi.stack.pool.query('UPDATE coupon_event SET commitment = $2 WHERE id = $1', [funding!.id, `0x${'ee'.repeat(32)}`]);
    s.biScript.queue = undefined;
    s.ledger.flush();

    const held = await untilEvent(funding!.eventId, (e) => e.held === true && e.paymentStatus === 'AUTHORIZATION_PENDING' && /InvalidCommitment/.test(e.paymentFailure ?? ''));
    expect(held.entitlements.map((n) => n.status)).toEqual(['APPROVED', 'APPROVED']);
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(162_500));
    // Corrected, it still stays held: nothing resumes without the override.
    await s.bi.stack.pool.query('UPDATE coupon_event SET commitment = $2 WHERE id = $1', [funding!.id, rows[0]!.commitment]);
    await schedulerRuns();
    expect((await paidEvent(funding!.eventId)).paymentStatus).toBe('AUTHORIZATION_PENDING');
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(162_500));

    // Released, the RD hook authorizes the payments, but BI reads back another total than its own: held again, nothing paid.
    await s.bi.stack.pool.query('UPDATE coupon_event SET total = total + 10000 WHERE id = $1', [funding!.id]);
    const instruction = await override(funding!.id);
    expect((await biPost(`/v1/instructions/${instruction}/approve`, s.biApprover)).statusCode).toBe(200);
    const misread = await untilEvent(funding!.eventId, (e) => /another commitment or total/.test(e.paymentFailure ?? ''));
    expect(misread).toMatchObject({ paymentStatus: 'AUTHORIZATION_PENDING', held: true });
    await s.bi.stack.pool.query('UPDATE coupon_event SET total = total - 10000 WHERE id = $1', [funding!.id]);
    await schedulerRuns();
    expect((await paidEvent(funding!.eventId)).paymentStatus).toBe('AUTHORIZATION_PENDING');
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(raw(162_500));

    // A second override reads the hook back again; it authorizes nothing twice.
    const again = await override(funding!.id);
    expect((await biPost(`/v1/instructions/${again}/approve`, s.biApprover)).statusCode).toBe(200);
    const closed = await untilEvent(funding!.eventId, (e) => e.paymentStatus === 'CLOSED');
    expect(closed.entitlements.map((n) => n.status)).toEqual(['PAID', 'PAID']);
    expect(rdMints()).toHaveLength(3);
  });

  it('pays the final coupon as an independent Coupon Event, with no Redemption Event; on the payment date, funding not yet available holds the whole event; the supply invariant holds through its funding (AC-11.2, AC-03.4)', async () => {
    // Its Record Date: Thursday 11 January 2029, two business days before Maturity on Monday 15 January.
    s.biScript.queue = 'mintNoto'; // the funding mint waits in BI's node: debited, not minted
    checkpointAt(Date.parse('2029-01-11T17:00:00Z') / 1000);
    payAt('2029-01-15T01:00:00Z'); // the payment date has come
    const held = await until(byCouponDate('2029-01-15'), (e) => e?.paymentStatus === 'MINT_PENDING' && s.ledger.queued.size === 1);
    await schedulerRuns();
    expect((await paidEvent(held!.eventId)).entitlements.map((n) => n.status)).toEqual(['APPROVED', 'APPROVED']);
    expect(rdBalance('bi', 'bi.rd.treasury')).toBe(0n);

    // T = S + I_p + R_p mid-funding: the Government's debit is in T, its mint not yet in S.
    const run = await until(
      async () => (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=1', cookies: s.biOperator.cookies })).json().items[0],
      (r: Run | undefined) => r?.iP === String(raw(162_500)),
    );
    expect(BigInt(run!.t) - BigInt(run!.s) - BigInt(run!.iP) - BigInt(run!.rP)).toBe(0n);

    s.biScript.queue = undefined;
    s.ledger.flush();
    const closed = await untilEvent(held!.eventId, (e) => e.paymentStatus === 'CLOSED');
    expect(closed.entitlements.map((n) => n.status)).toEqual(['PAID', 'PAID']);
    expect(rdMints()).toHaveLength(4);
    // After the last coupon the freeze window closes.
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: 0, freezeWindowEnd: 0 });
    const after = await until(
      async () => (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=1', cookies: s.biOperator.cookies })).json().items[0],
      (r: Run | undefined) => r?.iP === '0' && r.s === String(raw(650_000)),
    );
    expect(after).toMatchObject({ t: String(raw(650_000)), rP: '0' });
  });

  it('never registers a Coupon Event twice, mints its funding twice or pays an Entitlement twice, whatever is resent', async () => {
    const final = (await byCouponDate('2029-01-15')())!;
    const { rows } = await s.bi.stack.pool.query<{ salt: string; funding: { commitment: string } }>('SELECT salt, funding FROM coupon_event WHERE id = $1', [final.id]);
    const paladin = scriptedPaladin(s.biScript, s.ledger);
    const dfabi = s.ledger.hooks.get(instance.hook)!;
    const registered = s.ledger.modules.get(dfabi.module!)!.couponEvents.get(final.eventId)!;
    const ev = { eventId: final.eventId, checkpoint: registered.checkpoint, termsReference: registered.termsReference, batchVersion: 1, commitment: final.commitment, salt: rows[0]!.salt };

    await expect(paladin.sendToHook('resent-registration', dfabi.group, instance.hook, 'bi.coupon.servicer', 'registerCouponEvent', [ev, registered.entitlements])).rejects.toThrow(
      /InvalidBatchVersion/,
    );
    await expect(paladin.mintNoto('resent-mint', s.noto, 'bi.rd.minter', 'bi.rd.treasury', final.total!, rows[0]!.funding.commitment)).rejects.toThrow(/InvalidReference/);
    for (const n of final.entitlements) {
      await expect(
        paladin.transferNoto(`resent-${n.entitlementId}`, s.noto, 'bi.rd.treasury', `${n.organizationId}.rd.settlement@${n.organizationId}`, n.amount, couponPaymentKey(n.entitlementId, rows[0]!.salt)),
      ).rejects.toThrow(/AuthorizationConsumed/);
    }
    // The scheduler keeps running: nothing more is taken, minted or paid.
    await schedulerRuns();
    expect((await events('bi')).filter((e) => e.couponDate === '2029-01-15')).toHaveLength(1);
    expect(rdMints()).toHaveLength(4);
    expect(rdBalance('bri', 'bri.rd.settlement')).toBe(raw(4 * 97_500));
    expect(rdBalance('mandiri', 'mandiri.rd.settlement')).toBe(raw(4 * 65_000));
  });

  it('gives bi.policy.admin no coupon authority: only bi.coupon.servicer registers, authorizes and records', async () => {
    const paladin = scriptedPaladin(s.biScript, s.ledger);
    const dfabi = s.ledger.hooks.get(instance.hook)!;
    await expect(paladin.sendToHook('policy-admin-record', dfabi.group, instance.hook, 'bi.policy.admin', 'recordEntitlementPayment', [id(1), id(2)])).rejects.toThrow(/Unauthorized/);
    await expect(paladin.sendToHook('policy-admin-authorize', rdHook().group, s.hook, 'bi.policy.admin', 'authorizeCouponPayments', [id(3), id(4), id(5), []])).rejects.toThrow(
      /Unauthorized/,
    );
  });
});

describe('a coupon date with nothing to pay', () => {
  // A second SBN Series of the same Product, all of it unsold custodian inventory: Saturday 15 September 2029, Record Date
  // Thursday 13 September; the next coupon Friday 15 March 2030, Record Date Wednesday 13 March.
  let unsold: { id: string; instanceId: string; noto: string; hook: string; status: string };
  beforeAll(async () => {
    const product = (await biPost('/v1/products', s.biOperator, { name: 'SBN unsold', preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0', recordDateFreezeWindow: true })).json();
    const terms = { name: 'SBN coupon 2', tokenSymbol: 'SBNCPN2', issueDate: '2029-03-15', maturityDate: '2030-03-15', couponRate: '6.5', firstCouponDate: '2029-09-15' };
    const series = (await biPost('/v1/series', s.biOperator, { productId: product.id, terms })).json();
    await biPost(`/v1/series/${series.id}/submit`, s.biOperator);
    await biPost(`/v1/series/${series.id}/approve`, s.biApprover);
    await biPost(`/v1/series/${series.id}/issuer-approve`, issuer);
    const created = (await biPost('/v1/asset-instances', s.biOperator, { seriesId: series.id })).json();
    await biPost(`/v1/asset-instances/${created.id}/submit`, s.biOperator);
    await biPost(`/v1/asset-instances/${created.id}/approve`, s.biApprover);
    unsold = await until(async () => (await s.bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${created.id}`, cookies: s.biOperator.cookies })).json(), (i) => i.status === 'ACTIVE');
    const custodian = s.ledger.addressOf('bi', 'bi.custodian');
    s.ledger.coinHistory.set(unsold.noto, {
      events: [{ transactionHash: id(0xf001), blockNumber: checkpointBlock - 4, transactionIndex: 0, logIndex: 0, inputs: [], outputs: [id(0x101)], lockedOutputs: [] }],
      states: { [id(0x101)]: { owner: custodian, amount: String(raw(1_000_000)) } },
    });
    s.ledger.hooks.get(unsold.hook)!.mirror = new Map([[custodian, raw(1_000_000)]]);
    s.ledger.balances.set(unsold.noto, new Map([[custodian, raw(1_000_000)]]));
    await distributed(created.id, unsold.instanceId, 1_000_000, 0);
  }, 60_000);

  it('closes a Coupon Event no bank is entitled to with nothing to pay: nothing is registered, funded or minted, so Retirement is not blocked (spec §5.11)', async () => {
    const [mints, before] = [rdMints().length, await government()];
    checkpointAt(Date.parse('2029-09-13T17:00:00Z') / 1000);
    payAt('2029-09-13T17:01:00Z');
    const closed = (await until(
      async () => (await events('bi')).find((e) => e.instanceId === unsold.instanceId) as PaidCouponEvent | undefined,
      (e) => !!e,
    ))!;
    expect(closed).toMatchObject({ couponDate: '2029-09-15', total: '0', entitlements: [], paymentStatus: 'CLOSED', registration: null, funding: null, held: false });
    await schedulerRuns();
    expect((await events('bi')).filter((e) => e.instanceId === unsold.instanceId)).toHaveLength(1);
    const module = s.ledger.modules.get(s.ledger.hooks.get(unsold.hook)!.module!)!;
    expect(module.couponEvents.has(closed.eventId)).toBe(false);
    expect(rdMints()).toHaveLength(mints);
    expect(await government()).toBe(before);
  });

  it('moves its freeze window on to the next coupon on the payment date all the same', async () => {
    const entry = () => s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(unsold.instanceId)!;
    expect(entry().metadata).toMatchObject({ freezeWindowStart: Date.parse('2029-09-13T17:00:00Z') / 1000 });
    payAt('2029-09-14T17:00:00Z');
    const moved = await until(async () => entry().metadata, (m) => m.freezeWindowStart === Date.parse('2030-03-13T17:00:00Z') / 1000);
    expect(moved).toMatchObject({ freezeWindowEnd: Date.parse('2030-03-14T17:00:00Z') / 1000 });
  });
});

describe('a bank that cannot match the Business Calendar version of an Entitlement', () => {
  it('records it as BI registered it and raises only a bank-side alert: nothing waits on a bank (D7, spec §5.9)', async () => {
    const eventId = id(0xd7);
    const notification = signed(s.biCreds, 'bri', {
      messageType: 'entitlement.notification',
      correlationId: eventId,
      payload: {
        eventId,
        instanceId: instance.instanceId,
        seriesCode: 'SBN-SIM-001',
        couponDate: '2029-01-15',
        recordDate: '2029-01-11',
        calendarVersion: 2, // Bank BRI holds version 1 only, the one in effect
        checkpoint: { blockNumber: checkpointBlock, blockHash: id(0xb), timestamp: 1 },
        termsReference: id(0xc),
        batchVersion: 1,
        commitment: id(0xd),
        calculation: { couponRate: '6.5', periodStart: '2028-07-15', periodEnd: '2029-01-15' },
        entitlements: [{ entitlementId: id(0xe), beneficiary: s.ledger.addressOf('bri', 'bri.rd.settlement'), nominal: String(raw(1_000_000)), amount: String(raw(32_500)) }],
      },
    });
    expect((await call(s.bri.url, s.biCreds, 'POST', '/v1/messages', notification)).status).toBe(202);
    const received = await until(
      async () => {
        await s.bri.process();
        return (await events('bri')).find((e) => e.eventId === eventId);
      },
      (e) => !!e,
    );
    expect(received!.entitlements).toEqual([expect.objectContaining({ status: 'APPROVED', failure: null })]);
  });
});
