// S4 (#111, spec §11.2): the RD use cases on the local four-Organization deployment, each party on its own stack and node.
// BI deploys RD through its saga (once per AssetRegistry) and every bank's backend discovers it (AC-02.6). Bank BRI and Bank
// Mandiri are issued RD from their Giro Accounts (spec §5.2), Bank BRI pays Bank Mandiri within its own limits (AC-04.2),
// and Bank Mandiri redeems RD back to its Giro Account (AC-05.1). Reconciliation then finds T = S + I_p + R_p (AC-03.4).
// Bank BCA is no party to any of it: each use case is checked from the five perspectives (AC-PRIV). Run under the exclusive
// devnet lock (`pnpm s4:smoke`).
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { instructed, minutes, psql, runId, until, users, type Users, fourOrganizations } from './api.ts';
import { saveEvidence } from './orgs.ts';
import { checkFivePerspectives, head } from './perspectives.ts';
import { ensureCalendar, ensureRd, ensureRdEligible, groupOf, issueRd, raw, rdBalance, redeemAllRd, type Instance } from './setup.ts';

const issued = { bri: BigInt(raw(7_654_321)), mandiri: BigInt(raw(3_456_789)) };
const paid = BigInt(raw(1_234_567));
const redeemed = BigInt(raw(234_567));
const rdWallets = ['bri.rd.settlement', 'mandiri.rd.settlement'];
const bankReads = ['/v1/rd/transfers?limit=100', '/v1/conversions?limit=100', '/v1/rd/balance'];

interface Run {
  startedAt: string;
  failure: string | null;
  t: string;
  s: string;
  iP: string;
  rP: string;
  findings: { scope: string; classification: string }[];
}

describe.skipIf(!fourOrganizations)('RD use cases on the four-Organization deployment: Bank BRI and Bank Mandiri, Bank BCA no party', () => {
  let u: Users;
  let rd: Instance;
  const evidence: Record<string, unknown> = { ticket: 111, runId };
  const giro = async (org: string) => BigInt(await psql('bi', `SELECT balance FROM account WHERE id = 'giro.${org}'`, 'mock-rtgs-db-0'));
  const group = () => [{ group: groupOf(rd), hook: rd.hook }];

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    rd = await ensureRd(u);
    await ensureRdEligible(u, [
      { organizationId: 'bri', wallet: 'bri.rd.settlement' },
      { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
    ]);
  }, minutes(30));
  afterAll(async () => {
    saveEvidence('111-rd', evidence);
    await redeemAllRd(u);
  }, minutes(30));

  test("every bank's backend discovered RD from AssetRegistry on its own node, with no address entered (AC-02.6)", async () => {
    for (const bank of [u.bri, u.mandiri, u.bca]) {
      const entry = ((await bank.viewer.get('/v1/asset-registry')).body.items as { seriesCode: string; noto: string; status: string }[]).find((i) => i.seriesCode === 'RD');
      expect(entry, bank.viewer.org).toMatchObject({ noto: rd.noto, status: 'ACTIVE' });
    }
    evidence.rd = { id: rd.id, instanceId: rd.instanceId, noto: rd.noto, hook: rd.hook, group: rd.group };
  });

  test('RD Issuance to Bank BRI and Bank Mandiri, each from its own Giro Account; Bank BCA sees none of it (AC-03.2, AC-PRIV)', async () => {
    const fromBlock = await head();
    const before = { bri: await giro('bri'), mandiri: await giro('mandiri'), bca: await giro('bca') };
    const requests = { bri: await issueRd(u, 'bri', issued.bri), mandiri: await issueRd(u, 'mandiri', issued.mandiri) };
    expect(await giro('bri')).toBe(before.bri - issued.bri);
    expect(await giro('mandiri')).toBe(before.mandiri - issued.mandiri);
    expect(await giro('bca')).toBe(before.bca);
    // BI records ISSUED once the mint is final on its node, which can follow the bank's own balance by a poll.
    const issuedAtBi = (cs: { requestId: string; status: string }[]) => Object.values(requests).map((id) => cs.find((c) => c.requestId === id));
    const conversions = await until(
      async () => (await u.bi.operator.get('/v1/conversions?limit=100')).body.items as { requestId: string; conversionReference: string; status: string }[],
      (cs) => issuedAtBi(cs).every((c) => c?.status === 'ISSUED'),
      minutes(3),
    );
    const refs = Object.values(requests).map((id) => conversions.find((c) => c.requestId === id)!);
    evidence.issuance = await checkFivePerspectives(
      {
        name: 'RD Issuance',
        notos: [rd.noto],
        fromBlock,
        toBlock: await head(),
        parties: ['bri', 'mandiri'],
        amounts: [issued.bri, issued.mandiri],
        wallets: rdWallets,
        groups: group(),
        references: [...Object.values(requests), ...refs.map((c) => c.conversionReference)],
        nonPartyReads: bankReads,
      },
      u.bca.viewer,
    );
  }, minutes(25));

  test("Bank BRI's backend refuses a transfer above its own counterparty limit before anything is submitted (AC-04.2)", async () => {
    const fromBlock = await head();
    const limits = (await u.bri.viewer.get('/v1/rd/transfer-limits')).body as { counterparties: { organizationId: string; limit: string; used: string }[] };
    const mandiri = limits.counterparties.find((c) => c.organizationId === 'mandiri')!;
    // One sen above what the limit leaves today (whole sen: raw units end in 00).
    const above = BigInt(mandiri.limit) - BigInt(mandiri.used) + 100n;
    const made = await u.bri.operator.post('/v1/instructions', { operation: 'rd.transfer', payload: { recipient: 'mandiri', amount: String(above) } });
    expect(made).toMatchObject({ status: 409, body: { type: expect.stringContaining('counterparty-limit-exceeded') } });
    // A bank it does not list as a counterparty is refused too (BI is not a counterparty of an RD transfer).
    expect((await u.bri.operator.post('/v1/instructions', { operation: 'rd.transfer', payload: { recipient: 'bi', amount: '10000' } })).status).toBe(409);
    // Nothing reached Bank BRI's node: no RD transfer of it in the meantime.
    const transfers = (await u.bri.viewer.get('/v1/rd/transfers?limit=100')).body.items as { amount: string }[];
    expect(transfers.some((t) => t.amount === String(above))).toBe(false);
    evidence.limits = { limits, refused: made.body, fromBlock };
  });

  test('Bank BRI pays Bank Mandiri; Bank Mandiri sees it on its own node; the public data is a commitment only; Bank BCA sees none of it (AC-04.2, AC-PRIV)', async () => {
    const fromBlock = await head();
    const before = { bri: await rdBalance(u.bri.viewer), mandiri: await rdBalance(u.mandiri.viewer) };
    const { id } = await instructed(u.bri.operator, u.bri.approver, 'rd.transfer', { recipient: 'mandiri', amount: String(paid) });
    const transfers = async (viewer: typeof u.bri.viewer) => (await viewer.get('/v1/rd/transfers?limit=100')).body.items as { id: string; direction: string; amount: string; status: string; ledger: { transactionHash: string } | null }[];
    const settled = (await until(() => transfers(u.bri.viewer), (ts) => ['SETTLED', 'FAILED'].includes(ts.find((t) => t.id === id)?.status ?? ''), minutes(5))).find((t) => t.id === id)!;
    expect(settled).toMatchObject({ status: 'SETTLED', amount: String(paid) });
    const incoming = (await until(() => transfers(u.mandiri.viewer), (ts) => ts.some((t) => t.ledger?.transactionHash === settled.ledger!.transactionHash))).find(
      (t) => t.ledger?.transactionHash === settled.ledger!.transactionHash,
    );
    expect(incoming).toMatchObject({ direction: 'INCOMING', amount: String(paid), status: 'SETTLED' });
    expect(await rdBalance(u.bri.viewer)).toBe(before.bri - paid);
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.mandiri + paid, minutes(2))).toBe(before.mandiri + paid);

    // BI as notary, through its application: the BI Supervisor sees both parties and the amount.
    const view = await until(
      async () => (await u.bi.supervisor.get('/v1/supervision/ledger')).body as { movements: { transactionHash: string; from: { organizationId: string }; to: { organizationId: string }; amount: string }[] },
      (v) => v.movements?.some((m) => m.transactionHash === settled.ledger!.transactionHash),
      minutes(3),
    );
    expect(view.movements.find((m) => m.transactionHash === settled.ledger!.transactionHash)).toMatchObject({ from: { organizationId: 'bri' }, to: { organizationId: 'mandiri' }, amount: String(paid) });
    // A BI Operator sees only BI's own business.
    expect((await u.bi.operator.get('/v1/supervision/ledger')).status).toBe(403);

    evidence.transfer = {
      settled,
      incoming,
      perspectives: await checkFivePerspectives(
        { name: 'RD transfer', notos: [rd.noto], fromBlock, toBlock: await head(), parties: ['bri', 'mandiri'], amounts: [paid], wallets: rdWallets, groups: group(), references: [id, settled.ledger!.transactionHash], nonPartyReads: bankReads },
        u.bca.viewer,
      ),
    };
  }, minutes(15));

  test("a transfer above Bank BRI's balance waits in the queue, seen by BI and by no other bank, and is paid once Bank BRI has the RD (ADR-0025, AC-PRIV)", async () => {
    const fromBlock = await head();
    const short = BigInt(raw(1_111));
    const before = { bri: await rdBalance(u.bri.viewer), mandiri: await rdBalance(u.mandiri.viewer) };
    const amount = before.bri + short;
    const { id } = await instructed(u.bri.operator, u.bri.approver, 'rd.transfer', { recipient: 'mandiri', amount: String(amount) });
    const own = async () => ((await u.bri.viewer.get('/v1/rd/transfers?status=QUEUED&limit=100')).body.items as { id: string; failure: string }[]).find((t) => t.id === id);
    const atBi = async () => ((await u.bi.operator.get('/v1/rd/queue')).body as { transferId: string; payer: string; status: string; reason: string | null; transactionHash: string | null }[]).find((t) => t.transferId === id);
    const waiting = await until(atBi, (t) => t?.status === 'WAITING' && t.reason !== null, minutes(5));
    expect(waiting).toMatchObject({ payer: 'bri', reason: 'Not enough RD' });
    expect(await own()).toMatchObject({ failure: 'Not enough RD' });
    expect((await u.mandiri.viewer.get('/v1/rd/queue')).status).toBe(404);

    // Cancelled by its own bank, it never moves RD; a new one waits until the RD is there.
    await instructed(u.bri.operator, u.bri.approver, 'rd.transfer.cancel', { transferId: id, reason: 'Once more' });
    await until(atBi, (t) => t?.status === 'CANCELLED', minutes(5));
    const again = await instructed(u.bri.operator, u.bri.approver, 'rd.transfer', { recipient: 'mandiri', amount: String(amount), urgent: true });
    const queued = async () => ((await u.bi.operator.get('/v1/rd/queue')).body as { transferId: string; status: string; transactionHash: string | null }[]).find((t) => t.transferId === again.id);
    await until(queued, (t) => t?.status === 'WAITING', minutes(5));
    await instructed(u.bri.operator, u.bri.approver, 'rd.issuance', { amount: String(short) });
    const paidAt = await until(queued, (t) => t?.status === 'SETTLED', minutes(10));
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.mandiri + amount, minutes(2))).toBe(before.mandiri + amount);
    expect(await rdBalance(u.bri.viewer)).toBe(0n);
    evidence.queue = {
      waiting,
      paidAt,
      perspectives: await checkFivePerspectives(
        { name: 'RD transfer from the queue', notos: [rd.noto], fromBlock, toBlock: await head(), parties: ['bri', 'mandiri'], amounts: [amount], wallets: rdWallets, groups: group(), references: [again.id, paidAt!.transactionHash!], nonPartyReads: bankReads },
        u.bca.viewer,
      ),
    };
  }, minutes(30));

  test('Bank Mandiri redeems RD: its own burn-lock delegated to bi.rd.redemption, burned by BI, one Giro credit; Bank BCA sees none of it (AC-05.1, AC-PRIV)', async () => {
    const fromBlock = await head();
    const [giroBefore, balanceBefore] = [await giro('mandiri'), await rdBalance(u.mandiri.viewer)];
    const { id } = await instructed(u.mandiri.operator, u.mandiri.approver, 'rd.redemption', { amount: String(redeemed) });
    const atBi = async () => ((await u.bi.operator.get('/v1/conversions?limit=100')).body.items as { requestId: string; status: string; conversionReference: string; history: { status: string }[]; ledger: { transactionHash: string } }[]).find((c) => c.requestId === id);
    const done = await until(atBi, (c) => ['REDEEMED', 'REJECTED', 'CANCELLED'].includes(c?.status ?? ''), minutes(10));
    expect(done).toMatchObject({ status: 'REDEEMED' });
    expect(done!.history.map((h) => h.status)).toEqual(['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED']);
    // Exactly one Giro credit, on the canonical burn.
    expect(await giro('mandiri')).toBe(giroBefore + redeemed);
    const credits = await psql('bi', `SELECT count(*) FROM movement WHERE reference = '${done!.conversionReference}' AND type = 'credit'`, 'mock-rtgs-db-0');
    expect(credits).toBe('1');
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === balanceBefore - redeemed, minutes(2))).toBe(balanceBefore - redeemed);
    evidence.redemption = {
      done,
      credits,
      perspectives: await checkFivePerspectives(
        { name: 'RD Redemption', notos: [rd.noto], fromBlock, toBlock: await head(), parties: ['mandiri'], amounts: [redeemed], wallets: ['mandiri.rd.settlement'], groups: group(), references: [id, done!.conversionReference], nonPartyReads: bankReads },
        u.bca.viewer,
      ),
    };
  }, minutes(15));

  test('reconciliation after every RD use case finds T = S + I_p + R_p and no mismatch (AC-03.4, AC-14.1)', async () => {
    const after = new Date().toISOString();
    const runs = async () => (await u.bi.supervisor.get('/v1/reconciliation/runs?limit=5')).body.items as Run[];
    const run = (await until(runs, (rs) => rs.some((r) => r.startedAt > after), minutes(5))).find((r) => r.startedAt > after)!;
    expect(run.failure).toBeNull();
    expect(BigInt(run.t)).toBe(BigInt(run.s) + BigInt(run.iP) + BigInt(run.rP));
    expect(run.findings.filter((f) => f.classification === 'MISMATCH')).toEqual([]);
    evidence.reconciliation = run;
  }, minutes(6));
});
