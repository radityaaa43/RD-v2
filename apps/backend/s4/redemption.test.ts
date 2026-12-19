// S4 (#111, spec §11.2, §5.10, §5.11): Maturity Redemption and Retirement on the local four-Organization deployment, each bank
// on its own stack and node, Bank BCA no party. Bank BRI and Bank Mandiri hold an SRBI Series from their Primary Awards.
// The Series' trading cutoff and Maturity Date are moved into the run's minutes by BI's AssetRegistry registrar on BI's node,
// as S3 does (a real ledger transaction, test data only); the Redemption Event then runs under maker-checker through the
// deployed backends. T22: Bank BRI redeems before Maturity, the guard holds the atom until D_redemption (30 minutes in the
// deployed configuration) and grace pass, each Recovery Engine returns its own lock, then the authorization is RELEASED. T21
// and AC-11.1: from Maturity each holder is paid by one atom. Last, the Series retires under maker-checker (#102): the full
// Retirement flow, which S3 could only drive at its ledger half.
import { beforeAll, afterAll, describe, expect, test } from 'vitest';
import { fourOrganizations, instructed, minutes, nodeOf, psql, runId, until, users, type User, type Users } from './api.ts';
import { saveEvidence } from './orgs.ts';
import { checkFivePerspectives, head } from './perspectives.ts';
import { authorizeMint, awarded, besuNow, deployedSeries, ensureCalendar, ensureRd, ensureRdEligible, groupOf, type Instance, issueRd, rdBalance, redeemAllRd, registryAddress, type Series, setRegistryMetadata, settledAward, symbol } from './setup.ts';

const NOMINAL = 1_000_000_000n; // one SRBI Denomination per bank
const HELD = NOMINAL * 10_000n; // on the ledger, at scale 4
type Holder = 'bri' | 'mandiri';

interface Redemption {
  reference: string;
  entitlementId: string;
  organizationId: string;
  nominal: string;
  status: string;
  failure: string | null;
  atom: string | null;
  authorizationStatus?: string;
  history: { status: string }[];
}

describe.skipIf(!fourOrganizations)('Maturity Redemption and Retirement across the four Organizations: Bank BRI and Bank Mandiri hold, Bank BCA no party', () => {
  let u: Users;
  let rd: Instance;
  let series: Series;
  let registry: string;
  let eventId: string;
  /** bi.rd.treasury also holds other runs' unswept proceeds: this file checks what it adds and pays. */
  let treasury: bigint;
  const treasuryNow = async () => BigInt(await bi.notoBalance(rd.noto, 'bi.rd.treasury'));
  const evidence: Record<string, unknown> = { ticket: 111, runId };
  const bi = nodeOf('bi');

  /** Moves the Series' dates in AssetRegistry; the Redemption Event keeps its own copy of Maturity. */
  const setMetadata = async (m: { tradingCutoff?: number; maturityDate?: number }) => {
    await setRegistryMetadata(series.instance.instanceId, m);
    if (m.maturityDate) await psql('bi', `UPDATE redemption_event SET maturity_date = ${m.maturityDate} WHERE lower(instance_id) = '${series.instance.instanceId.toLowerCase()}'`);
  };
  const redemptions = async (user: User) => ((await user.get('/v1/redemptions')).body as Redemption[]).filter((r) => r.reference.toLowerCase().startsWith(`red-${series.instance.instanceId.slice(2, 10).toLowerCase()}`));
  const all = async () => ({ bi: await redemptions(u.bi.operator), bri: await redemptions(u.bri.operator), mandiri: await redemptions(u.mandiri.operator) });
  const of = (rows: Redemption[], org: Holder) => rows.find((r) => r.organizationId === org);
  const redeem = async (org: Holder) => {
    const [r] = await redemptions(u[org].operator);
    await instructed(u[org].operator, u[org].approver, 'dfabi.redemption', { entitlementId: r!.entitlementId }); // D5: a Bank Approver checks it
  };
  const registryStatus = async () => (await bi.registryEntry(registry, series.instance.instanceId)).status;
  /** Every bank's backend shows the Series in `status`, as each discovered it from the registry through its own node. */
  const reflects = (status: string) =>
    Promise.all(
      [u.bri.viewer, u.mandiri.viewer, u.bca.viewer].map((viewer) =>
        until(async () => ((await viewer.get('/v1/asset-registry')).body.items as { instanceId: string; status: string }[]).find((i) => i.instanceId.toLowerCase() === series.instance.instanceId.toLowerCase())?.status, (s) => s === status, minutes(5)),
      ),
    );

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    rd = await ensureRd(u);
    await ensureRdEligible(u, [
      { organizationId: 'bri', wallet: 'bri.rd.settlement' },
      { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
      { organizationId: 'bi', wallet: 'bi.rd.treasury' },
    ]);
    for (const bank of ['bri', 'mandiri'] as const) {
      const have = await rdBalance(u[bank].viewer);
      if (have < HELD) await issueRd(u, bank, HELD - have);
    }
    registry = await registryAddress();
    series = await deployedSeries(u, 'SRBI S4 redemption', symbol('S4R'));
    const run = await awarded(u, series, { bri: { nominal: String(NOMINAL), price: '98.25' }, mandiri: { nominal: String(NOMINAL), price: '98.1' } });
    await authorizeMint(u, series);
    for (const w of run.awards) {
      const bank = u[w.bidder as Holder].operator;
      expect((await settledAward(u, w.awardReference, bank)).bi).toMatchObject({ status: 'SETTLED' });
    }
    for (const org of ['bri', 'mandiri'] as const) expect(await until(() => nodeOf(org).notoBalance(series.instance.noto, `${org}.dfabi.holding`), (b) => b === String(HELD), minutes(3))).toBe(String(HELD));
    // Trading closes in seconds; Maturity is an hour out, past this run's T22 attempt and its D_redemption.
    const now = await besuNow();
    await setMetadata({ tradingCutoff: now + 5, maturityDate: now + 3 * 3600 });
    await until(besuNow, (t) => t > now + 8, minutes(1));
  }, minutes(45));
  afterAll(async () => {
    saveEvidence('111-redemption', evidence);
    await redeemAllRd(u);
  }, minutes(30));

  test('AC-11.1: the Redemption Event under maker-checker takes the snapshot, debits the issuer once and funds bi.rd.treasury once; trading closes on every bank', async () => {
    const made = await until(() => u.bi.operator.post('/v1/redemption-events', { assetInstanceId: series.instance.id }), (res) => res.status !== 409 || !/checkpoint-not-reached|mirror-lagging/.test(JSON.stringify(res.body)), minutes(3));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    eventId = made.body.id;
    expect(made.body).toMatchObject({ status: 'PENDING_APPROVAL', issuerAccount: 'bi.monetary-operations', total: String(2n * HELD) });
    const issuerBefore = BigInt(await psql('bi', "SELECT balance FROM account WHERE id = 'bi.monetary-operations'", 'mock-rtgs-db-0'));
    treasury = await treasuryNow();
    // BI issues SRBI itself: the BI Approver's approval is the last one (a Government Series also needs the Issuer Representative).
    expect((await u.bi.approver.post(`/v1/redemption-events/${eventId}/approve`)).body).toMatchObject({ status: 'APPROVED' });
    const funded = await until(async () => ((await u.bi.operator.get('/v1/redemption-events')).body as { id: string; status: string }[]).find((e) => e.id === eventId), (e) => e?.status === 'FUNDED', minutes(10));
    expect(BigInt(await psql('bi', "SELECT balance FROM account WHERE id = 'bi.monetary-operations'", 'mock-rtgs-db-0'))).toBe(issuerBefore - 2n * HELD);
    expect(await treasuryNow()).toBe(treasury + 2n * HELD);
    expect(await registryStatus()).toBe('TRADING_CLOSED');
    await reflects('TRADING_CLOSED');
    // Each holder bank is told only its own Redemption.
    const told = await until(all, (x) => x.bri.length === 1 && x.mandiri.length === 1, minutes(5));
    expect(told.bri.map((r) => r.organizationId)).toEqual(['bri']);
    expect(told.mandiri.map((r) => r.organizationId)).toEqual(['mandiri']);
    expect(await redemptions(u.bca.operator)).toEqual([]);
    evidence.funded = funded;
  }, minutes(15));

  test("T22: Bank BRI redeems before Maturity; past D_redemption each Recovery Engine returns its own lock through the atom, then the authorization is RELEASED", async () => {
    await redeem('bri');
    const held = await until(all, (x) => of(x.bi, 'bri')?.status === 'DELEGATED' && of(x.bri, 'bri')?.status === 'DELEGATED', minutes(10));
    const atom = of(held.bi, 'bri')!.atom!;
    expect(await bi.atom(atom)).toMatchObject({ status: 'PENDING', guard: { kind: 'REDEMPTION' } });
    expect(await nodeOf('bri').notoBalance(series.instance.noto, 'bri.dfabi.holding')).toBe('0'); // locked, not spendable
    const recovered = await until(all, (x) => of(x.bi, 'bri')?.status === 'OPEN' && of(x.bri, 'bri')?.status === 'OPEN' && of(x.bi, 'bri')?.authorizationStatus === 'RELEASED', minutes(45));
    expect(await bi.atom(atom)).toMatchObject({ status: 'CANCELLED' });
    expect(await nodeOf('bri').notoBalance(series.instance.noto, 'bri.dfabi.holding')).toBe(String(HELD));
    expect(await treasuryNow()).toBe(treasury + 2n * HELD);
    evidence.t22 = { held: of(held.bi, 'bri'), recovered: of(recovered.bi, 'bri') };
  }, minutes(60));

  test('T21: from Maturity each holder is paid by one atom on its own node: its holding burns, its RD arrives, the authorization is CONSUMED; Bank BCA sees none of it (AC-PRIV)', async () => {
    const fromBlock = await head();
    const before = { bri: await rdBalance(u.bri.viewer), mandiri: await rdBalance(u.mandiri.viewer) };
    await setMetadata({ maturityDate: (await besuNow()) + 75 });
    await redeem('bri');
    await redeem('mandiri');
    const settled = await until(all, (x) => (['bri', 'mandiri'] as const).every((o) => of(x.bi, o)?.status === 'SETTLED' && of(x[o], o)?.status === 'SETTLED'), minutes(15));
    for (const org of ['bri', 'mandiri'] as const) {
      const atBi = of(settled.bi, org)!;
      expect(atBi).toMatchObject({ authorizationStatus: 'CONSUMED' });
      expect(atBi.history.map((h) => h.status).slice(-4)).toEqual(['DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
      expect(await bi.atom(atBi.atom!)).toMatchObject({ status: 'EXECUTED', guard: { kind: 'REDEMPTION' } });
      expect(await nodeOf(org).notoBalance(series.instance.noto, `${org}.dfabi.holding`)).toBe('0');
      expect(await until(() => rdBalance(u[org].viewer), (v) => v === before[org] + HELD, minutes(3))).toBe(before[org] + HELD);
    }
    expect((await bi.notoSupply(series.instance.noto)).total).toBe('0');
    expect(await treasuryNow()).toBe(treasury); // paid out exactly what the event funded
    const event = await until(async () => ((await u.bi.operator.get('/v1/redemption-events')).body as { id: string; status: string }[]).find((e) => e.id === eventId), (e) => e?.status === 'SETTLED', minutes(3));
    evidence.t21 = {
      settled,
      event,
      perspectives: await checkFivePerspectives(
        {
          name: 'Maturity Redemption',
          notos: [series.instance.noto, rd.noto],
          fromBlock,
          toBlock: await head(),
          parties: ['bri', 'mandiri'],
          strangers: [['bri', 'mandiri']],
          amounts: [HELD],
          wallets: ['bri.dfabi.holding', 'mandiri.dfabi.holding', 'bri.rd.settlement', 'mandiri.rd.settlement', 'bi.rd.treasury'],
          groups: [
            { group: groupOf(series.instance), hook: series.instance.hook },
            { group: groupOf(rd), hook: rd.hook },
          ],
          references: [eventId, ...(['bri', 'mandiri'] as const).map((o) => of(settled.bi, o)!.reference)],
          nonPartyReads: ['/v1/redemptions', '/v1/dfabi/balances'],
        },
        u.bca.operator,
      ),
    };
  }, minutes(25));

  test('the registry mirrors MATURED; the Series retires under maker-checker, every bank discovers RETIRED, and it never comes back (#102, AC-12.1)', async () => {
    await until(registryStatus, (s) => s === 'MATURED', minutes(5));
    await reflects('MATURED');
    // The Tranche's Primary Award proceeds are swept under maker-checker first: Retirement needs its funding reconciled.
    const proposed = await u.bi.operator.post(`/v1/tranches/${series.tranche.id}/proceeds-sweeps`);
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect((await u.bi.approver.post(`/v1/proceeds-sweeps/${proposed.body.id}/approve`)).status).toBe(200);
    const sweep = await until(
      async () => ((await u.bi.operator.get('/v1/proceeds-sweeps')).body as { id: string; status: string }[]).find((w) => w.id === proposed.body.id),
      (w) => ['SWEPT', 'FAILED'].includes(w?.status ?? ''),
      minutes(10),
    );
    expect(sweep).toMatchObject({ status: 'SWEPT' });
    // A run that starts while T21's last unlock is still in flight records it as UNKNOWN: the next run (every 5 min) is clean.
    const { conditions } = await until(
      async () => (await u.bi.operator.get(`/v1/retirements/conditions?assetInstanceId=${series.instance.id}`)).body as { conditions: { condition: string; met: boolean }[] },
      (b) => b.conditions.every((c) => c.met),
      minutes(11),
      15_000,
    );
    expect(conditions.filter((c) => !c.met)).toEqual([]);
    const requested = await u.bi.operator.post('/v1/retirements', { assetInstanceId: series.instance.id });
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    const id = requested.body.id as string;
    const approved = (await u.bi.approver.post(`/v1/retirements/${id}/approve`)).body;
    if (approved.status === 'PENDING_ISSUER_APPROVAL') expect((await u.bi.issuer.post(`/v1/retirements/${id}/issuer-approve`)).status).toBe(200);
    const done = await until(async () => ((await u.bi.operator.get('/v1/retirements')).body as { id: string; status: string; failure?: unknown }[]).find((x) => x.id === id), (x) => ['RETIRED', 'FAILED'].includes(x?.status ?? ''), minutes(10));
    expect(done).toMatchObject({ status: 'RETIRED' });
    expect(await registryStatus()).toBe('RETIRED');
    await reflects('RETIRED');
    // Irreversible: a second Retirement is refused; nothing is deleted, the Terms Manifest stays for audit.
    expect((await u.bi.operator.post('/v1/retirements', { assetInstanceId: series.instance.id })).status).toBe(409);
    expect((await bi.registryEntry(registry, series.instance.instanceId)).registration.termsManifestCid).toBeTruthy();
    evidence.retirement = { sweep, retirement: done };
  }, minutes(30));
});
