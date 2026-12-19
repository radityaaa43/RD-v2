// S4 (#111, spec §11.2, §9.6, §9.9): recovery forced on the local four-Organization deployment by killing a backend while its
// work is in flight (spec §11.1 (4)), each Organization on its own stack and node; Bank BCA is no party.
//   T26-B (S4 path): BI's backend is killed with an RD Issuance and an RD Redemption queued; on restart its startup barrier
//     holds until reconciliation, then the backlog applies with no lost or doubled balance change.
//   T28 (S4 path): Bank BRI's backend is killed once its RD transfer is on its node and before it recorded the outcome; on
//     restart the transfer is never sent again under a new key and settles once, from canonical state.
//   T29 (S4 database part): BI's backend stops, its application database loses its RD Noto event projection, and it
//     restarts on that database: the projection rebuilds from canonical Noto and nothing is credited twice. The Pente mirror
//     out of sync with Noto (a failed hook callback) is the S3 path of #105, not forced on this shared deployment.
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { hostNodes, instructed, minutes, psql, runId, until, users, type Users, fourOrganizations } from './api.ts';
import { kubectl, namespaceOf, saveEvidence, type Org } from './orgs.ts';
import { ensureCalendar, ensureRd, ensureRdEligible, issueRd, raw, rdBalance, redeemAllRd } from './setup.ts';

// CommonJS: see src/paladin.ts.
const sdk = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;

const backendPods = (org: Org) =>
  kubectl(namespaceOf(org), 'get', 'pod', '-l', 'app.kubernetes.io/name=backend', '-o', 'jsonpath={range .items[*]}{.metadata.name} {.status.containerStatuses[0].ready}{"\\n"}{end}');
/** BI's startup barrier transitions since `at`, from its application database. */
const barrierSince = async (at: Date) =>
  JSON.parse((await psql('bi', `SELECT coalesce(json_agg(state ORDER BY id), '[]') FROM startup_barrier_transition WHERE created_at > '${at.toISOString()}'`)) || '[]') as string[];

/** Kills an Organization's backend pod at once (no graceful shutdown) and waits for its replacement to be ready. */
async function killBackend(org: Org) {
  const ns = namespaceOf(org);
  const before = (await kubectl(ns, 'get', 'pod', '-l', 'app.kubernetes.io/name=backend', '-o', 'jsonpath={.items[0].metadata.name}')).trim();
  await kubectl(ns, 'delete', 'pod', before, '--grace-period=0', '--force', '--wait=false');
  await until(async () => (await backendPods(org)).trim(), (pods) => pods.split('\n').some((p) => !p.startsWith(before) && p.endsWith(' true')), minutes(5));
  return before;
}

interface Conversion {
  requestId: string;
  status: string;
  conversionReference: string | null;
}

describe.skipIf(!fourOrganizations)('recovery on the four-Organization deployment, forced by killing a backend with work in flight', () => {
  let u: Users;
  const evidence: Record<string, unknown> = { ticket: 111, runId };

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    await ensureRd(u);
    await ensureRdEligible(u, [
      { organizationId: 'bri', wallet: 'bri.rd.settlement' },
      { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
    ]);
    if ((await rdBalance(u.bri.viewer)) < BigInt(raw(1_000_000))) await issueRd(u, 'bri', BigInt(raw(1_000_000)));
  }, minutes(30));
  afterAll(() => redeemAllRd(u), minutes(30));

  test("T26-B (S4 path): BI's backend killed with an Issuance and a Redemption queued; on restart the startup barrier holds until reconciliation, then each applies once", async () => {
    const issued = BigInt(raw(345_678));
    const redeemed = BigInt(raw(45_678));
    const giro = async (org: string) => BigInt(await psql('bi', `SELECT balance FROM account WHERE id = 'giro.${org}'`, 'mock-rtgs-db-0'));
    const before = { mandiri: await rdBalance(u.mandiri.viewer), bri: await rdBalance(u.bri.viewer), giroMandiri: await giro('mandiri'), giroBri: await giro('bri') };
    const issuance = (await instructed(u.mandiri.operator, u.mandiri.approver, 'rd.issuance', { amount: String(issued) })).id;
    const redemption = (await instructed(u.bri.operator, u.bri.approver, 'rd.redemption', { amount: String(redeemed) })).id;
    const killedAt = new Date();
    const killed = await killBackend('bi');

    // The new BI backend's barrier: RECONCILIATION_PENDING on start, READY only after its post-restart reconciliation.
    const barrier = await until(() => barrierSince(killedAt), (states) => states.includes('READY'), minutes(10));
    const atBi = async (id: string) => ((await u.bi.operator.get('/v1/conversions?limit=100')).body.items as Conversion[]).find((c) => c.requestId === id);
    const done = { issuance: await until(() => atBi(issuance), (c) => ['ISSUED', 'FAILED', 'REJECTED'].includes(c?.status ?? ''), minutes(10)), redemption: await until(() => atBi(redemption), (c) => ['REDEEMED', 'REJECTED', 'CANCELLED'].includes(c?.status ?? ''), minutes(10)) };
    expect(barrier[0]).toBe('RECONCILIATION_PENDING');
    expect(barrier.at(-1)).toBe('READY');
    expect(done.issuance).toMatchObject({ status: 'ISSUED' });
    expect(done.redemption).toMatchObject({ status: 'REDEEMED' });
    // No lost and no doubled change: exactly the amounts, once, on each bank's own node and in Mock RTGS.
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.mandiri + issued, minutes(3))).toBe(before.mandiri + issued);
    expect(await until(() => rdBalance(u.bri.viewer), (b) => b === before.bri - redeemed, minutes(3))).toBe(before.bri - redeemed);
    expect(await giro('mandiri')).toBe(before.giroMandiri - issued);
    expect(await giro('bri')).toBe(before.giroBri + redeemed);
    for (const [ref, type] of [[done.issuance!.conversionReference, 'debit'], [done.redemption!.conversionReference, 'credit']] as const) {
      expect(await psql('bi', `SELECT count(*) FROM movement WHERE reference = '${ref}' AND type = '${type}'`, 'mock-rtgs-db-0')).toBe('1');
    }
    evidence.t26b = { killed, killedAt, barrier, done };
  }, minutes(30));

  test("T28 (S4 path): Bank BRI's backend killed once its RD transfer is on its node; on restart it is never sent under a new key and settles once", async () => {
    const amount = BigInt(raw(23_456));
    const before = { bri: await rdBalance(u.bri.viewer), mandiri: await rdBalance(u.mandiri.viewer) };
    const bri = new sdk.default({ url: hostNodes('bri').paladin, onError: () => {} });
    const onNode = async (id: string) =>
      ((await bri.ptx.queryTransactions({ limit: 200, sort: ['created DESC'] } as never)) as { id: string; idempotencyKey?: string }[]).filter((t) => t.idempotencyKey?.includes(id));
    const { id } = await instructed(u.bri.operator, u.bri.approver, 'rd.transfer', { recipient: 'mandiri', amount: String(amount) });
    const submitted = await until(() => onNode(id), (txs) => txs.length > 0, minutes(3), 100);
    const killing = killBackend('bri');
    const atKill = await psql('bri', `SELECT status FROM settlement_attempt WHERE business_reference LIKE '%${id}%' ORDER BY created_at DESC LIMIT 1`);
    const killed = await killing;

    const transfer = await until(
      async () => ((await u.bri.viewer.get('/v1/rd/transfers?limit=100')).body.items as { id: string; status: string; ledger: { transactionHash: string } | null }[]).find((t) => t.id === id),
      (t) => ['SETTLED', 'FAILED'].includes(t?.status ?? ''),
      minutes(10),
    );
    expect(transfer).toMatchObject({ status: 'SETTLED' });
    // One transaction under one key on Bank BRI's node: the restarted backend asked the node, it never sent again.
    const all = await onNode(id);
    expect(all.map((t) => t.idempotencyKey)).toEqual(submitted.map((t) => t.idempotencyKey));
    expect(await until(() => rdBalance(u.bri.viewer), (v) => v === before.bri - amount, minutes(3))).toBe(before.bri - amount);
    expect(await until(() => rdBalance(u.mandiri.viewer), (b) => b === before.mandiri + amount, minutes(3))).toBe(before.mandiri + amount);
    evidence.t28 = { killed, attemptAtKill: atKill, submitted, transactions: all, transfer };
  }, minutes(20));

  test("T29 (S4 database part): BI's backend restarts on an application database that lost its RD Noto event projection; the projection rebuilds from canonical Noto and nothing is credited twice", async () => {
    const rd = await ensureRd(u);
    const listener = `noto-transfer:${rd.noto.toLowerCase()}`;
    const events = () => psql('bi', `SELECT coalesce(json_agg(json_build_array(transaction_hash, log_index) ORDER BY transaction_hash, log_index), '[]') FROM ledger_event WHERE listener = '${listener}'`);
    const movements = () => psql('bi', 'SELECT count(*) FROM movement', 'mock-rtgs-db-0');
    const ns = namespaceOf('bi');
    await kubectl(ns, 'scale', 'deployment/backend', '--replicas=0');
    let stoppedAt: Date;
    let before: { events: string; movements: string; count: string };
    try {
      await until(async () => (await backendPods('bi')).trim(), (pods) => pods === '', minutes(3));
      stoppedAt = new Date();
      before = { events: await events(), movements: await movements(), count: await psql('bi', `SELECT count(*) FROM ledger_event WHERE listener = '${listener}'`) };
      await psql('bi', `BEGIN; DELETE FROM ledger_event WHERE listener = '${listener}'; DELETE FROM ledger_checkpoint WHERE listener = '${listener}'; COMMIT;`);
      expect(await psql('bi', `SELECT count(*) FROM ledger_event WHERE listener = '${listener}'`)).toBe('0');
    } finally {
      await kubectl(ns, 'scale', 'deployment/backend', '--replicas=1');
    }
    await until(async () => (await backendPods('bi')).trim(), (pods) => pods.endsWith(' true'), minutes(5));
    expect(await until(events, (e) => e === before!.events, minutes(10))).toBe(before!.events);
    const barrier = await until(() => barrierSince(stoppedAt!), (states) => states.includes('READY'), minutes(10));
    expect(barrier[0]).toBe('RECONCILIATION_PENDING');
    // No Giro Account credited or debited again by the rebuild.
    expect(await movements()).toBe(before!.movements);
    evidence.t29 = { listener, events: Number(before!.count), barrier };
    saveEvidence('111-recovery', evidence);
  }, minutes(30));
});
