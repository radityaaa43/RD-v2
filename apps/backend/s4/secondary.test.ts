// S4 (#111, spec §11.2): secondary trades on the local four-Organization deployment, bank to bank, each on its own stack and
// node. Bank Mandiri holds an SRBI Series from its Primary Award; BI's Policy Administrator opens the market and makes both
// banks eligible. Bank Mandiri then sells to Bank BRI by FoP and by DvP, agreed by signed Business Messages that BI's backend
// never receives (AC-09.1, AC-15.2); each trade is checked from the five perspectives with Bank BCA as the non-party (T25-A,
// T15 secondary in both directions, AC-PRIV). Last, an execution and a cancellation of one DvP atom race (T27-B): the seller
// executes once its own node shows the buyer's delegation, and the buyer cancels the moment it has delegated.
import { id as selector } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { wibDate } from '../src/business-calendar.ts';
import { hostNodes, instructed, minutes, nodeOf, psql, runId, until, users, type User, type Users, fourOrganizations } from './api.ts';
import { saveEvidence } from './orgs.ts';
import { checkFivePerspectives, head } from './perspectives.ts';
import { authorizeMint, awarded, besuNow, deployedSeries, ensureCalendar, ensureRd, ensureRdEligible, groupOf, type Instance, issueRd, rdBalance, redeemAllRd, type Series, setRegistryMetadata, settledAward, symbol } from './setup.ts';

/** Rp1 bn: one SRBI Denomination. */
const DENOMINATION = 1_000_000_000n;
const raw = (rupiah: bigint) => rupiah * 10_000n;
const bankReads = ['/v1/secondary-trades', '/v1/instructions?limit=100', '/v1/dfabi/balances'];
const wallets = ['mandiri.dfabi.holding', 'bri.dfabi.holding'];

interface Trade {
  tradeId: string;
  status: string;
  history: { status: string }[];
  commitment: string | null;
  atom: string | null;
  settlementAmount: string | null;
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
}
const finals = ['SETTLED', 'FAILED', 'CANCELLED', 'EXPIRED'];

/** The next business day (Monday to Friday) after today, WIB: a settlement date the calendar accepts. */
function nextBusinessDay() {
  const d = new Date(`${wibDate(new Date())}T00:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1);
  while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}

describe.skipIf(!fourOrganizations)('secondary trades between Bank Mandiri and Bank BRI on their own stacks, Bank BCA no party', () => {
  let u: Users;
  let rd: Instance;
  let series: Series;
  const evidence: Record<string, unknown> = { ticket: 111, runId };

  const trade = async (user: User, id: string) => ((await user.get('/v1/secondary-trades')).body as Trade[]).find((t) => t.tradeId === id);
  const both = (id: string, done: (seller?: Trade, buyer?: Trade) => boolean, timeoutMs = minutes(10)) =>
    until(async () => ({ seller: await trade(u.mandiri.operator, id), buyer: await trade(u.bri.operator, id) }), (s) => done(s.seller, s.buyer), timeoutMs);
  const holding = async (org: 'bri' | 'mandiri') => BigInt(await nodeOf(org).notoBalance(series.instance.noto, `${org}.dfabi.holding`));
  const propose = async (mode: 'FOP' | 'DVP', nominal: bigint, deadlineMs = minutes(30)) =>
    (
      await instructed(u.mandiri.operator, u.mandiri.approver, 'trade.proposal', {
        buyer: 'bri',
        seriesCode: series.instance.seriesCode,
        settlementMode: mode,
        nominal: String(nominal),
        ...(mode === 'DVP' ? { cleanPrice: '99.25' } : {}),
        settlementDate: nextBusinessDay(),
        deadline: new Date(Date.now() + deadlineMs).toISOString(),
      })
    ).id;
  const accept = (id: string) => instructed(u.bri.operator, u.bri.approver, 'trade.acceptance', { tradeId: id, version: 1 });
  /** BI's backend took no negotiation message, ever (AC-09.1, AC-15.2). */
  const biNegotiationMessages = () => psql('bi', "SELECT count(*) FROM inbox_message WHERE message_type LIKE 'trade.%'");

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    rd = await ensureRd(u);
    await ensureRdEligible(u, [
      { organizationId: 'bri', wallet: 'bri.rd.settlement' },
      { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
      { organizationId: 'bi', wallet: 'bi.rd.treasury' },
    ]);
    // RD for Bank Mandiri's Award and Bank BRI's purchases, from their Giro Accounts.
    for (const bank of ['mandiri', 'bri'] as const) {
      const need = raw(5n * DENOMINATION);
      const have = await rdBalance(u[bank].viewer);
      if (have < need) await issueRd(u, bank, need - have);
    }
    // Bank Mandiri's holding: a Primary Award of Rp5 bn, settled on its own node: one Denomination per trade of this file, and one spare.
    series = await deployedSeries(u, 'SRBI S4 secondary', symbol('S4S'));
    const run = await awarded(u, series, { mandiri: { nominal: String(5n * DENOMINATION), price: '98.25' } });
    await authorizeMint(u, series);
    const { bi } = await settledAward(u, run.awards[0]!.awardReference, u.mandiri.operator);
    expect(bi).toMatchObject({ status: 'SETTLED' });
    // The market opens and both banks' DFABI Holding Wallets become eligible, each change checked by a BI Approver.
    await instructed(u.bi.policyAdmin, u.bi.approver, 'dfabi.market-status', { seriesCode: series.instance.seriesCode, open: true });
    for (const organizationId of ['mandiri', 'bri']) {
      await instructed(u.bi.policyAdmin, u.bi.approver, 'dfabi.eligibility', { seriesCode: series.instance.seriesCode, organizationId, eligible: true });
    }
    await until(
      async () => ((await u.bi.policyAdmin.get('/v1/dfabi/policy/changes')).body as { seriesCode?: string; status: string }[]).filter((c) => !c.seriesCode || c.seriesCode === series.instance.seriesCode),
      (cs) => cs.length > 0 && cs.every((c) => c.status === 'APPLIED'),
      minutes(5),
    );
  }, minutes(50));
  afterAll(async () => {
    saveEvidence('111-secondary', evidence);
    await redeemAllRd(u);
  }, minutes(30));

  test('a FoP trade agreed bank to bank settles in one transfer Mandiri → BRI; BI never receives the negotiation; Bank BCA sees none of it (AC-09.1, AC-15.2, AC-PRIV)', async () => {
    const fromBlock = await head();
    const before = { mandiri: await holding('mandiri'), bri: await holding('bri') };
    const id = await propose('FOP', DENOMINATION);
    await both(id, (_, b) => b?.status === 'PROPOSED');
    await accept(id);
    const { seller, buyer } = await both(id, (s, b) => finals.includes(s?.status ?? '') && (s!.status !== 'SETTLED' || b?.status === 'SETTLED'));
    expect(seller).toMatchObject({ status: 'SETTLED', failure: null });
    expect(buyer).toMatchObject({ status: 'SETTLED', ledger: seller!.ledger, commitment: seller!.commitment });
    expect(await until(() => holding('mandiri'), (v) => v === before.mandiri - raw(DENOMINATION), minutes(3))).toBe(before.mandiri - raw(DENOMINATION));
    expect(await until(() => holding('bri'), (b) => b === before.bri + raw(DENOMINATION), minutes(2))).toBe(before.bri + raw(DENOMINATION));
    expect(await biNegotiationMessages()).toBe('0');
    evidence.fop = {
      seller,
      buyer,
      perspectives: await checkFivePerspectives(
        {
          name: 'Secondary FoP',
          notos: [series.instance.noto],
          fromBlock,
          toBlock: await head(),
          parties: ['mandiri', 'bri'],
          amounts: [raw(DENOMINATION)],
          wallets,
          groups: [{ group: groupOf(series.instance), hook: series.instance.hook }],
          references: [id, seller!.commitment!],
          nonPartyReads: bankReads,
        },
        u.bca.operator,
      ),
    };
  }, minutes(15));

  test('a DvP agreed bank to bank settles both legs in one atom, the same Settlement Amount on both sides; BI never receives the negotiation; Bank BCA sees none of it (AC-09.1, T25-A, T15, AC-PRIV)', async () => {
    const fromBlock = await head();
    const before = { mandiri: await holding('mandiri'), bri: await holding('bri'), rdMandiri: await rdBalance(u.mandiri.viewer), rdBri: await rdBalance(u.bri.viewer) };
    const id = await propose('DVP', DENOMINATION);
    const proposed = await both(id, (_, b) => b?.status === 'PROPOSED');
    expect(proposed.buyer).toMatchObject({ commitment: proposed.seller!.commitment, settlementAmount: proposed.seller!.settlementAmount });
    await accept(id);
    const { seller, buyer } = await both(id, (s, b) => finals.includes(s?.status ?? '') && (s!.status !== 'SETTLED' || b?.status === 'SETTLED'), minutes(15));
    expect(seller).toMatchObject({ status: 'SETTLED', failure: null });
    expect(seller!.history.map((h) => h.status)).toEqual(['PROPOSED', 'ACCEPTED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED']);
    expect(buyer).toMatchObject({ status: 'SETTLED', atom: seller!.atom, commitment: seller!.commitment, settlementAmount: seller!.settlementAmount });
    const amount = BigInt(seller!.settlementAmount!);
    expect(await until(() => holding('mandiri'), (v) => v === before.mandiri - raw(DENOMINATION), minutes(3))).toBe(before.mandiri - raw(DENOMINATION));
    expect(await until(() => holding('bri'), (b) => b === before.bri + raw(DENOMINATION), minutes(2))).toBe(before.bri + raw(DENOMINATION));
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.rdMandiri + amount, minutes(2))).toBe(before.rdMandiri + amount);
    expect(await until(() => rdBalance(u.bri.viewer), (v) => v === before.rdBri - amount, minutes(3))).toBe(before.rdBri - amount);
    const atom = await nodeOf('bi').atom(seller!.atom!);
    expect(atom).toMatchObject({ status: 'EXECUTED', guard: { kind: 'SECONDARY' } });
    expect(await biNegotiationMessages()).toBe('0');
    evidence.dvp = {
      seller,
      buyer,
      atom: { address: atom.address, commitment: atom.commitment },
      perspectives: await checkFivePerspectives(
        {
          name: 'Secondary DvP',
          notos: [series.instance.noto, rd.noto],
          fromBlock,
          toBlock: await head(),
          parties: ['mandiri', 'bri'],
          amounts: [raw(DENOMINATION), amount],
          wallets: [...wallets, 'mandiri.rd.settlement', 'bri.rd.settlement'],
          groups: [
            { group: groupOf(series.instance), hook: series.instance.hook },
            { group: groupOf(rd), hook: rd.hook },
          ],
          references: [id, seller!.commitment!, seller!.atom!],
          nonPartyReads: bankReads,
        },
        u.bca.operator,
      ),
    };
  }, minutes(25));

  test('AC-09.3 (S4 part): a delegated atom cannot execute at or after its deadline, from any executor; past the grace period each Recovery Engine returns its own leg', async () => {
    const before = { mandiri: await holding('mandiri'), bri: await holding('bri'), rdMandiri: await rdBalance(u.mandiri.viewer), rdBri: await rdBalance(u.bri.viewer) };
    // A freeze window holds the delegated atom (the guard refuses it, T20) until its deadline, three minutes out, has passed.
    const now = await besuNow();
    await setRegistryMetadata(series.instance.instanceId, { freezeWindowStart: now - 60, freezeWindowEnd: now + 3600 });
    let id: string;
    const refusals: unknown[] = [];
    try {
      id = await propose('DVP', DENOMINATION, minutes(3));
      await both(id, (_, b) => b?.status === 'PROPOSED');
      await accept(id);
      const held = await both(id, (s, b) => s?.status === 'EXECUTING' && /InsideFreezeWindow|refused the execution/.test(s.failure ?? '') && b?.status === 'DELEGATED', minutes(3));
      const atom = await nodeOf('bi').atom(held.seller!.atom!);
      expect(atom.status).toBe('PENDING');
      const deadline = Number(atom.guard.deadline);
      expect(deadline).toBeLessThanOrEqual(Math.floor(new Date((held.seller as Trade & { deadline: string }).deadline).getTime() / 1000));
      await until(besuNow, (t) => t >= deadline, minutes(5), 1000);
      // Every executor's execution, at or after the deadline, reverts in the settlement guard: DeadlinePassed.
      for (const from of atom.executors) {
        const res = await fetch(hostNodes('bca').besu, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ from, to: atom.address, data: selector('execute()').slice(0, 10) }, 'latest'] }),
        });
        const { error } = (await res.json()) as { error?: { data?: string; message: string } };
        expect(error?.data?.slice(0, 10), JSON.stringify(error)).toBe(selector('DeadlinePassed()').slice(0, 10));
        refusals.push({ from, error });
      }
    } finally {
      await setRegistryMetadata(series.instance.instanceId, { freezeWindowStart: 0, freezeWindowEnd: 0 });
    }
    const ended = await both(id!, (s, b) => s?.status === 'CANCELLED' && b?.status === 'CANCELLED', minutes(15));
    for (const t of [ended.seller!, ended.buyer!]) expect(t.history.map((h) => h.status)).toContain('RECOVERY_PENDING');
    expect(await nodeOf('bi').atom(ended.seller!.atom!)).toMatchObject({ status: 'CANCELLED' });
    expect(await until(() => holding('mandiri'), (b) => b === before.mandiri, minutes(3))).toBe(before.mandiri);
    expect(await until(() => holding('bri'), (v) => v === before.bri, minutes(3))).toBe(before.bri);
    expect(await until(() => rdBalance(u.bri.viewer), (b) => b === before.rdBri, minutes(3))).toBe(before.rdBri);
    expect(await until(() => rdBalance(u.mandiri.viewer), (v) => v === before.rdMandiri, minutes(3))).toBe(before.rdMandiri);
    evidence.ac093 = { refusals, seller: ended.seller, buyer: ended.buyer };
  }, minutes(30));

  test('T27-B: the seller executes and the buyer cancels one atom near-simultaneously; Besu has exactly one outcome and both backends record it', async () => {
    const before = { mandiri: await holding('mandiri'), bri: await holding('bri'), rdMandiri: await rdBalance(u.mandiri.viewer), rdBri: await rdBalance(u.bri.viewer) };
    const id = await propose('DVP', DENOMINATION);
    await both(id, (_, b) => b?.status === 'PROPOSED');
    await accept(id);
    // The seller executes as soon as its own node shows the buyer's delegation; the buyer cancels the moment it has delegated.
    let buyerAt: Trade | undefined;
    for (const deadline = Date.now() + minutes(15); buyerAt?.status !== 'DELEGATED'; await new Promise((r) => setTimeout(r, 200))) {
      buyerAt = await trade(u.bri.operator, id);
      if (Date.now() > deadline || finals.includes(buyerAt?.status ?? '')) throw new Error(`the buyer never delegated: ${JSON.stringify(buyerAt)}`);
    }
    const sellerAt = await trade(u.mandiri.operator, id);
    const cancel = await u.bri.operator.post(`/v1/secondary-trades/${id}/cancel`, { reason: 'T27-B race' });
    const held = { buyer: buyerAt, seller: sellerAt, cancel: cancel.body };
    const { seller, buyer } = await both(id, (s, b) => finals.includes(s?.status ?? '') && finals.includes(b?.status ?? ''), minutes(15));
    // A cancel that came too late is refused (the trade had already settled); either way Besu has one outcome.
    expect([202, 409]).toContain(cancel.status);
    const atom = await nodeOf('bi').atom(buyerAt.atom!);
    expect(['EXECUTED', 'CANCELLED']).toContain(atom.status);
    const outcome = atom.status === 'EXECUTED' ? 'SETTLED' : 'CANCELLED';
    expect([seller!.status, buyer!.status]).toEqual([outcome, outcome]);
    // Canonical balances on each party's node agree with the one outcome: moved once, or not at all.
    const moved = outcome === 'SETTLED' ? raw(DENOMINATION) : 0n;
    expect(await until(() => holding('bri'), (b) => b === before.bri + moved, minutes(3))).toBe(before.bri + moved);
    expect(await until(() => holding('mandiri'), (v) => v === before.mandiri - moved, minutes(3))).toBe(before.mandiri - moved);
    const paid = outcome === 'SETTLED' ? BigInt(seller!.settlementAmount!) : 0n;
    expect(await until(() => rdBalance(u.bri.viewer), (b) => b === before.rdBri - paid, minutes(3))).toBe(before.rdBri - paid);
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.rdMandiri + paid, minutes(3))).toBe(before.rdMandiri + paid);
    evidence.t27b = { atom: { address: atom.address, status: atom.status }, seller, buyer, held };
  }, minutes(45));
});
