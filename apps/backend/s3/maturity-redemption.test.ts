// S3 (spec §11.2): Maturity and Redemption on the devnet (#101, spec §5.10, §4.6, FR-11, AC-11.1, AC-11.2, T21, T22, T23).
// BI's, Bank BRI's and Bank Mandiri's backends run on their own Paladin nodes and talk over mTLS; BI reaches the real Mock
// RTGS. RD and an SBN Series are deployed through BI's sagas; both banks are issued units by a paid Award before the trading
// cutoff. The Redemption Event is snapshotted at the cutoff, approved by the BI Approver and the Issuer Representative, and
// funded once from the Government's account. From Maturity BI acts alone: it locks each holder's principal in the Treasury
// Wallet under a REDEMPTION Payment Authorization, delegates it to an atom, and burns the holding in the transaction that
// executes the atom. Bank BCA holds nothing: its node sees nothing.
// The registry mirrors the hook's TRADING_CLOSED and MATURED, and each holder bank's backend discovers them on its own node
// (#102, spec §5.11). Once nothing is left, the hook and the registry move to RETIRED: never back, and no business operation.
import type { AddressInfo } from 'node:net';
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import type { OrganizationConfig } from '../src/config.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter, redemptionData } from '../src/paladin.ts';
import { setPayee } from '../src/series-policy.ts';
import { apiToken as rtgsToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, AWARD_CASH, deployContracts, issue, leaseForTheRun, type LedgerInstance, nodeOf, onLedger, runId as run, saveEvidence } from './devnet.ts';
import { calendar, deployInstance, issueOnRecord, rdTerms, requestRd } from './settlement-fixture.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';

const minutes = (n: number) => n * 60_000;
const reverted = (error: string) => new RegExp(`${error}|${keccakText(`${error}()`).slice(2, 10)}`);
const DENOMINATION = 10_000_000_000n; // Rp1,000,000 at ledger scale 4: the SBN preset's Denomination
const [BRI_HELD, MANDIRI_HELD] = [4n * DENOMINATION, 2n * DENOMINATION];
const PROCEEDS = 2n * AWARD_CASH; // what the two Awards paid, in the Treasury Wallet throughout
const bank = (id: string, name: string): OrganizationConfig => ({
  id,
  name,
  role: 'bank',
  wallets: [
    { id: `${id}.rd.settlement`, function: 'rd.settlement', signingIdentity: `${id}.rd.settlement` },
    { id: `${id}.dfabi.holding`, function: 'dfabi.holding', signingIdentity: `${id}.dfabi.holding` },
  ],
});

interface Redemption {
  entitlementId: string;
  organizationId: string;
  reference: string;
  nominal: string;
  status: string;
  authorizationStatus: string | null;
  attemptNumber: number;
  atom: string | null;
  failure: string | null;
  history: { status: string }[];
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('Maturity and Redemption of an SBN Series between BI, Bank BRI and Bank Mandiri on their own devnet nodes', () => {
  const [biCreds, briCreds, mandiriCreds, bcaCreds] = [credentials('bi'), credentials('bri'), credentials('mandiri'), credentials('bca')] as const;
  const biPaladin = paladinAdapter(nodeOf('bi').paladinUrl);
  const briPaladin = paladinAdapter(nodeOf('bri').paladinUrl);
  const mandiriPaladin = paladinAdapter(nodeOf('mandiri').paladinUrl);
  const outsider = paladinAdapter(nodeOf('bca').paladinUrl);
  const besu = besuAdapter(nodeOf('bi').besuUrl);
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let mandiriStack: Awaited<ReturnType<typeof startPeerStack>>;
  let contracts: Awaited<ReturnType<typeof deployContracts>>;
  let nodes: Parameters<typeof issue>[0];
  let operator: Session;
  let approver: Session;
  let issuer: Session;
  let briOperator: Session;
  let mandiriOperator: Session;
  let registry: string;
  let rd: LedgerInstance;
  let sbn: LedgerInstance & { id: string; seriesCode: string };
  /** While set, BI cannot send a redemption's burn: each try fails before it reaches the node. */
  const held = { burn: false };
  let eventId: string;
  const evidence: Record<string, unknown> = {};
  const peers = () => [biStack, briStack, mandiriStack];

  const post = (url: string, session: Session, payload?: object) => biStack.stack.app.inject({ method: 'POST', url, ...session, payload });
  const biGet = async (url: string, session = operator) => (await biStack.stack.app.inject({ method: 'GET', url, cookies: session.cookies })).json();
  async function exchange() {
    for (const p of peers()) await p.deliver();
    for (const p of peers()) await p.process();
  }
  const redemptions = async (stack: typeof biStack, session: Session) =>
    ((await stack.stack.app.inject({ method: 'GET', url: '/v1/redemptions', cookies: session.cookies })).json() as Redemption[]).filter((r) => r.reference.startsWith(`RED-${sbn.instanceId.slice(2, 10)}`));
  const all = async () => ({ bi: await redemptions(biStack, operator), bri: await redemptions(briStack, briOperator), mandiri: await redemptions(mandiriStack, mandiriOperator) });
  const watch = (done: (s: Awaited<ReturnType<typeof all>>) => boolean, timeoutMs = minutes(10)) =>
    until(
      async () => {
        await exchange();
        return all();
      },
      done,
      timeoutMs,
    );
  const of = (rows: Redemption[], org: string) => rows.find((r) => r.organizationId === org);
  /** Bank BRI's and Bank Mandiri's backends show the Series in `status`, as each discovered it from the registry. */
  const reflects = (status: string) =>
    Promise.all(
      ([[briStack, briOperator], [mandiriStack, mandiriOperator]] as const).map(([s, session]) =>
        until(
          async () => (await s.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items as { instanceId: string; status: string }[],
          (items) => items.some((i) => i.instanceId.toLowerCase() === sbn.instanceId && i.status === status),
          minutes(3),
        ),
      ),
    );
  const besuNow = async () => (await besu.block('latest')).timestamp;
  const setMetadata = async (m: { tradingCutoff?: number; maturityDate?: number }) => {
    const { metadata } = await biPaladin.registryEntry(registry, sbn.instanceId);
    await biPaladin.updateRegistryMetadata(`${run}/redemption/metadata/${Date.now()}`, registry, rdSigningIdentities.registrar, sbn.instanceId, { ...metadata, ...m });
  };

  beforeAll(async () => {
    contracts = await deployContracts('maturity-redemption', leaseForTheRun);
    registry = contracts.assetRegistryAddress;
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    const rtgsUrl = `http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`;
    // A short D_redemption, so a missed deadline and its recovery fit the run (T22).
    const config = { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000, atomDeadlineMs: minutes(3), recoveryGracePeriodMs: 10_000 };
    [biStack, briStack, mandiriStack] = await Promise.all([
      startPeerStack(
        'bi',
        biCreds,
        {
          paladin: { ...biPaladin, burnNotoFrom: (...args) => (held.burn ? Promise.reject(new Error('no receipt within 120s (held by the test)')) : biPaladin.burnNotoFrom(...args)) },
          besu,
          ipfs: ipfsAdapter(nodeOf('bi').ipfsUrl),
          mockRtgs: mockRtgsAdapter(rtgsUrl, rtgsToken),
        },
        { ...config, notoBaseline: await approvedNotoBaseline() },
      ),
      // Each bank reads the atom's code on its own Besu node and checks the factory deployed it (spec §5.0).
      startPeerStack('bank', briCreds, { paladin: briPaladin, besu: besuAdapter(nodeOf('bri').besuUrl) }, { ...config }),
      startPeerStack('bank', mandiriCreds, { paladin: mandiriPaladin, besu: besuAdapter(nodeOf('mandiri').besuUrl) }, { ...config, organization: bank('mandiri', 'Bank Mandiri') }),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url), peerEntry(mandiriCreds, mandiriStack.url), peerEntry(bcaCreds, 'https://127.0.0.1:1')]);
    await briStack.reloadPeers([peerEntry(biCreds, biStack.url)]);
    await mandiriStack.reloadPeers([peerEntry(biCreds, biStack.url)]);
    await biStack.stack.pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
    [operator, approver, issuer, briOperator, mandiriOperator] = await Promise.all([
      biStack.stack.signIn('bi.operator'),
      biStack.stack.signIn('bi.approver'),
      biStack.stack.signIn('bi.issuer-rep'),
      briStack.stack.signIn('bank.operator'),
      mandiriStack.stack.signIn('bank.operator'),
    ]);
    const policyAdmin = await biStack.stack.signIn('bi.policy-admin');

    // RD and the SBN Series through BI's sagas.
    rd = onLedger(await deployInstance(biStack.stack.app, operator, approver, { terms: rdTerms }));
    const { id: productId } = (await post('/v1/products', operator, { name: `SBN redemption ${run}`, preset: 'SBN', contractModule: 'cashflow-module/1.0.0' })).json();
    await post(`/v1/products/${productId}/approve`, approver);
    const terms = { name: `SBN redemption ${run}`, tokenSymbol: 'SBNRED', issueDate: '2027-01-15', maturityDate: '2029-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' };
    const { id: seriesId } = (await post('/v1/series', operator, { productId, terms })).json();
    await post(`/v1/series/${seriesId}/submit`, operator);
    await post(`/v1/series/${seriesId}/approve`, approver);
    await post(`/v1/series/${seriesId}/issuer-approve`, issuer);
    const active = await deployInstance(biStack.stack.app, operator, approver, { seriesId });
    sbn = { ...onLedger(active), instanceId: active.instanceId.toLowerCase(), id: active.id, seriesCode: active.seriesCode };

    // BI's RD policy lets the Treasury Wallet pay each holder's RD Settlement Wallet.
    for (const organizationId of ['bri', 'mandiri']) {
      const wallet = `${organizationId}.rd.settlement`;
      expect(await approvedRdPolicyChange(biStack.stack.app, policyAdmin, approver, { change: 'eligibility', organizationId, wallet, eligible: true }, minutes(2))).not.toBeNull();
    }
    // The Series' primary market: an approved Tranche, and one Award to each bank.
    const proposed = (await post(`/v1/series/${seriesId}/tranches`, operator, { cap: '6000000' })).json();
    const tranche = (await post(`/v1/tranches/${proposed.id}/approve`, approver)).json();
    expect(tranche).toMatchObject({ status: 'APPROVED' });
    nodes = { bi: biPaladin, bri: briPaladin, mandiri: mandiriPaladin };
    for (const [bank, stack, nominal] of [['bri', briStack, BRI_HELD], ['mandiri', mandiriStack, MANDIRI_HELD]] as const) {
      const holding = await biPaladin.resolveSigningIdentity(`${bank}.dfabi.holding@${bank}`);
      await setPayee(biPaladin, `${run}/redemption/payee/${bank}`, sbn, bank);
      await biPaladin.dfabiPolicyChange(`${run}/redemption/eligible/${bank}`, sbn.group, sbn.hook, dfabiSigningIdentities.policyAdmin, 'setEligible', [holding, true]);
      await requestRd(stack, exchange, AWARD_CASH);
      await issueOnRecord(biStack, tranche.trancheReference, sbn.instanceId, bank, nominal, () => issue(nodes, `${run}/redemption/${bank}`, contracts, rd, sbn, bank, nominal));
    }
    for (const s of [briStack, mandiriStack]) {
      await until(async () => (await s.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: (s === briStack ? briOperator : mandiriOperator).cookies })).json().items, (items: { seriesCode: string }[]) => items?.some((i) => i.seriesCode === sbn.seriesCode), minutes(3));
    }
    await until(() => briPaladin.notoBalance(sbn.noto, 'bri.dfabi.holding'), (b) => b === BRI_HELD.toString(), minutes(2));
    // The trading cutoff now; Maturity an hour ahead, until a test moves it.
    const now = await besuNow();
    await setMetadata({ tradingCutoff: now + 5, maturityDate: now + 3600 });
    await until(besuNow, (t) => t > now + 8, minutes(1));
  }, minutes(40));

  afterAll(async () => {
    saveEvidence('maturity-redemption', evidence);
    await Promise.all(peers().map((p) => p?.stop()));
    await rtgs?.stop();
  });

  test('funds the Redemption Event once: the Government is debited, BI mints the total to bi.rd.treasury once and reserves it per holder (AC-11.1)', async () => {
    const made = await until(() => post('/v1/redemption-events', operator, { assetInstanceId: sbn.id }), (res) => res.statusCode !== 409 || !/checkpoint-not-reached|mirror-lagging/.test(res.body), minutes(3));
    expect(made.statusCode, made.body).toBe(201);
    const event = made.json();
    eventId = event.id;
    expect(event).toMatchObject({ status: 'PENDING_APPROVAL', issuerAccount: 'government.rkun', total: String(BRI_HELD + MANDIRI_HELD) });
    expect(Object.fromEntries(event.holdings.map((h: { organizationId: string; unlocked: string }) => [h.organizationId, h.unlocked]))).toEqual({ bri: String(BRI_HELD), mandiri: String(MANDIRI_HELD) });
    expect((await post(`/v1/redemption-events/${eventId}/approve`, approver)).json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL' });
    expect((await post(`/v1/redemption-events/${eventId}/issuer-approve`, issuer)).json()).toMatchObject({ status: 'APPROVED' });

    const funded = await until(async () => ((await biGet('/v1/redemption-events')) as { id: string; status: string; funding: object }[]).find((e) => e.id === eventId)!, (e) => e.status === 'FUNDED', minutes(8));
    const accounts = await mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, rtgsToken).accounts();
    expect(accounts.find((a) => a.id === 'government.rkun')!.balance).toBe(String(100_000_000_000_000_000n - BRI_HELD - MANDIRI_HELD));
    expect(accounts.find((a) => a.id === 'bi.rd.technical')!.balance).toBe(String(BRI_HELD + MANDIRI_HELD + PROCEEDS));
    expect(await biPaladin.notoBalance(rd.noto, 'bi.rd.treasury')).toBe(String(BRI_HELD + MANDIRI_HELD + PROCEEDS));
    const rows = await redemptions(biStack, operator);
    for (const r of rows) expect(await biPaladin.paymentAuthorization(rd.group, rd.hook, r.entitlementId)).toMatchObject({ status: 'AUTHORIZED', amount: r.nominal });
    // Funding closed trading in the hook; the registry mirrors it and each holder bank's backend discovers it (#102).
    expect((await biPaladin.registryEntry(registry, sbn.instanceId)).status).toBe('TRADING_CLOSED');
    await reflects('TRADING_CLOSED');
    evidence.funded = funded;
  }, minutes(15));

  test("tells each holder only its own Redemption; Bank BCA's node holds none of the Series' or RD's states", async () => {
    const s = await watch((x) => x.bri.length === 1 && x.mandiri.length === 1, minutes(3));
    expect(s.bri[0]).toMatchObject({ organizationId: 'bri', nominal: String(BRI_HELD), status: 'OPEN' });
    expect(s.mandiri[0]).toMatchObject({ organizationId: 'mandiri', nominal: String(MANDIRI_HELD), status: 'OPEN' });
    expect(await outsider.notoSupply(sbn.noto)).toEqual({ total: '0', balances: {} });
    expect(await outsider.notoSupply(rd.noto)).toEqual({ total: '0', balances: {} });
  }, minutes(5));

  test('T23 and T22: the guard refuses the payment before Maturity; past D_redemption the principal returns and the authorization is RELEASED', async () => {
    // Maturity comes, with BI's burns held back: each holder's principal is locked and delegated to its atom.
    held.burn = true;
    await setMetadata({ maturityDate: await besuNow() });
    const delegated = await watch((x) => ['bri', 'mandiri'].every((o) => of(x.bi, o)?.status === 'EXECUTING'), minutes(4));
    const atBi = of(delegated.bi, 'bri')!;
    expect(await biPaladin.paymentAuthorization(rd.group, rd.hook, atBi.entitlementId)).toMatchObject({ status: 'RESERVED' });
    expect(await biPaladin.atom(atBi.atom!)).toMatchObject({ status: 'PENDING', guard: { kind: 'REDEMPTION' } });

    // T23 at S3: with the registry's Maturity ahead again, the burn that would execute the atom reverts in the settlement guard.
    await setMetadata({ maturityDate: (await besuNow()) + 3600 });
    const { rows } = await biStack.stack.pool.query<{ event_id: string; salt: string }>(`SELECT event_id, funding->>'batchSalt' AS salt FROM redemption_event WHERE id = $1`, [eventId]);
    const early = biPaladin.burnNotoFrom(`${run}/redemption/early`, sbn.noto, dfabiSigningIdentities.redeemer, 'bri.dfabi.holding@bri', atBi.nominal, redemptionData(rows[0]!.event_id, atBi.atom!, rows[0]!.salt));
    await expect(early).rejects.toThrow(reverted('NotMatured'));
    expect(await briPaladin.notoBalance(sbn.noto, 'bri.dfabi.holding')).toBe(String(BRI_HELD));

    // T22: D_redemption passes; BI's Recovery Engine returns the principal through the atom. The holders gave nothing up.
    const recovered = await watch((x) => ['bri', 'mandiri'].every((o) => of(x.bi, o)?.status === 'OPEN' && of(x.bi, o)?.authorizationStatus === 'RELEASED'), minutes(8));
    expect(await biPaladin.atom(atBi.atom!)).toMatchObject({ status: 'CANCELLED' });
    expect(await biPaladin.paymentAuthorization(rd.group, rd.hook, atBi.entitlementId)).toMatchObject({ status: 'RELEASED' });
    expect(await biPaladin.notoBalance(rd.noto, 'bi.rd.treasury')).toBe(String(BRI_HELD + MANDIRI_HELD + PROCEEDS));
    evidence.recovered = recovered;
  }, minutes(15));

  test('T21: from Maturity BI alone pays each holder in one transaction: its holding burns, its RD arrives, the authorization is CONSUMED (AC-11.1)', async () => {
    held.burn = false;
    const maturity = await besuNow();
    await setMetadata({ maturityDate: maturity });
    // The Redemption Event keeps the Maturity of its snapshot, and the Series is MATURED by it.
    await biStack.stack.pool.query('UPDATE redemption_event SET maturity_date = $2 WHERE id = $1', [eventId, maturity]);

    const settled = await watch((x) => ['bri', 'mandiri'].every((o) => of(x.bi, o)?.status === 'SETTLED' && of(o === 'bri' ? x.bri : x.mandiri, o)?.status === 'SETTLED'), minutes(10));

    for (const [org, adapter, amount] of [['bri', briPaladin, BRI_HELD], ['mandiri', mandiriPaladin, MANDIRI_HELD]] as const) {
      const atBi = of(settled.bi, org)!;
      expect(atBi).toMatchObject({ authorizationStatus: 'CONSUMED' });
      expect(atBi.history.map((h) => h.status).slice(-4)).toEqual(['DELEGATING', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
      expect(await biPaladin.atom(atBi.atom!)).toMatchObject({ status: 'EXECUTED', guard: { kind: 'REDEMPTION' } });
      expect(await biPaladin.paymentAuthorization(rd.group, rd.hook, atBi.entitlementId)).toMatchObject({ status: 'CONSUMED' });
      // On the holder's own node: its DFABI burned, its principal in its RD Settlement Wallet.
      expect(await adapter.notoBalance(sbn.noto, `${org}.dfabi.holding`)).toBe('0');
      expect(await adapter.notoBalance(rd.noto, `${org}.rd.settlement`)).toBe(String(amount));
    }
    // Every holding redeemed: no DFABI supply left; the Treasury Wallet paid out exactly what was funded.
    expect((await biPaladin.notoSupply(sbn.noto)).total).toBe('0');
    expect(await biPaladin.notoBalance(rd.noto, 'bi.rd.treasury')).toBe(String(PROCEEDS));
    expect(await outsider.notoSupply(sbn.noto)).toEqual({ total: '0', balances: {} });
    expect(await outsider.notoSupply(rd.noto)).toEqual({ total: '0', balances: {} });
    const event = await until(async () => ((await biGet('/v1/redemption-events')) as { id: string; status: string }[]).find((e) => e.id === eventId)!, (e) => e.status === 'SETTLED', minutes(2));
    evidence.settled = { settled, event };
  }, minutes(15));

  test('the registry mirrors MATURED; with nothing left the hook and the registry retire it, both banks discover RETIRED, and it never comes back (#102, AC-12.1)', async () => {
    await until(async () => (await biPaladin.registryEntry(registry, sbn.instanceId)).status, (status) => status === 'MATURED', minutes(3));
    await reflects('MATURED');

    // BI's backend reads every ledger condition of §5.11 from the devnet: nothing outstanding, nothing locked, nothing held.
    // The SBN's coupons were never paid in this run, so the request itself is refused (the full maker-checker path is S1).
    const { conditions } = await biGet(`/v1/retirements/conditions?assetInstanceId=${sbn.id}`);
    const met = Object.fromEntries((conditions as { condition: string; met: boolean }[]).map((c) => [c.condition, c.met]));
    expect(met).toMatchObject({ 'redemptions-settled': true, 'supply-zero': true, 'no-open-lock': true, 'final-coupon-complete': false });
    const refused = await post('/v1/retirements', operator, { assetInstanceId: sbn.id });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().type).toBe('urn:rd-v2:problem:retirement-conditions-unmet');

    // The ledger half of a Retirement, the call BI's Retirement makes once approved: the hook retires the Series in the registry too.
    await biPaladin.sendToHook(`${run}/redemption/retired`, sbn.group, sbn.hook, dfabiSigningIdentities.policyAdmin, 'setStatus', [5, keccakText(`${run}/retired`)]);
    expect((await biPaladin.registryEntry(registry, sbn.instanceId)).status).toBe('RETIRED');
    await reflects('RETIRED');
    // Irreversible, and no business operation: the registry refuses ACTIVE, the hook refuses ACTIVE and any new issuance.
    await expect(biPaladin.setRegistryStatus(`${run}/redemption/registry-reactivate`, registry, dfabiSigningIdentities.registrar, sbn.instanceId, 'ACTIVE')).rejects.toThrow(reverted('InvalidStatus'));
    await expect(biPaladin.sendToHook(`${run}/redemption/reactivate`, sbn.group, sbn.hook, dfabiSigningIdentities.policyAdmin, 'setStatus', [2, keccakText(`${run}/reactivate`)])).rejects.toThrow(reverted('InvalidStatus'));
    // The Award is recorded and approved, so the status alone refuses its mint-lock.
    await expect(issue(nodes, `${run}/redemption/issue-retired`, contracts, rd, sbn, 'bri', DENOMINATION)).rejects.toThrow(reverted('StatusForbids'));
    // Nothing is deleted: the registry entry and its Terms Manifest stay for audit.
    expect((await biPaladin.registryEntry(registry, sbn.instanceId)).registration.termsManifestCid).toBeTruthy();
    expect(await outsider.notoSupply(sbn.noto)).toEqual({ total: '0', balances: {} });
  }, minutes(10));
});
