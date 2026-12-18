// S3 (spec §11.2): a Coupon Event's Record Date snapshot and Entitlements on the devnet (#99, spec §5.9, T18-A, T18-B S3
// path, AC-10.2 and AC-10.4 notification part). BI's, Bank BRI's and Bank Mandiri's backends talk to their own real
// Paladin nodes and to each other over mTLS; Bank BCA is no party. An SBN Series whose Product has a Record Date freeze
// window is deployed through BI's saga; bi.dfabi.minter mints to bi.custodian, which moves DFABI to Bank BRI and Bank
// Mandiri by FoP, and Bank BRI locks part of its holding on its own node for a trade still unsettled at the Checkpoint.
// After the Checkpoint Bank Mandiri sells its holding to Bank BRI. The snapshot replays canonical Noto history on BI's
// notary node, reconciles it with the hook mirror in the Series' Pente group, and the approval registers the
// EntitlementBatch commitment in the real Fixed Coupon Module, which recomputes it.
//
// The devnet's Besu clock is today's, so the Checkpoint is moved from 00:00 WIB after the Record Date to an instant
// between the trades (BI's Besu clock shifted); everything else is the production path.
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { ZeroHash, id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter, type HookGroup } from '../src/paladin.ts';
import { checkpointInstant, recordSnapshot } from '../src/record-snapshot.ts';
import { credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployAssetRegistry, deployLeaseGuard, leaseForTheRun, fixture, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const minutes = (n: number) => n * 60_000;
const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] };
// The first coupon, Thursday 15 July 2027, has its Record Date two business days before: Tuesday 13 July.
const sbnTerms = { name: `SBN coupon ${run}`, tokenSymbol: 'SBNCP3', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };
/** Rupiah as raw ledger units (ADR-0003). */
const raw = (rupiah: number) => String(BigInt(rupiah) * 10_000n);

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
  checkpoint: { blockNumber: number; timestamp: number } | null;
  commitment: string | null;
  total: string | null;
  holdings: { organizationId: string; unlocked: string; locked: string }[] | null;
  registration: { transactionHash: string } | null;
  entitlements: { organizationId: string; nominal: string; amount: string; status: string }[];
}

describe('a Coupon Event of an SBN Series held by two banks on the devnet', () => {
  const [bi, bri, mandiri, bca] = ['bi', 'bri', 'mandiri', 'bca'].map(nodeOf) as [ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>, ReturnType<typeof nodeOf>];
  const creds = { bi: credentials('bi'), bri: credentials('bri'), mandiri: credentials('mandiri') };
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const briPaladin = paladinAdapter(bri.paladinUrl);
  const mandiriPaladin = paladinAdapter(mandiri.paladinUrl);
  const biBesu = besuAdapter(bi.besuUrl);
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let mandiriStack: Awaited<ReturnType<typeof startPeerStack>>;
  let operator: Session;
  let approver: Session;
  let registry: string;
  let series: { id: string; instanceId: string; noto: string; hook: string; group: HookGroup };
  /** The Checkpoint instant the backend uses, Besu seconds; set between the trades. */
  let checkpointAt = 0;
  /** Seconds added to Besu time as BI's backend reads it: the coupon of 2027-07-15 has its Record Date on 2027-07-13. */
  let besuShift = 0;
  let afterCheckpoint: { mandiri: string };
  const evidence: Record<string, unknown> = {};

  const post = (url: string, session: Session, payload?: object) => biStack.stack.app.inject({ method: 'POST', url, ...session, payload });
  const biGet = async (url: string) => (await biStack.stack.app.inject({ method: 'GET', url, cookies: operator.cookies })).json();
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

  beforeAll(async () => {
    registry = await deployAssetRegistry('bi', `${run}/coupon/asset-registry`, rdSigningIdentities.registrar);
    const { abi, bytecode } = fixture('SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard');
    const client = paladinOf('bi');
    const guardTx = await client.ptx.sendTransaction({ type: TransactionType.PUBLIC, abi, bytecode, function: '', from: `${run}.guard-deployer`, data: { registry_: registry } } as never);
    const guard = ((await client.pollForReceipt(guardTx, minutes(2))) as { contractAddress: string }).contractAddress;
    const polling = { assetRegistryAddress: registry, settlementGuardAddress: guard, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack, mandiriStack] = await Promise.all([
      startPeerStack(
        'bi',
        creds.bi,
        // BI's backend reads Besu time shifted so that the Record Date's real Checkpoint falls between the trades.
        { paladin: biPaladin, besu: { ...biBesu, block: async (n) => { const b = await biBesu.block(n); return { ...b, timestamp: b.timestamp + besuShift }; } }, ipfs: ipfsAdapter(bi.ipfsUrl) },
        { ...polling, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/coupon/lease-guard`, leaseForTheRun) },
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
    const issuer = await biStack.stack.signIn('bi.issuer-rep');

    // The SBN Series through its saga, from a Product with a Record Date freeze window, and its Tranche of Rp50m.
    const { id: productId } = (await post('/v1/products', operator, { name: `SBN coupon ${run}`, preset: 'SBN', contractModule: 'fixed-coupon-module/1.0.0', recordDateFreezeWindow: true })).json();
    const { id: seriesId } = (await post('/v1/series', operator, { productId, terms: sbnTerms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    await post(`/v1/series/${seriesId}/approve`, approver);
    await post(`/v1/series/${seriesId}/issuer-approve`, issuer);
    const { id } = (await post('/v1/asset-instances', operator, { seriesId })).json();
    await post(`/v1/asset-instances/${id}/submit`, operator);
    await post(`/v1/asset-instances/${id}/approve`, approver);
    const active = await until(() => biGet(`/v1/asset-instances/${id}`), (i) => i.status === 'ACTIVE' || i.failure !== null, minutes(15));
    expect(active).toMatchObject({ status: 'ACTIVE', failure: null });
    const groupId = active.steps.find((s: { step: string }) => s.step === 'create-hook-group').verification.groupId as string;
    series = { id, instanceId: active.instanceId, noto: active.noto, hook: active.hook, group: { id: groupId, address: active.group } };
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

    // Before the Checkpoint: Rp3m to Bank BRI and Rp1m to Bank Mandiri by FoP; Bank BRI locks Rp1m of its own.
    await biPaladin.transferNoto(`${run}/coupon/to-bri`, series.noto, 'bi.custodian', 'bri.dfabi.holding@bri', raw(3_000_000), ZeroHash);
    await biPaladin.transferNoto(`${run}/coupon/to-mandiri`, series.noto, 'bi.custodian', 'mandiri.dfabi.holding@mandiri', raw(1_000_000), ZeroHash);
    await briPaladin.lockNoto(`${run}/coupon/bri-lock`, series.noto, 'bri.dfabi.holding', raw(1_000_000));
    checkpointAt = (await biBesu.block('latest')).timestamp + 1;
    besuShift = checkpointInstant('2027-07-13') - checkpointAt;
    await pastInstant(checkpointAt);

    // After it: Bank Mandiri sells its Rp1m to Bank BRI, which the snapshot must not see.
    await mandiriPaladin.transferNoto(`${run}/coupon/mandiri-to-bri`, series.noto, 'mandiri.dfabi.holding', 'bri.dfabi.holding@bri', raw(1_000_000), ZeroHash);
    const head = await biBesu.block('latest');
    await until(() => biPaladin.health(), (h) => h.ok && h.blockHeight >= head.number, minutes(2));
    afterCheckpoint = { mandiri: await mandiriPaladin.notoBalance(series.noto, 'mandiri.dfabi.holding') };
  }, minutes(30));

  afterAll(async () => {
    saveEvidence('coupon-event', evidence);
    await Promise.all([biStack?.stop(), briStack?.stop(), mandiriStack?.stop()]);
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
  test('calculates the Entitlements from the Checkpoint through BI\'s backend; the custodian\'s unsold Rp1m earns nothing (T18-B S3 path, AC-10.2)', async () => {
    const res = await post('/v1/coupon-events', operator, { assetInstanceId: series.id, couponDate: '2027-07-15' });

    expect(res.statusCode).toBe(201);
    event = res.json();
    // Bank BRI: Rp3m (Rp1m of it locked) × 6.5% / 2 = Rp97,500; Bank Mandiri: Rp1m → Rp32,500.
    expect(event).toMatchObject({ status: 'PENDING_APPROVAL', total: raw(130_000) });
    expect(event.entitlements.map(({ organizationId, nominal, amount }) => ({ organizationId, nominal, amount })).sort((a, b) => a.organizationId.localeCompare(b.organizationId))).toEqual([
      { organizationId: 'bri', nominal: raw(3_000_000), amount: raw(97_500) },
      { organizationId: 'mandiri', nominal: raw(1_000_000), amount: raw(32_500) },
    ]);
    evidence.calculated = event;
  }, minutes(5));

  test('registers the EntitlementBatch commitment in the Fixed Coupon Module, which recomputes it on the private EVM, and moves the freeze window', async () => {
    const res = await post(`/v1/coupon-events/${event.id}/approve`, approver);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'APPROVED', registration: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    // Next coupon: Saturday 15 January 2028; its Record Date two business days before is Thursday 13 January.
    expect((await biPaladin.registryEntry(registry, series.instanceId)).metadata).toMatchObject({
      freezeWindowStart: Date.parse('2028-01-13T17:00:00Z') / 1000,
      freezeWindowEnd: Date.parse('2028-01-14T17:00:00Z') / 1000,
    });
    evidence.approved = res.json();
  }, minutes(5));

  test('tells each bank only its own Entitlements with the Checkpoint and the commitment; Bank BCA sees nothing (AC-10.4 notification part)', async () => {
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
      expect(received).toMatchObject([{ eventId: event.eventId, status: 'APPROVED', commitment: event.commitment, checkpoint: event.checkpoint }]);
      expect(received[0]!.entitlements).toEqual([expect.objectContaining({ organizationId: own, amount, status: 'APPROVED' })]);
    }
    // Bank BCA is no holder: its node holds no state of the Series.
    expect(await paladinAdapter(bca.paladinUrl).notoSupply(series.noto)).toEqual({ total: '0', balances: {} });
    evidence.notified = { bri: atBri, mandiri: atMandiri };
  }, minutes(5));
});
