// S3 (spec §11.2): RD Redemption between BI and Bank BRI on the devnet (#84, spec §5.4, FR-05, AC-05.1, T13-A and T13-B at
// S3). Both backends talk to their own real Paladin node and to each other over mTLS; BI reaches the real Mock RTGS
// service. Bank BRI burn-locks its own RD on its node and delegates the lock to bi.rd.redemption; BI burns it on its node
// and credits the Giro Account only on the canonical burn. Bank Mandiri's node is no party and holds nothing of it.
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { instanceNotary, rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter, type HookGroup, type HookMethod } from '../src/paladin.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployAssetRegistry, deployLeaseGuard, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};

interface Run {
  startedAt: string;
  t: string;
  s: string;
  iP: string;
  rP: string;
  failure: string | null;
  findings: { scope: string; subject: string | null; class: string; detail: Record<string, string> }[];
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('RD Redemption between BI and Bank BRI on the devnet', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const biPaladin = paladinAdapter(bi.paladinUrl);
  const briPaladin = paladinAdapter(bri.paladinUrl);
  const mandiri = paladinAdapter(nodeOf('mandiri').paladinUrl);
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let mockRtgs: MockRtgsAdapter;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let biOperator: Session;
  let briOperator: Session;
  let briApprover: Session;
  let supervisor: Session;
  let noto: string;
  let hook: string;
  let group: HookGroup;
  let notary: string;
  /** While set, BI's saga cannot send its burn: each try fails before it reaches the node. */
  const held = { burn: false };

  beforeAll(async () => {
    const registry = await deployAssetRegistry('bi', `${run}/redemption/asset-registry`, rdSigningIdentities.registrar);
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    const polling = { assetRegistryAddress: registry, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack] = await Promise.all([
      startPeerStack(
        'bi',
        biCreds,
        {
          paladin: { ...biPaladin, spendLock: (...args) => (held.burn ? Promise.reject(new Error('no receipt within 120s (held by the test)')) : biPaladin.spendLock(...args)) },
          besu: besuAdapter(bi.besuUrl),
          ipfs: ipfsAdapter(bi.ipfsUrl),
          mockRtgs,
        },
        { ...polling, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/redemption/lease-guard`), reconciliationIntervalMs: 5000 },
      ),
      startPeerStack('bank', briCreds, { paladin: briPaladin }, polling),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url)]);
    await briStack.reloadPeers([peerEntry(biCreds, biStack.url)]);
    [biOperator, briOperator, briApprover, supervisor] = await Promise.all([
      biStack.stack.signIn('bi.operator'),
      briStack.stack.signIn('bank.operator'),
      briStack.stack.signIn('bank.approver'),
      biStack.stack.signIn('bi.supervisor'),
    ]);
    const biApprover = await biStack.stack.signIn('bi.approver');

    const { id } = (await biStack.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...biOperator, payload: { terms: rdTerms } })).json();
    await biStack.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...biOperator });
    await biStack.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...biApprover });
    const instance = await until(
      async () => (await biStack.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    noto = instance.noto;
    hook = instance.hook;
    notary = instanceNotary('RD', instance.id);
    const { rows } = await biStack.stack.pool.query<{ id: string }>(
      `SELECT verification->>'groupId' AS id FROM deployment_step WHERE asset_instance_id = $1 AND step = 'create-hook-group'`,
      [id],
    );
    group = { id: rows[0]!.id, address: instance.group };
    await until(
      async () => (await briStack.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: briOperator.cookies })).json().items,
      (items: { status: string }[]) => items?.some((i) => i.status === 'ACTIVE'),
      minutes(2),
    );

    // RD to redeem from: an RD Issuance of Rp1,000,000.
    const issuance = await request('rd.issuance', '10000000000');
    await until(() => atBi(issuance), (c) => c?.status === 'ISSUED', minutes(5));
    await until(balance, (b) => b === 10_000_000_000n, minutes(2));
  }, minutes(20));
  afterAll(async () => {
    clock.offsetMs = 0;
    await Promise.all([biStack?.stop(), briStack?.stop()]);
    await rtgs?.stop();
  });

  /** A Bank Operator requests and a Bank Approver approves; the bank's message reaches BI. Returns the requestId. */
  async function request(operation: 'rd.issuance' | 'rd.redemption', amount: string) {
    const made = await briStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation, payload: { amount } } });
    expect(made.statusCode).toBe(201);
    expect((await briStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover })).statusCode).toBe(200);
    await briStack.deliver();
    await biStack.process();
    return made.json().id as string;
  }
  /** Business Messages both ways. */
  async function exchange() {
    await Promise.all([biStack.deliver(), briStack.deliver()]);
    await Promise.all([biStack.process(), briStack.process()]);
  }
  const listed = async (stack: typeof biStack, session: Session, requestId: string) =>
    (await stack.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=100', cookies: session.cookies })).json().items.find((c: { requestId: string }) => c.requestId === requestId);
  const atBi = async (requestId: string) => {
    await exchange();
    return listed(biStack, biOperator, requestId);
  };
  const atBri = async (requestId: string) => {
    await exchange();
    return listed(briStack, briOperator, requestId);
  };
  const balance = async () => BigInt((await briStack.stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: briOperator.cookies })).json().balance);
  const giro = async () => BigInt((await mockRtgs.accounts()).find((a) => a.id === 'giro.bri')!.balance);
  const mirror = async () => BigInt((await biPaladin.hookMirror(group, hook, [])).totalSupply);
  const supply = async () => BigInt((await biPaladin.notoSupply(noto)).total);
  const runs = async () => (await biStack.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=5', cookies: supervisor.cookies })).json().items as Run[];
  const nextRun = async (done: (r: Run) => boolean = () => true) => {
    const after = new Date().toISOString();
    return (await until(runs, (rs) => rs.some((r) => r.startedAt > after && done(r)), minutes(3))).find((r) => r.startedAt > after && done(r))!;
  };

  test("Bank BRI burn-locks its own RD and delegates it to bi.rd.redemption; BI burns on its node, the mirror drops balance and supply, and one Giro credit follows (T13-A at S3, AC-05.1)", async () => {
    const amount = '4000000000'; // Rp400,000
    const [giroBefore, balanceBefore, mirrorBefore, supplyBefore] = [await giro(), await balance(), await mirror(), await supply()];
    const requestId = await request('rd.redemption', amount);

    const redeemed = await until(() => atBi(requestId), (c) => ['REDEEMED', 'REJECTED', 'CANCELLED'].includes(c?.status), minutes(8));
    expect(redeemed).toMatchObject({ status: 'REDEEMED', conversionType: 'REDEMPTION', wallet: 'bri.rd.settlement', amount, failure: null, attempt: { status: 'SETTLED' } });
    expect(redeemed.history.map((h: { status: string }) => h.status)).toEqual(['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED']);

    // The canonical burn: LockSpent by bi.rd.redemption in a confirmed block, on BI's node.
    const delegate = (await biPaladin.resolveSigningIdentity(rdSigningIdentities.redemption)).toLowerCase();
    const ends = await biPaladin.notoLockEvents(noto, 0);
    const burn = ends.find((e) => e.transactionHash === redeemed.ledger.transactionHash);
    expect(burn).toMatchObject({ outcome: 'spent', spender: delegate });
    expect(Number(await paladinOf('bi').bidx.getConfirmedBlockHeight())).toBeGreaterThanOrEqual(redeemed.ledger.blockNumber);

    expect(await mockRtgs.find('credit', redeemed.conversionReference)).toMatchObject({ account: 'giro.bri', amount });
    expect(await giro()).toBe(giroBefore + BigInt(amount));
    expect(await until(balance, (b) => b === balanceBefore - BigInt(amount), minutes(2))).toBe(balanceBefore - BigInt(amount));
    expect(await supply()).toBe(supplyBefore - BigInt(amount));
    // The mirror callback is the Noto domain's follow-up transaction after the burn: it lands on its own time.
    expect(await until(mirror, (m) => m === mirrorBefore - BigInt(amount), minutes(2))).toBe(mirrorBefore - BigInt(amount));

    const bank = await until(() => atBri(requestId), (c) => c?.status === 'REDEEMED', minutes(2));
    expect(bank).toMatchObject({ conversionReference: redeemed.conversionReference, ledger: redeemed.ledger, attempt: { status: 'SETTLED' } });
    // Bank Mandiri's node is no party: it holds no RD state at all.
    expect(await mandiri.notoSupply(noto)).toEqual({ total: '0', balances: {} });

    const clean = await nextRun();
    expect(BigInt(clean.t)).toBe(BigInt(clean.s) + BigInt(clean.iP) + BigInt(clean.rP));
    expect(clean.findings).toEqual([]);
    saveEvidence('84-t13-a-redemption', { runId: run, noto, requestId, conversionReference: redeemed.conversionReference, burn, history: redeemed.history, run: clean });
  }, minutes(15));

  test('a final burn whose mirror callback failed is credited once, and reconciliation detects the stale mirror (T13-B at S3)', async () => {
    const amount = '1000000000';
    held.burn = true;
    const requestId = await request('rd.redemption', amount);
    const delegated = await until(() => atBi(requestId), (c) => c?.status === 'DELEGATED' && c.attempt?.status === 'UNKNOWN', minutes(5));
    const lockId = (await biStack.stack.pool.query<{ lock_id: string }>(`SELECT burn_lock->>'lockId' AS lock_id FROM conversion WHERE id = $1`, [delegated.id])).rows[0]!.lock_id;
    const [supplyBefore, mirrorBefore, giroBefore] = [await supply(), await mirror(), await giro()];

    // Forced callback failure: a forged return of the lock from the notary settles it in the hook before the burn, so the
    // real burn's handleDelegateUnlock finds no lock and reverts. The burn itself stays final.
    const owner = await biPaladin.resolveSigningIdentity('bri.rd.settlement@bri');
    const delegate = await biPaladin.resolveSigningIdentity(rdSigningIdentities.redemption);
    await biPaladin.sendToHook(`${run}/t13b/forged-callback`, group, hook, notary, 'handleDelegateUnlock' as HookMethod, [
      delegate,
      lockId,
      [{ to: owner, amount }],
      '0x',
    ]);
    held.burn = false;

    const redeemed = await until(() => atBi(requestId), (c) => c?.status === 'REDEEMED', minutes(8));
    expect(await giro()).toBe(giroBefore + BigInt(amount)); // exactly one credit
    expect(await supply()).toBe(supplyBefore - BigInt(amount));
    expect(await mirror()).toBe(mirrorBefore); // the callback failed: the mirror still counts the burned RD

    // Within the conversion settlement time limit the stale mirror is explained by the recent burn; past it, a mismatch.
    expect((await nextRun((r) => r.findings.some((f) => f.scope === 'RD_MIRROR'))).findings).toContainEqual(expect.objectContaining({ scope: 'RD_MIRROR', class: 'UNKNOWN' }));
    clock.offsetMs = minutes(16);
    const found = await nextRun((r) => r.findings.some((f) => f.scope === 'RD_MIRROR' && f.class === 'MISMATCH'));
    const stale = found.findings.find((f) => f.scope === 'RD_MIRROR')!;
    expect(BigInt(stale.detail.mirror!) - BigInt(stale.detail.canonical!)).toBe(BigInt(amount));
    saveEvidence('84-t13-b-mirror-callback-failure', { runId: run, noto, requestId, lockId, conversionReference: redeemed.conversionReference, ledger: redeemed.ledger, found });
  }, minutes(15));
});
