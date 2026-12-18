// S1: a Coupon Event's Record Date snapshot and Entitlements (#99, spec §5.9 steps 1 to 5 and 8). BI's and Bank BRI's
// backends with their peer listeners and scripted Paladin and Besu nodes on one shared ledger. An SBN Series whose Product
// has a Record Date freeze window is deployed; its Noto history and hook mirror are scripted: Bank BRI and Bank Mandiri
// hold it, one through a final DvP, one with part of its holding locked for an unsettled trade.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotoCoinEvent } from '../src/paladin.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';
import type { Session } from './stack.ts';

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
  status: string;
  checkpoint: { blockNumber: number } | null;
  commitment: string | null;
  total: string | null;
  failure: { code: string } | null;
  entitlements: { entitlementId: string; organizationId: string; beneficiary: string; nominal: string; amount: string; status: string }[];
}

let s: Stacks;
let issuer: Session;
let instance: { id: string; instanceId: string; noto: string; hook: string; status: string };
let checkpointBlock: number;

const biPost = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
const events = async (side: 'bi' | 'bri') =>
  (await (side === 'bi' ? s.bi : s.bri).stack.app.inject({ method: 'GET', url: '/v1/coupon-events', cookies: (side === 'bi' ? s.biOperator : s.briOperator).cookies })).json() as CouponEvent[];
const takeSnapshot = () => biPost('/v1/coupon-events', s.biOperator, { assetInstanceId: instance.id, couponDate: '2027-07-15' });

beforeAll(async () => {
  s = await startIssuanceStacks((a) => a, {}, { settlementGuardAddress: '0x00000000000000000000000000000000000000a1' });
  await s.bi.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  issuer = await s.bi.stack.signIn('bi.issuer-rep');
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
  // The hook's callbacks have caught up with all of it.
  s.ledger.hooks.get(instance.hook)!.mirror = new Map([
    [custodian, raw(5_000_000)],
    [bri, raw(2_000_000)],
    [mandiri, raw(3_000_000)],
  ]);
  checkpointBlock = base + 5;
  s.ledger.block = base + 10;
  s.biScript.blockHeight = s.ledger.block;
}, 60_000);

afterAll(() => s.stop());

describe('a Coupon Event of an SBN Series', () => {
  it('gives the first coupon its Record Date freeze window at deployment when the Product has one', async () => {
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: checkpointInstant, freezeWindowEnd: Date.parse('2027-07-14T17:00:00Z') / 1000 });
  });

  it('refuses the snapshot before the Checkpoint is final, and records nothing', async () => {
    s.ledger.timestampOf = () => checkpointInstant - 1;
    const res = await takeSnapshot();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:checkpoint-not-reached' });
    expect(await events('bi')).toEqual([]);
  });

  it('finalizes no Entitlement when the hook mirror disagrees with the replayed ledger (T18-A)', async () => {
    // Block checkpointBlock is the last before 00:00 WIB on the day after the Record Date.
    s.ledger.timestampOf = (n) => checkpointInstant + (n - checkpointBlock - 1);
    const mirror = s.ledger.hooks.get(instance.hook)!.mirror;
    const mandiri = s.ledger.addressOf('mandiri', 'mandiri.dfabi.holding');
    mirror.set(mandiri, raw(2_000_000));

    const res = await takeSnapshot();

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:mirror-mismatch' });
    expect(await events('bi')).toMatchObject([{ status: 'SNAPSHOT_FAILED', failure: { code: 'mirror-mismatch' }, entitlements: [] }]);
    mirror.set(mandiri, raw(3_000_000));
  });

  let event: CouponEvent;
  it('calculates each beneficiary bank its Entitlement from ownership at the Checkpoint', async () => {
    const res = await takeSnapshot();

    expect(res.statusCode).toBe(201);
    event = res.json();
    expect(event).toMatchObject({ status: 'PENDING_APPROVAL', checkpoint: { blockNumber: checkpointBlock }, recordDate: '2027-07-13', total: String(raw(162_500)) });
    // BRI: Rp2m unlocked and Rp1m locked for its unsettled trade → Rp3m × 6.5% / 2 = Rp97,500. Mandiri: Rp2m from its final
    // DvP → Rp65,000. The custodian's unsold Rp5m earns nothing.
    expect(Object.fromEntries(event.entitlements.map((e) => [e.organizationId, [e.nominal, e.amount, e.status]]))).toEqual({
      bri: [String(raw(3_000_000)), String(raw(97_500)), 'CALCULATED'],
      mandiri: [String(raw(2_000_000)), String(raw(65_000)), 'CALCULATED'],
    });
    expect(event.entitlements.find((e) => e.organizationId === 'bri')!.beneficiary).toBe(s.ledger.addressOf('bri', 'bri.rd.settlement'));
  });

  it('keeps one live Coupon Event per coupon', async () => {
    const res = await takeSnapshot();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:coupon-event-exists' });
  });

  it('is approved by a BI Approver, never its maker', async () => {
    const res = await biPost(`/v1/coupon-events/${event.id}/approve`, s.biOperator);
    expect(res.statusCode).toBe(403);
  });

  it('registers the EntitlementBatch commitment in the Fixed Coupon Module on approval and moves the freeze window to the next coupon', async () => {
    const res = await biPost(`/v1/coupon-events/${event.id}/approve`, s.biApprover);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'APPROVED', registration: { transactionHash: expect.any(String) } });
    expect(res.json().entitlements.map((e: { status: string }) => e.status)).toEqual(['APPROVED', 'APPROVED']);
    // The double's module recomputes the commitment from the list, as the Fixed Coupon Module does.
    const module = s.ledger.modules.get(s.ledger.hooks.get(instance.hook)!.module!)!;
    expect(module.couponEvents.get(event.eventId)).toMatchObject({ checkpoint: checkpointBlock, batchVersion: 1, commitment: event.commitment });
    // Next coupon: Saturday 15 January 2028; its Record Date two business days before is Thursday 13 January.
    expect(registryEntry().metadata).toMatchObject({ freezeWindowStart: Date.parse('2028-01-13T17:00:00Z') / 1000, freezeWindowEnd: Date.parse('2028-01-14T17:00:00Z') / 1000 });
  });

  it('tells each bank only its own Entitlements, with the Checkpoint and the commitment', async () => {
    const received = await until(
      async () => {
        for (const p of [s.bi, s.bri]) await p.deliver();
        for (const p of [s.bi, s.bri]) await p.process();
        return events('bri');
      },
      (list) => list.length > 0,
    );
    expect(received).toMatchObject([{ eventId: event.eventId, status: 'APPROVED', checkpoint: { blockNumber: checkpointBlock }, commitment: event.commitment, couponDate: '2027-07-15' }]);
    expect(received[0]!.entitlements).toEqual([
      expect.objectContaining({ organizationId: 'bri', nominal: String(raw(3_000_000)), amount: String(raw(97_500)), status: 'APPROVED' }),
    ]);
  });
});

/** The Series' AssetRegistry entry, as the base ledger holds it. */
const registryEntry = () => s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(instance.instanceId)!;
