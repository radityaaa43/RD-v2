// S3 (spec §11.2): a Coupon Event run end to end on the devnet with no human step (#99, #100, spec §5.9, T18-A, T18-B and
// T19 S3 paths, AC-10.1, AC-10.2, AC-10.4). BI's, Bank BRI's and Bank Mandiri's backends talk to their own real Paladin
// nodes and to each other over mTLS; BI reaches a real Mock RTGS service. Bank BCA is no party. An RD Asset Instance and
// an SBN Series whose Product has a Record Date freeze window are deployed through BI's sagas; bi.dfabi.minter mints to
// bi.custodian, which moves DFABI to Bank BRI and Bank Mandiri by FoP, and Bank BRI locks part of its holding on its own
// node for a trade still unsettled at the Checkpoint. After the Checkpoint Bank Mandiri sells its holding to Bank BRI.
//
// BI's scheduler then takes the snapshot (a replay of canonical Noto history on BI's notary node, reconciled with the hook
// mirror), registers the EntitlementBatch commitment in the real Fixed Coupon Module as bi.coupon.servicer, funds the
// event from the Government account, registers the Payment Authorizations in the real RD hook and pays each bank's RD
// Settlement Wallet on its own node.
//
// The devnet's Besu clock is today's and the Series' first coupon is weeks away. The test injects a clock: every backend's
// business clock (AppOptions.now) and the timestamps BI's backend reads from its own Besu node are moved by the same
// amount, so 00:00 WIB after the Record Date falls between the trades and the payment date has come. Everything else,
// the Checkpoint rule included, is the production path.
import type { AddressInfo } from 'node:net';
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { ZeroHash, id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter, type BesuAdapter } from '../src/besu.ts';
import { couponPaymentKey } from '../src/commitments.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter, type HookGroup } from '../src/paladin.ts';
import { recordSnapshot } from '../src/record-snapshot.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployAssetRegistry, deployLeaseGuard, fixture, leaseForTheRun, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';

const minutes = (n: number) => n * 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
// The first coupon, Friday 15 January 2027; its Record Date two business days before: Wednesday 13 January, so its
// Checkpoint is 00:00 WIB on 14 January.
const sbnTerms = { name: `SBN coupon ${run}`, tokenSymbol: 'SBNCP3', issueDate: '2026-07-15', maturityDate: '2028-07-15', couponRate: '6.5', firstCouponDate: '2027-01-15' };
const checkpointInstant = Date.parse('2027-01-13T17:00:00Z') / 1000;
const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
/** Rupiah as raw ledger units (ADR-0003). */
const raw = (rupiah: number) => String(BigInt(rupiah) * 10_000n);
/** BI's view of its Besu node's clock: the node's block timestamps, moved by `shift` seconds. */
const ledgerClock = { shift: 0 };
const shifted = (besu: BesuAdapter): BesuAdapter => ({ ...besu, block: async (at) => ({ ...(await besu.block(at)), timestamp: (await besu.block(at)).timestamp + ledgerClock.shift }) });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

interface CouponEvent {
  id: string;
  eventId: string;
  status: string;
  paymentStatus: string | null;
  paymentFailure: string | null;
  makerId: string | null;
  checkerId: string | null;
  checkpoint: { blockNumber: number; timestamp: number } | null;
  commitment: string | null;
  total: string | null;
  calculation: { couponRate: string; periodStart: string; periodEnd: string } | null;
  registration: { transactionHash: string } | null;
  funding: { conversionReference: string; mint: { transactionHash: string } | null } | null;
  authorization: { transactionHash: string; commitment: string } | null;
  entitlements: { entitlementId: string; organizationId: string; nominal: string; amount: string; status: string; failure?: string | null; payment?: { transactionHash: string } | null }[];
}

describe('a Coupon Event of an SBN Series held by two banks, run from its approved terms on the devnet', () => {
  const [bi, bri, mandiri, bca] = ['bi', 'bri', 'mandiri', 'bca'].map(nodeOf) as [ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>];
  const creds = { bi: credentials('bi'), bri: credentials('bri'), mandiri: credentials('mandiri') };
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const briPaladin = paladinAdapter(bri.paladinUrl);
  const mandiriPaladin = paladinAdapter(mandiri.paladinUrl);
  const bcaPaladin = paladinAdapter(bca.paladinUrl);
  const biBesu = besuAdapter(bi.besuUrl);
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let mandiriStack: Awaited<ReturnType<typeof startPeerStack>>;
  let operator: Session;
  let approver: Session;
  let registry: string;
  let series: { id: string; instanceId: string; noto: string; hook: string; module: string; group: HookGroup };
  let rd: { noto: string; hook: string; group: HookGroup };
  /** The Besu instant between the trades that the moved clock makes the Checkpoint. */
  let checkpointAt = 0;
  let afterCheckpoint: { mandiri: string };
  const evidence: Record<string, unknown> = { tickets: [99, 100], runId: run };

  const post = (url: string, session: Session, payload?: object) => biStack.stack.app.inject({ method: 'POST', url, ...session, payload });
  const biGet = async (url: string) => (await biStack.stack.app.inject({ method: 'GET', url, cookies: operator.cookies })).json();
  const biEvent = async () => ((await biGet('/v1/coupon-events')) as CouponEvent[]).find((e) => e.status !== 'SNAPSHOT_FAILED');
  const bankEvents = async (stack: typeof briStack) => {
    const viewer = await stack.stack.signIn('bank.viewer');
    return (await stack.stack.app.inject({ method: 'GET', url: '/v1/coupon-events', cookies: viewer.cookies })).json() as CouponEvent[];
  };
  const exchange = async () => {
    await Promise.all([biStack, briStack, mandiriStack].map((s) => s.deliver()));
    await Promise.all([biStack, briStack, mandiriStack].map((s) => s.process()));
  };
  /** Waits until BI's node has indexed a block after `instant` and the latest receipts. */
  const pastInstant = async (instant: number) => {
    const head = await until(() => biBesu.block('latest'), (b) => b.timestamp >= instant, minutes(2));
    await until(() => biPaladin.health(), (h) => h.ok && h.blockHeight >= head.number, minutes(2));
  };
  const groupOf = (instance: { group: string; steps: { step: string; verification: { groupId?: string } }[] }) => ({
    id: instance.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId!,
    address: instance.group,
  });
  /** Proposes, submits and approves an Asset Instance, and waits until BI's saga has made it ACTIVE. */
  const deploy = async (payload: object) => {
    const { id } = (await post('/v1/asset-instances', operator, payload)).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    await post(`/v1/asset-instances/${id}/approve`, approver);
    const active = await until(() => biGet(`/v1/asset-instances/${id}`), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(15));
    expect(active).toMatchObject({ status: 'ACTIVE', failure: null });
    return active;
  };

  beforeAll(async () => {
    registry = await deployAssetRegistry('bi', `${run}/coupon/asset-registry`, rdSigningIdentities.registrar);
    const { abi, bytecode } = fixture('SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard');
    const client = paladinOf('bi');
    const guardTx = await client.ptx.sendTransaction({ type: TransactionType.PUBLIC, abi, bytecode, function: '', from: `${run}.guard-deployer`, data: { registry_: registry } } as never);
    const guard = ((await client.pollForReceipt(guardTx, minutes(2))) as { contractAddress: string }).contractAddress;
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    const mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    const polling = { assetRegistryAddress: registry, settlementGuardAddress: guard, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack, mandiriStack] = await Promise.all([
      startPeerStack(
        'bi',
        creds.bi,
        { paladin: biPaladin, besu: shifted(biBesu), ipfs: ipfsAdapter(bi.ipfsUrl), mockRtgs },
        { ...polling, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/coupon/lease-guard`, leaseForTheRun), reconciliationIntervalMs: 5000 },
      ),
      startPeerStack('bank', creds.bri, { paladin: briPaladin }, polling),
      startPeerStack('bank', creds.mandiri, { paladin: mandiriPaladin }, {
        ...polling,
        organization: {
          id: 'mandiri',
          name: 'Bank Mandiri',
          role: 'bank',
          wallets: [
            { id: 'mandiri.rd.settlement', function: 'rd.settlement', signingIdentity: 'mandiri.rd.settlement' },
            { id: 'mandiri.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'mandiri.dfabi.holding' },
          ],
        },
      }),
    ]);
    // BI's peer directory holds Bank BCA too: it is a bank of the configuration, only no holder.
    await biStack.reloadPeers([peerEntry(creds.bri, briStack.url), peerEntry(creds.mandiri, mandiriStack.url), peerEntry(credentials('bca'), 'https://127.0.0.1:1')]);
    await Promise.all([briStack, mandiriStack].map((s) => s.reloadPeers([peerEntry(creds.bi, biStack.url)])));
    await biStack.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    [operator, approver] = await Promise.all([biStack.stack.signIn('bi.operator'), biStack.stack.signIn('bi.approver')]);
    const [issuer, policyAdmin] = await Promise.all([biStack.stack.signIn('bi.issuer-rep'), biStack.stack.signIn('bi.policy-admin')]);

    // RD, through its saga; the Treasury Wallet and both banks' RD Settlement Wallets are eligible, Bank BCA's is not.
    const rdInstance = await deploy({ terms: rdTerms });
    rd = { noto: rdInstance.noto, hook: rdInstance.hook, group: groupOf(rdInstance) };
    for (const [organizationId, wallet] of [['bi', 'bi.rd.treasury'], ['bri', 'bri.rd.settlement'], ['mandiri', 'mandiri.rd.settlement']]) {
      expect(await approvedRdPolicyChange(biStack.stack.app, policyAdmin, approver, { change: 'eligibility', organizationId, wallet, eligible: true }, minutes(2))).not.toBeNull();
    }

    // The SBN Series through its saga, from a Product with a Record Date freeze window, and its Tranche of Rp50m.
    const { id: productId } = (await post('/v1/products', operator, { name: `SBN coupon ${run}`, preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0', recordDateFreezeWindow: true })).json();
    const { id: seriesId } = (await post('/v1/series', operator, { productId, terms: sbnTerms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    await post(`/v1/series/${seriesId}/approve`, approver);
    await post(`/v1/series/${seriesId}/issuer-approve`, issuer);
    const active = await deploy({ seriesId });
    series = { id: active.id, instanceId: active.instanceId, noto: active.noto, hook: active.hook, module: active.module, group: groupOf(active) };
    const proposed = (await post(`/v1/series/${seriesId}/tranches`, operator, { cap: '50000000' })).json();
    const tranche = (await post(`/v1/tranches/${proposed.id}/approve`, approver)).json();
    expect(tranche).toMatchObject({ status: 'APPROVED' });

    // Ledger set-up straight through the nodes: mint Rp5m to bi.custodian, open the market, make the Wallets eligible.
    const toHook = (key: string, method: 'authorizeMint' | 'setEligible' | 'setMarketOpen', args: unknown[]) =>
      biPaladin.sendToHook(`${run}/coupon/${key}`, series.group, series.hook, dfabiSigningIdentities.policyAdmin, method, args);
    await toHook('authorize-mint', 'authorizeMint', [keccakText(tranche.trancheReference), raw(5_000_000)]);
    for (const [key, name] of [['custodian', 'bi.custodian'], ['bri', 'bri.dfabi.holding@bri'], ['mandiri', 'mandiri.dfabi.holding@mandiri']]) {
      await toHook(`eligible/${key}`, 'setEligible', [await biPaladin.resolveSigningIdentity(name!), true]);
    }
    await toHook('market-open', 'setMarketOpen', [true]);
    await biPaladin.mintNoto(`${run}/coupon/mint`, series.noto, dfabiSigningIdentities.minter, 'bi.custodian', raw(5_000_000), keccakText(tranche.trancheReference));
    // What this set-up did outside BI's flows, in BI's records: the Tranche minted in full, Rp4m of it settled to the banks.
    // Reconciliation then finds the Series as its records say, so the scheduler may take the snapshot (spec §9.5).
    await biStack.stack.pool.query(`INSERT INTO mint_authorization (tranche_id, amount, status, maker_id, checker_id, minted) VALUES ($1, 5000000, 'APPROVED', $2, $3, '{}')`, [
      tranche.id,
      operator.user.id,
      approver.user.id,
    ]);
    await biStack.stack.pool.query(
      `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference, nominal, price,
                                  settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history)
       SELECT 'AW-' || $1, 'bri', gen_random_uuid(), gen_random_uuid(), series_code, instance_id, $1, $1, 4000000, '100', 40000000000, '2026-07-15', 1, now(), '0x', '0x', 'SETTLED', '[]'
         FROM asset_instance WHERE id = $2`,
      [tranche.trancheReference, series.id],
    );

    // Before the Checkpoint: Rp3m to Bank BRI and Rp1m to Bank Mandiri by FoP; Bank BRI locks Rp1m of its own.
    await biPaladin.transferNoto(`${run}/coupon/to-bri`, series.noto, 'bi.custodian', 'bri.dfabi.holding@bri', raw(3_000_000), ZeroHash);
    await biPaladin.transferNoto(`${run}/coupon/to-mandiri`, series.noto, 'bi.custodian', 'mandiri.dfabi.holding@mandiri', raw(1_000_000), ZeroHash);
    await briPaladin.lockNoto(`${run}/coupon/bri-lock`, series.noto, 'bri.dfabi.holding', raw(1_000_000));
    const at = (await biBesu.block('latest')).timestamp + 1;
    await pastInstant(at);

    // After it: Bank Mandiri sells its Rp1m to Bank BRI, which the snapshot must not see. Only then is the Checkpoint
    // handed to the scheduler, which takes the snapshot by itself.
    await mandiriPaladin.transferNoto(`${run}/coupon/mandiri-to-bri`, series.noto, 'mandiri.dfabi.holding', 'bri.dfabi.holding@bri', raw(1_000_000), ZeroHash);
    const head = await biBesu.block('latest');
    await until(() => biPaladin.health(), (h) => h.ok && h.blockHeight >= head.number, minutes(2));
    afterCheckpoint = { mandiri: await mandiriPaladin.notoBalance(series.noto, 'mandiri.dfabi.holding') };
    checkpointAt = at;
    // The clock moves: BI's ledger clock so the Checkpoint is `at`, every business clock a day further, to the payment date.
    ledgerClock.shift = checkpointInstant - at;
    clock.offsetMs = (ledgerClock.shift + 86_400) * 1000;
  }, minutes(40));

  afterAll(async () => {
    saveEvidence('coupon-event', evidence);
    clock.offsetMs = 0;
    await Promise.all([biStack?.stop(), briStack?.stop(), mandiriStack?.stop()]);
    await rtgs?.stop();
  });

  test('reconstructs ownership at a past block by replaying canonical Noto history, reconciled with the hook mirror (T18-A)', async () => {
    // Now Bank Mandiri holds nothing; at the Checkpoint it held Rp1m.
    expect(afterCheckpoint.mandiri).toBe('0');
    const holders = new Map<string, string | null>([
      [(await biPaladin.resolveSigningIdentity('bi.custodian')).toLowerCase(), null],
      [(await biPaladin.resolveSigningIdentity('bri.dfabi.holding@bri')).toLowerCase(), 'bri'],
      [(await biPaladin.resolveSigningIdentity('mandiri.dfabi.holding@mandiri')).toLowerCase(), 'mandiri'],
    ]);
    const snapshot = await recordSnapshot({ paladin: biPaladin, besu: biBesu }, { noto: series.noto, group: series.group, hook: series.hook, instant: checkpointAt, holders });

    expect(snapshot.checkpoint.timestamp).toBeLessThan(checkpointAt);
    expect(snapshot.holdings.map(({ organizationId, unlocked, locked }) => ({ organizationId, unlocked, locked }))).toEqual([
      { organizationId: 'bri', unlocked: raw(2_000_000), locked: raw(1_000_000) },
      { organizationId: 'mandiri', unlocked: raw(1_000_000), locked: '0' },
    ]);
    evidence.snapshot = snapshot;
  }, minutes(5));

  let event: CouponEvent;
  test("takes the snapshot, calculates the Entitlements and registers the EntitlementBatch commitment as bi.coupon.servicer with no human step; the custodian's unsold Rp1m earns nothing (T18-B S3 path, AC-10.2)", async () => {
    event = (await until(biEvent, (e) => e?.status === 'REGISTERED', minutes(10)))!;

    // Bank BRI: Rp3m (Rp1m of it locked) × 6.5% / 2 = Rp97,500; Bank Mandiri: Rp1m → Rp32,500.
    expect(event).toMatchObject({ status: 'REGISTERED', makerId: null, checkerId: null, total: raw(130_000), registration: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    expect(event.entitlements.map(({ organizationId, nominal, amount }) => ({ organizationId, nominal, amount })).sort((a, b) => a.organizationId.localeCompare(b.organizationId))).toEqual([
      { organizationId: 'bri', nominal: raw(3_000_000), amount: raw(97_500) },
      { organizationId: 'mandiri', nominal: raw(1_000_000), amount: raw(32_500) },
    ]);
    // The real Fixed Coupon Module recomputed the commitment on the private EVM and holds it.
    const { abi } = fixture('FixedCouponModule.sol', 'FixedCouponModule');
    const recorded = Object.values(
      (await paladinOf('bi').pgroup.call({ domain: 'pente', group: series.group.id, from: 'rd-v2.query', to: series.module, function: abi.find((e: { name?: string }) => e.name === 'couponEvent'), input: [event.eventId] } as never)) as Record<string, unknown>,
    )[0] as Record<string, string>;
    expect(recorded).toMatchObject({ batchVersion: '1', commitment: event.commitment });
    evidence.registered = event;
  }, minutes(12));

  test("tells each bank only its own Entitlement's calculation details; Bank BCA sees nothing (AC-10.4 notification part)", async () => {
    const [atBri, atMandiri] = await until(
      async () => {
        await exchange();
        return Promise.all([bankEvents(briStack), bankEvents(mandiriStack)]);
      },
      ([b, m]) => b.length > 0 && m.length > 0,
      minutes(3),
    );
    for (const [received, own, amount] of [
      [atBri, 'bri', raw(97_500)],
      [atMandiri, 'mandiri', raw(32_500)],
    ] as const) {
      expect(received).toMatchObject([{ eventId: event.eventId, checkpoint: event.checkpoint, calculation: { couponRate: '6.5', periodStart: '2026-07-15', periodEnd: '2027-01-15' } }]);
      expect(received[0]!.entitlements).toEqual([expect.objectContaining({ organizationId: own, amount })]);
    }
    evidence.notified = { bri: atBri, mandiri: atMandiri };
  }, minutes(5));

  test('funds the event once from the Government account, authorizes the payments in the real RD hook and pays each bank on its own node, since the payment date has come (AC-10.1)', async () => {
    // A held step stops the wait; a step still waiting on the ledger does not.
    const closed = (await until(biEvent, (e) => e?.paymentStatus === 'CLOSED' || /refused|reverted/.test(e?.paymentFailure ?? '') || !!e?.entitlements.some((n) => n.failure), minutes(15)))!;

    expect(closed).toMatchObject({ paymentStatus: 'CLOSED', paymentFailure: null, authorization: { commitment: event.commitment }, funding: { mint: { transactionHash: expect.any(String) } } });
    expect(closed.entitlements.map((n) => n.status)).toEqual(['PAID', 'PAID']);
    // Each bank's own node holds its Coupon Payment; the Treasury Wallet holds nothing of the event any more.
    expect(await briPaladin.notoBalance(rd.noto, 'bri.rd.settlement')).toBe(raw(97_500));
    expect(await mandiriPaladin.notoBalance(rd.noto, 'mandiri.rd.settlement')).toBe(raw(32_500));
    expect(await biPaladin.notoBalance(rd.noto, 'bi.rd.treasury')).toBe('0');
    // Past the payment date, the freeze window is the next coupon's, Thursday 15 July 2027: from 00:00 WIB after its Record
    // Date, Tuesday 13 July, to 00:00 WIB on the coupon date.
    expect((await biPaladin.registryEntry(registry, series.instanceId)).metadata).toMatchObject({
      freezeWindowStart: Date.parse('2027-07-13T17:00:00Z') / 1000,
      freezeWindowEnd: Date.parse('2027-07-14T17:00:00Z') / 1000,
    });
    evidence.paid = closed;
  }, minutes(16));

  test('confirms each payment only to its own bank, once final and reconciled', async () => {
    const [atBri, atMandiri] = await until(
      async () => {
        await exchange();
        return Promise.all([bankEvents(briStack), bankEvents(mandiriStack)]);
      },
      ([b, m]) => b[0]?.entitlements[0]?.status === 'PAID' && m[0]?.entitlements[0]?.status === 'PAID',
      minutes(5),
    );
    expect(atBri[0]!.entitlements).toEqual([expect.objectContaining({ organizationId: 'bri', status: 'PAID' })]);
    expect(atMandiri[0]!.entitlements).toEqual([expect.objectContaining({ organizationId: 'mandiri', status: 'PAID' })]);
    evidence.confirmed = { bri: atBri, mandiri: atMandiri };
  }, minutes(6));

  test('refuses a second Coupon Payment of a paid Entitlement, its authorization used for another beneficiary and a Treasury payment with none, and gives bi.policy.admin no coupon authority in the real hooks', async () => {
    const { rows } = await biStack.stack.pool.query<{ salt: string }>('SELECT salt FROM coupon_event WHERE id = $1', [event.id]);
    const briEntitlement = event.entitlements.find((n) => n.organizationId === 'bri')!;
    // The Treasury Wallet holds other RD, so only the hook stands between it and a second payment.
    const key = keccakText(`${run}/coupon/other-treasury-funds`);
    await biPaladin.sendToHook(`${run}/coupon/other-reference`, rd.group, rd.hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      key,
      0,
      await biPaladin.resolveSigningIdentity('bi.rd.treasury'),
      raw(200_000),
      keccakText(`${run}/coupon/other-rtgs`),
    ]);
    await biPaladin.mintNoto(`${run}/coupon/other-mint`, rd.noto, rdSigningIdentities.minter, 'bi.rd.treasury', raw(200_000), key);
    const paymentKey = couponPaymentKey(briEntitlement.entitlementId, rows[0]!.salt);
    await expect(biPaladin.transferNoto(`${run}/coupon/pay-again`, rd.noto, 'bi.rd.treasury', 'bri.rd.settlement@bri', briEntitlement.amount, paymentKey)).rejects.toThrow();
    await expect(biPaladin.transferNoto(`${run}/coupon/pay-mandiri`, rd.noto, 'bi.rd.treasury', 'mandiri.rd.settlement@mandiri', briEntitlement.amount, paymentKey)).rejects.toThrow();
    await expect(biPaladin.transferNoto(`${run}/coupon/pay-unauthorized`, rd.noto, 'bi.rd.treasury', 'bri.rd.settlement@bri', raw(1_000), ZeroHash)).rejects.toThrow();
    expect(await biPaladin.notoBalance(rd.noto, 'bi.rd.treasury')).toBe(raw(200_000));
    expect(await mandiriPaladin.notoBalance(rd.noto, 'mandiri.rd.settlement')).toBe(raw(32_500));
    await expect(
      biPaladin.sendToHook(`${run}/coupon/policy-admin-authorizes`, rd.group, rd.hook, rdSigningIdentities.policyAdmin, 'authorizeCouponPayments', [keccakText(`${run}/other`), keccakText(`${run}/salt`), ZeroHash, []]),
    ).rejects.toThrow(/Unauthorized|0x82b42900/);
    await expect(
      biPaladin.sendToHook(`${run}/coupon/policy-admin-records`, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'recordEntitlementPayment', [event.eventId, event.entitlements[1]!.entitlementId]),
    ).rejects.toThrow(/Unauthorized|0x82b42900/);
    expect(await briPaladin.notoBalance(rd.noto, 'bri.rd.settlement')).toBe(raw(97_500));
  }, minutes(6));

  test('Bank BCA, no holder, holds no state of either Asset Instance and receives no message of the event', async () => {
    expect(await bcaPaladin.notoSupply(series.noto)).toEqual({ total: '0', balances: {} });
    expect(await bcaPaladin.notoSupply(rd.noto)).toEqual({ total: '0', balances: {} });
    const { rows } = await biStack.stack.pool.query<{ n: string }>(`SELECT count(*) AS n FROM outbox_message WHERE recipient_organization_id = 'bca' AND correlation_id = $1`, [event.eventId]);
    expect(rows[0]!.n).toBe('0');
  }, minutes(2));
});
