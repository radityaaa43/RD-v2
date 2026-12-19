// S4 (#111, spec §11.2): Primary Award on the local four-Organization deployment, each party on its own stack and node. BI
// creates a new SRBI Product and Series (no code change, AC-N01.1), every bank's backend discovers it and checks its terms from
// its own IPFS node (AC-02.6, AC-N02.1). One Auction for Bank BRI and Bank Mandiri: each bid is seen only by BI and its bidder
// (AC-06.2); both Awards settle as separate DvPs, each bank verifying and delegating on its own node (AC-07.2). Bank BCA bids on
// nothing and is no party: the settlement is checked from the five perspectives (T15 non-party part, T25-B, AC-PRIV). A second
// Series is cancelled with only BI's leg delegated (T16-B, AC-07.3), by cutting the Business Message route from BI to Bank BRI
// with NetworkPolicy. Finally the proceeds are swept (AC-12.2) and reconciliation finds T = S + I_p + R_p (AC-03.4).
import { fetchVerified, ipfsAdapter } from '../src/ipfs.ts';
import { validateBdt } from '../src/bdt.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { minutes, nodeOf, psql, runId, until, users, type Users, fourOrganizations } from './api.ts';
import { cutRoute, restoreRoutes } from './faults.ts';
import { kindNodeIp, orgs, saveEvidence } from './orgs.ts';
import { checkFivePerspectives, head } from './perspectives.ts';
import { authorizeMint, awardAt, awarded, deployedSeries, ensureCalendar, ensureRd, ensureRdEligible, groupOf, type Instance, issueRd, type PrimaryAward, rdBalance, redeemAllRd, type Series, settledAward, symbol } from './setup.ts';

/** A token symbol of this run: letters and digits, at most 11. */
const rawOf = (rupiah: string) => BigInt(rupiah) * 10_000n;
/** Whole Denominations (Rp1 bn for SRBI). */
const bids = { bri: { nominal: '1000000000', price: '98.25' }, mandiri: { nominal: '2000000000', price: '98.1' } } as const;
const bankReads = ['/v1/auctions', '/v1/primary-awards', '/v1/instructions?limit=100', '/v1/dfabi/balances'];


describe.skipIf(!fourOrganizations)('Primary Award across the four Organizations: Bank BRI and Bank Mandiri awarded, Bank BCA no party', () => {
  let u: Users;
  let rd: Instance;
  let series: Series;
  const awards: Record<string, PrimaryAward> = {};
  const evidence: Record<string, unknown> = { ticket: 111, runId };

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    rd = await ensureRd(u);
    await ensureRdEligible(u, [
      { organizationId: 'bri', wallet: 'bri.rd.settlement' },
      { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
      { organizationId: 'bi', wallet: 'bi.rd.treasury' },
    ]);
    // Enough RD for the Awards (and the cancelled one), issued from each bank's Giro Account.
    for (const bank of ['bri', 'mandiri'] as const) {
      const need = rawOf(bids[bank].nominal) * 2n;
      const have = await rdBalance(u[bank].viewer);
      if (have < need) await issueRd(u, bank, need - have);
    }
  }, minutes(40));
  afterAll(async () => {
    await restoreRoutes();
    saveEvidence('111-primary-award', evidence);
    await redeemAllRd(u);
  }, minutes(30));

  test("a new SRBI Product and Series deploy with no code change; every bank discovers it and checks its terms from its own IPFS node (AC-N01.1, AC-02.6, AC-N02.1)", async () => {
    series = await deployedSeries(u, 'SRBI S4', symbol('S4A'));
    const checks = [];
    for (const bank of [u.bri, u.mandiri, u.bca]) {
      const terms = await until(() => bank.viewer.get(`/v1/asset-registry/${series.instance.instanceId}/terms`), (r) => r.status === 200, minutes(2));
      expect(terms.body, bank.viewer.org).toMatchObject({ seriesCode: series.instance.seriesCode, verified: true, problems: [] });
      checks.push({ bank: bank.viewer.org, terms: terms.body });
    }
    // Independently of the backends: every Organization's IPFS node serves the pinned BDT document, and it passes the XSDs.
    const { bdtCid } = checks[0]!.terms as { bdtCid: string };
    for (const org of orgs) {
      const bytes = await fetchVerified(ipfsAdapter(`http://${kindNodeIp()}:${31551 + 100 * orgs.indexOf(org)}`), bdtCid);
      expect(await validateBdt(new TextDecoder().decode(bytes)), org).toEqual([]);
    }
    evidence.series = { instance: series.instance, tranche: series.tranche, checks };
  }, minutes(30));

  test('each bid is seen only by BI and its bidder (AC-06.2); both Awards settle as separate DvPs, each bank on its own node (AC-07.2); Bank BCA sees none of it (T15, T25-B, AC-PRIV)', async () => {
    const fromBlock = await head();
    const run = await awarded(u, series, { bri: bids.bri, mandiri: bids.mandiri });
    // AC-06.2: BI sees both bids; each bidder its own only; the non-bidder neither.
    expect(run.placed.map((b) => b.bidder).sort()).toEqual(['bri', 'mandiri']);
    for (const [bank, other] of [['bri', 'mandiri'], ['mandiri', 'bri']] as const) {
      const otherBid = run.placed.find((b) => b.bidder === other)!;
      for (const path of ['/v1/auctions', '/v1/instructions?limit=100']) {
        const text = JSON.stringify((await u[bank].operator.get(path)).body);
        expect(text, `${bank} ${path}`).not.toContain(otherBid.id);
        expect(text, `${bank} ${path}`).not.toContain(run.instructions[other]!);
      }
    }
    const bcaAuctions = JSON.stringify((await u.bca.operator.get('/v1/auctions')).body);
    expect(bcaAuctions).not.toContain(run.auctionId);

    await authorizeMint(u, series);
    for (const award of run.awards) {
      const bank = award.bidder as 'bri' | 'mandiri';
      const { bi, bank: atBank } = await settledAward(u, award.awardReference, u[bank].operator);
      expect(bi, bank).toMatchObject({ status: 'SETTLED', failure: null, attempt: { status: 'SETTLED' } });
      expect(atBank, bank).toMatchObject({ status: 'SETTLED', atom: bi!.atom });
      // AC-07.2: the bank delegated only after it verified; the atom executed once, final on Besu, read on each party's node.
      expect(atBank!.history.map((h) => h.status)).toEqual(['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'LEDGER_SETTLED', 'SETTLED']);
      const atom = await nodeOf('bi').atom(bi!.atom!);
      expect(atom).toMatchObject({ status: 'EXECUTED', guard: { kind: 'PRIMARY' } });
      expect(await nodeOf(bank).atom(bi!.atom!)).toMatchObject({ status: 'EXECUTED', commitment: atom.commitment });
      awards[bank] = bi!;
    }
    // Each bank's holding from its own node; the other bank's holding is not in its view.
    for (const bank of ['bri', 'mandiri'] as const) {
      const balances = (await u[bank].viewer.get('/v1/dfabi/balances')).body as { seriesCode: string; wallet: string; balance: string }[];
      expect(balances.filter((b) => b.seriesCode === series.instance.seriesCode)).toEqual([expect.objectContaining({ wallet: `${bank}.dfabi.holding`, balance: String(rawOf(bids[bank].nominal)) })]);
    }
    const toBlock = await head();
    const transactions = Object.values(awards).flatMap((w) => Object.values(w.attempt!.transactions).map((t) => t.transactionHash));
    evidence.settlement = {
      auction: run,
      awards,
      perspectives: await checkFivePerspectives(
        {
          name: 'Primary Award DvPs',
          notos: [series.instance.noto, rd.noto],
          fromBlock,
          toBlock,
          parties: ['bri', 'mandiri'],
          strangers: [['bri', 'mandiri']],
          amounts: [...run.awards.flatMap((a) => [rawOf(a.nominal), BigInt(a.settlementAmount)])],
          wallets: ['bri.dfabi.holding', 'bri.rd.settlement', 'mandiri.dfabi.holding', 'mandiri.rd.settlement', 'bi.custodian', 'bi.rd.treasury'],
          groups: [
            { group: groupOf(series.instance), hook: series.instance.hook },
            { group: groupOf(rd), hook: rd.hook },
          ],
          transactions,
          references: [run.auctionId, ...run.awards.map((a) => a.awardReference), ...Object.values(run.instructions), ...run.placed.map((b) => b.id)],
          nonPartyReads: bankReads,
        },
        u.bca.operator,
      ),
    };
  }, minutes(40));

  test("T16-B: with only BI's leg delegated, Bank BRI's Operator cancels; the atom is cancelled, each Recovery Engine returns its own lock, and the unsold inventory is burned (AC-07.3)", async () => {
    const cancel = await deployedSeries(u, 'SRBI S4 cancel', symbol('S4C'));
    const run = await awarded(u, cancel, { bri: bids.bri });
    const award = run.awards[0]!;
    const rdBefore = await rdBalance(u.bri.viewer);

    // BI's messages to Bank BRI wait in BI's outbox from the moment Bank BRI has its notification: Bank BRI prepares its RD leg
    // and tells BI, BI creates the atom and delegates its own leg, and Bank BRI never sees the atom. (A bank checks the
    // Business Calendar with BI while it handles the notification, so the route from Bank BRI to BI stays open.)
    await authorizeMint(u, cancel);
    await until(() => awardAt(u.bri.operator, award.awardReference), (w) => !!w, minutes(10), 250);
    const reopenToBri = await cutRoute('bi', 'bri');
    const held = await until(
      async () => {
        const w = await awardAt(u.bi.operator, award.awardReference);
        if (!w?.atom || !w.dfabiLockId) return { w, delegated: false };
        const lock = await nodeOf('bi').notoLock(cancel.instance.noto, w.dfabiLockId);
        return { w, delegated: lock.active && lock.spender?.toLowerCase() === w.atom.toLowerCase() };
      },
      (s) => s.delegated,
      minutes(10),
    );
    expect((await awardAt(u.bri.operator, award.awardReference))!.status, 'Bank BRI saw the atom before the route was cut').toBe('PREPARED');
    const rdLock = await nodeOf('bri').notoLock(rd.noto, held.w!.rdLockId!);
    expect(rdLock.active && rdLock.spender?.toLowerCase() !== held.w!.atom!.toLowerCase()).toBe(true);

    const cancelled = await u.bri.operator.post(`/v1/primary-awards/${award.awardReference}/cancel`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(202);
    await reopenToBri();
    const { bi, bank } = await settledAward(u, award.awardReference, u.bri.operator);
    expect(bi).toMatchObject({ status: 'CANCELLED' });
    expect(bank).toMatchObject({ status: 'CANCELLED' });
    expect(bi!.history.map((h) => h.status)).not.toContain('LEDGER_SETTLED');
    expect(await nodeOf('bi').atom(held.w!.atom!)).toMatchObject({ status: 'CANCELLED' });
    const [dfabiAfter, rdAfter] = await Promise.all([nodeOf('bi').notoLock(cancel.instance.noto, held.w!.dfabiLockId!), nodeOf('bri').notoLock(rd.noto, held.w!.rdLockId!)]);
    expect([dfabiAfter.active, rdAfter.active]).toEqual([false, false]);
    expect(await until(() => rdBalance(u.bri.viewer), (b) => b === rdBefore, minutes(3))).toBe(rdBefore);

    // AC-07.3: the unsold inventory is burned by maker-checker; then M = N_s + N_b (nothing sold, all burned).
    const raw = String(rawOf(award.nominal));
    const balances = async () => ((await u.bi.operator.get('/v1/dfabi/balances')).body as { seriesCode: string; issuerInventory: string; circulatingSupply: string }[]).find((b) => b.seriesCode === cancel.instance.seriesCode);
    expect(await balances()).toMatchObject({ issuerInventory: raw, circulatingSupply: '0' });
    const proposed = await u.bi.operator.post(`/v1/tranches/${cancel.tranche.id}/inventory-burns`);
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect((await u.bi.approver.post(`/v1/inventory-burns/${proposed.body.id}/approve`)).status).toBe(200);
    const burn = await until(
      async () => ((await u.bi.operator.get('/v1/inventory-burns')).body as { id: string; burned: { transactionHash: string } | null }[]).find((b) => b.id === proposed.body.id),
      (b) => !!b?.burned,
      minutes(5),
    );
    expect(await balances()).toMatchObject({ issuerInventory: '0', circulatingSupply: '0' });
    const minted = ((await u.bi.operator.get('/v1/mint-authorizations')).body as { trancheId: string; amount: string }[]).find((m) => m.trancheId === cancel.tranche.id)!;
    expect(BigInt(minted.amount)).toBe(0n + BigInt(award.nominal));
    expect(await nodeOf('bi').notoSupply(cancel.instance.noto)).toEqual({ total: '0', balances: {} });
    for (const outsider of ['mandiri', 'bca'] as const) expect(await nodeOf(outsider).notoSupply(cancel.instance.noto)).toEqual({ total: '0', balances: {} });
    evidence.t16b = { award, held: held.w, bi, bank, burn, minted };
  }, minutes(60));

  test('the proceeds of the distributed Tranche are swept: RD burned from bi.rd.treasury to finality, then credited to BI Monetary Operations once; T = S + I_p + R_p (AC-12.2, AC-03.4)', async () => {
    const account = async (id: string) => BigInt(await psql('bi', `SELECT balance FROM account WHERE id = '${id}'`, 'mock-rtgs-db-0'));
    const total = Object.values(awards).reduce((sum, w) => sum + BigInt(w.settlementAmount), 0n);
    const [treasuryBefore, issuerBefore] = [await rdBalance(u.bi.operator), await account('bi.monetary-operations')];
    const proposed = await u.bi.operator.post(`/v1/tranches/${series.tranche.id}/proceeds-sweeps`);
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body).toMatchObject({ amount: String(total), issuerAccount: 'bi.monetary-operations', status: 'PENDING_APPROVAL' });
    expect((await u.bi.approver.post(`/v1/proceeds-sweeps/${proposed.body.id}/approve`)).status).toBe(200);
    const sweep = await until(
      async () => ((await u.bi.operator.get('/v1/proceeds-sweeps')).body as { id: string; status: string; conversionReference: string }[]).find((w) => w.id === proposed.body.id),
      (w) => w?.status === 'SWEPT' || w?.status === 'FAILED',
      minutes(8),
    );
    expect(sweep).toMatchObject({ status: 'SWEPT' });
    expect(await rdBalance(u.bi.operator)).toBe(treasuryBefore - total);
    expect(await account('bi.monetary-operations')).toBe(issuerBefore + total);
    expect(await psql('bi', `SELECT count(*) FROM movement WHERE reference = '${sweep!.conversionReference}' AND type = 'credit'`, 'mock-rtgs-db-0')).toBe('1');

    const after = new Date().toISOString();
    const runs = async () => (await u.bi.supervisor.get('/v1/reconciliation/runs?limit=5')).body.items as { startedAt: string; failure: string | null; t: string; s: string; iP: string; rP: string; findings: { classification: string }[] }[];
    const run = (await until(runs, (rs) => rs.some((r) => r.startedAt > after), minutes(5))).find((r) => r.startedAt > after)!;
    expect(run.failure).toBeNull();
    expect(BigInt(run.t)).toBe(BigInt(run.s) + BigInt(run.iP) + BigInt(run.rP));
    expect(run.findings.filter((f) => f.classification === 'MISMATCH')).toEqual([]);
    evidence.sweep = { sweep, run };
  }, minutes(15));
});
