// S3 (spec §11.2): fail-closed around a BI outage on the devnet (#104, spec §9.6, RR-15): T17-A, T26-A (node stop) and the
// S3 path of T26-B. BI's saga deploys RD on BI's node and BI's backend keeps the lease; Bank BRI locks, prepares and
// delegates an RD leg to an atom on its own node; BI's Paladin node is then stopped (its Besu node keeps running) while
// Bank BRI executes the atom and queues a new transfer, and started again while the lease is still valid. Bank Mandiri is
// the counterparty; Bank BCA, not a party, must hold none of it. Runs under the devnet flock: it stops and restarts BI's
// node, and always starts it again.
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { id as keccakText, Interface, type InterfaceAbi } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { atomSigningIdentity } from '../src/atoms.ts';
import { besuAdapter } from '../src/besu.ts';
import { rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter, type HookGroup } from '../src/paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { leaseKeeper } from '../src/startup-barrier.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { credentials, peerEntry } from '../test/peer-stack.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, besu, deployAssetRegistry, deployLeaseGuard, fixture, nodeOf, paladinOf, runId as run, saveEvidence, sdk, startNode, stopNode } from './devnet.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';

const minutes = (n: number) => n * 60_000;
const RP_100K = 1_000_000_000n; // Rp100,000 at ledger scale 4
const MINTED = 10n * RP_100K;
const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
const briSettlement = 'bri.rd.settlement';
const toMandiri = 'mandiri.rd.settlement@mandiri';
const leaseGuardAbi = new Interface(JSON.parse(readFileSync(new URL('../contracts/LeaseGuard.json', import.meta.url), 'utf8')).abi as InterfaceAbi);
/** A revert by error name or selector, as the node reports it. */
const reverted = (error: string) => new RegExp(`${error}|${keccakText(`${error}()`).slice(2, 10)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read().catch((err: unknown) => err as T);
    if (!(value instanceof Error) && done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${value instanceof Error ? value.message : JSON.stringify(value)}`);
    await sleep(1000);
  }
}

const besuBlock = async () => Number(await besu<string>('eth_blockNumber', []));
/** The privacy group's transitions in a block range, in ledger order: the transactions in which it emitted events. */
async function groupTransitionsOf(address: string, from: number, to: number) {
  const logs = await besu<{ blockNumber: string; transactionIndex: string; transactionHash: string }[]>('eth_getLogs', [
    { address, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
  ]);
  const seen = new Map(logs.map((l) => [l.transactionHash, { block: Number(l.blockNumber), index: Number(l.transactionIndex), transactionHash: l.transactionHash }]));
  return [...seen.values()].sort((a, b) => a.block - b.block || a.index - b.index);
}

/** Besu's latest block time, in seconds. */
const besuNow = async () => Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);

/** A read of the lease guard on BI's Besu node: its result, or the error it reverted with. */
async function leaseGuardCall(to: string, fn: string, args: unknown[]): Promise<{ result: unknown[] } | { error: string; args: unknown[] }> {
  const res = await fetch(nodeOf('bi').besuUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data: leaseGuardAbi.encodeFunctionData(fn, args) }, 'latest'] }),
  });
  const body = (await res.json()) as { result?: string; error?: { message: string; data?: string } };
  if (body.result !== undefined) return { result: [...leaseGuardAbi.decodeFunctionResult(fn, body.result)] };
  const parsed = body.error?.data ? leaseGuardAbi.parseError(body.error.data) : null;
  return { error: parsed?.name ?? body.error?.message ?? 'unknown', args: parsed ? [...parsed.args].map(String) : [] };
}

/** A public contract from a BI Signing Identity, from an S3 fixture. */
async function deployPublic(from: string, file: string, name: string, data: Record<string, unknown>) {
  const { abi, bytecode } = fixture(file, name);
  const bi = paladinOf('bi');
  const id = await bi.ptx.sendTransaction({ type: sdk.TransactionType.PUBLIC, abi: abi as never, bytecode, function: '', from, data });
  const receipt = (await bi.pollForReceipt(id, 120_000)) as { success?: boolean; contractAddress?: string; failureMessage?: string } | undefined;
  if (!receipt?.success) throw new Error(`deploy ${name}: ${receipt?.failureMessage ?? 'no receipt'}`);
  return receipt.contractAddress!;
}

type Stack = Awaited<ReturnType<typeof startStack>>;
interface Barrier {
  state: string;
  transitions: { state: string; at: string; detail: Record<string, unknown> }[];
  lease: { validUntil: string | null; renewedAt: string | null };
}

describe('fail-closed around a BI outage on the devnet: lease guard and startup barrier', () => {
  const nodes = { bi: paladinAdapter(nodeOf('bi').paladinUrl), bri: paladinAdapter(nodeOf('bri').paladinUrl), bca: paladinAdapter(nodeOf('bca').paladinUrl) };
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let bi: Stack;
  let supervisor: Session;
  let leaseGuard: string;
  let factory: string;
  let instanceId: string;
  let noto: string;
  let hook: string;
  let group: HookGroup;
  let biStopped = false;
  /** What has reached Bank Mandiri, kept as the tests move RD. */
  let toMandiriTotal = 0n;
  const evidence: Record<string, unknown> = { ticket: 104, runId: run };

  const barrier = async () => (await bi.app.inject({ method: 'GET', url: '/v1/startup-barrier', cookies: supervisor.cookies })).json() as Barrier;
  const validUntil = async () => Number((await leaseGuardCall(leaseGuard, 'validUntil', []) as { result: [bigint] }).result[0]);
  /** Owner addresses of Bank BRI's and Bank Mandiri's RD settlement Wallets, lowercase as canonical supply keys them. */
  const wallet = { bri: '', mandiri: '' };
  /** Canonical Noto on BI's notary node: the owner's confirmed RD, locked states included. */
  const canonical = async (owner: string) => (await nodes.bi.notoSupply(noto)).balances[owner] ?? '0';
  const delegated = async () => (await nodes.bi.delegatedLocks(group, hook)).map((l) => l.toLowerCase());

  beforeAll(async () => {
    const registry = await deployAssetRegistry('bi', `${run}/bi-outage/asset-registry`, rdSigningIdentities.registrar);
    leaseGuard = await deployLeaseGuard(`${run}/bi-outage/lease-guard`);
    const settlementGuard = await deployPublic(rdSigningIdentities.deployment, 'SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard', { registry_: registry });
    factory = await deployPublic(rdSigningIdentities.deployment, 'RestrictedAtomFactory.sol', 'RestrictedAtomFactory', { guard_: settlementGuard });
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    const mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    bi = await startStack(
      'bi',
      {
        paladin: nodes.bi,
        besu: besuAdapter(nodeOf('bi').besuUrl),
        ipfs: ipfsAdapter(nodeOf('bi').ipfsUrl),
        mockRtgs,
        // BI's peer directory: the banks of the approved Organization configuration.
        peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))),
      },
      {
        assetRegistryAddress: registry,
        registryPollMs: 2000,
        ledgerPollMs: 1000,
        notoBaseline: await approvedNotoBaseline(),
        leaseGuardAddress: leaseGuard,
        // Renewed when the barrier reaches READY and then hourly here, so T17-A's short lease is not renewed under it.
        leaseRenewMs: minutes(60),
        leaseValidMs: minutes(60),
        reconciliationIntervalMs: minutes(60),
      },
    );
    const [operator, approver, admin] = await Promise.all([bi.signIn('bi.operator'), bi.signIn('bi.approver'), bi.signIn('bi.policy-admin')]);
    supervisor = await bi.signIn('bi.supervisor');

    const { id } = (await bi.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await bi.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await bi.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const instance = await until(
      async () => (await bi.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    ({ noto, hook, instanceId } = instance);
    group = { id: instance.steps.find((s: { step: string }) => s.step === 'create-hook-group').verification.groupId, address: instance.group };

    wallet.bri = (await nodes.bi.resolveSigningIdentity(`${briSettlement}@bri`)).toLowerCase();
    wallet.mandiri = (await nodes.bi.resolveSigningIdentity(toMandiri)).toLowerCase();
    for (const org of ['bri', 'mandiri']) {
      expect(await approvedRdPolicyChange(bi.app, admin, approver, { change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true }, minutes(2))).not.toBeNull();
    }
    // RD for Bank BRI, funded on Mock RTGS like an issuance, so BI's reconciliation stays clean: T = S.
    const key = keccakText(`${run}/bi-outage/issuance`);
    await mockRtgs.move({ reference: `${run}.bi-outage.funding`, type: 'debit', account: 'giro.bri', amount: String(MINTED) });
    await nodes.bi.sendToHook(`${run}/bi-outage/register`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      key,
      0,
      wallet.bri,
      String(MINTED),
      keccakText(`${run}/bi-outage/rtgs`),
    ]);
    await nodes.bi.mintNoto(`${run}/bi-outage/mint`, noto, rdSigningIdentities.minter, `${briSettlement}@bri`, String(MINTED), key);
    await until(() => nodes.bri.notoBalance(noto, briSettlement), (b) => b === String(MINTED));
    const ready = await until(barrier, (b) => b.state === 'READY' && b.lease.renewedAt !== null);
    evidence.setup = { leaseGuard, factory, noto, hook, instanceId, barrier: ready };
  }, minutes(20));

  afterAll(async () => {
    if (biStopped) await startNode('bi'); // the devnet is shared: BI's node always comes back
    saveEvidence('104-bi-outage', evidence);
    await bi?.stop();
    await rtgs?.stop();
  }, minutes(12));

  test('T17-A: a lease guard revert reached by PenteExternalCall before the Noto transfer reverts the whole transition on Besu', async () => {
    const amount = RP_100K;
    const mirrorBefore = await nodes.bi.hookMirror(group, hook, [wallet.bri, wallet.mandiri]);
    await nodes.bi.renewLease(`${run}/t17/short`, leaseGuard, leaseKeeper, 2);
    const lapsedAt = await validUntil();
    await until(besuNow, (now) => now >= lapsedAt, minutes(1));
    expect(await leaseGuardCall(leaseGuard, 'check', [noto, []])).toEqual({ error: 'LeaseLapsed', args: [] });

    const refused = await nodes.bri.transferNoto(`${run}/t17/transfer`, noto, briSettlement, toMandiri, String(amount), '0x').then(
      () => null,
      (err: Error) => err.message,
    );
    expect(refused).toMatch(reverted('LeaseLapsed'));
    // Nothing of the transition took effect: canonical Noto and the hook's mirror are as they were.
    expect(await canonical(wallet.bri)).toBe(String(MINTED));
    expect(await canonical(wallet.mandiri)).toBe('0');
    expect(await nodes.bi.hookMirror(group, hook, [wallet.bri, wallet.mandiri])).toEqual(mirrorBefore);

    // With the lease renewed the same transfer runs: the guard was the only thing in its way.
    await nodes.bi.renewLease(`${run}/t17/renew`, leaseGuard, leaseKeeper, 1800);
    await nodes.bri.transferNoto(`${run}/t17/transfer-renewed`, noto, briSettlement, toMandiri, String(amount), '0x');
    toMandiriTotal += amount;
    await until(() => canonical(wallet.mandiri), (b) => b === String(toMandiriTotal));
    evidence.t17a = { refused, lapsedAt };
  }, minutes(10));

  test('T26-A and T26-B (S3 path): a node stop while an atom executes and a transfer is queued; on restart with the lease still valid, the barrier holds until the callback backlog and reconciliation are done, and nothing is lost or doubled', async () => {
    const ref = `${run}-outage`;
    const atomAmount = 2n * RP_100K;
    const queuedAmount = RP_100K;
    const owners = [wallet.bri, wallet.mandiri];

    // A fully delegated leg, prepared while BI is up: Bank BRI's RD to Bank Mandiri, through an atom only Bank BRI executes.
    const { lockId } = await nodes.bri.lockNoto(`${ref}/lock`, noto, briSettlement, String(atomAmount));
    const prepared = await nodes.bri.prepareUnlock(`${ref}/prepare`, noto, briSettlement, lockId, [{ to: toMandiri, amount: String(atomAmount) }]);
    const executor = atomSigningIdentity('bri', ref);
    const executorAddress = await nodes.bri.resolveSigningIdentity(executor);
    const { atom } = await nodes.bri.createAtom(
      `${ref}/atom`,
      factory,
      executor,
      { kind: 'PRIMARY', seriesInstance: instanceId, rdInstance: instanceId, deadline: (await besuNow()) + 3600, tradeCommitment: `0x${'cd'.repeat(32)}` },
      [prepared],
      [executorAddress],
      [executorAddress],
    );
    await nodes.bri.delegateLock(`${ref}/delegate`, noto, briSettlement, lockId, atom);
    await until(delegated, (locks) => locks.includes(lockId.toLowerCase()));
    const leaseBeforeOutage = await validUntil();
    const transitionsBefore = (await barrier()).transitions.length;

    // BI's Paladin node stops; its Besu node and every bank keep running.
    stopNode('bi');
    biStopped = true;
    const stoppedAt = new Date().toISOString();
    await until(barrier, (b) => b.state === 'RECONCILIATION_PENDING', minutes(2));

    // ADR-0002: a fully delegated atom still executes without the notary.
    const executed = await nodes.bri.executeAtom(`${ref}/execute`, atom, executor);
    expect((await nodes.bri.atom(atom)).status).toBe('EXECUTED');
    expect(await nodes.bri.notoLock(noto, lockId)).toEqual({ active: false });

    // The barrier is now set on Besu by the outage itself: the mirror still holds the lock that Besu settled. The lease is
    // still valid, so a lease alone would let a queued operation through.
    const duringOutage = { now: await besuNow(), validUntil: await validUntil(), check: await leaseGuardCall(leaseGuard, 'check', [noto, [lockId]]) };
    expect(duringOutage.validUntil).toBeGreaterThan(duringOutage.now);
    expect(duringOutage.check).toEqual({ error: 'UnprocessedUnlock', args: [lockId.toLowerCase()] });

    // A new transfer Bank BRI queues on its own node while BI is down.
    const queuedKey = `${ref}/queued-transfer`;
    void nodes.bri.transferNoto(queuedKey, noto, briSettlement, toMandiri, String(queuedAmount), '0x').catch(() => undefined);
    await sleep(20_000);
    const queuedWhileDown = await nodes.bri.transaction(queuedKey);

    // BI's node returns while the lease is still valid.
    await startNode('bi');
    biStopped = false;
    const restartedAt = { iso: new Date().toISOString(), besu: await besuNow() };
    expect(restartedAt.besu).toBeLessThan(leaseBeforeOutage);

    const ready = await until(barrier, (b) => b.state === 'READY' && b.transitions.length > transitionsBefore + 3, minutes(10));
    const walk = ready.transitions.slice(transitionsBefore);
    expect(walk.map((t) => t.state).slice(-4)).toEqual(['RECONCILIATION_PENDING', 'EVENT_CATCH_UP', 'STATE_RECONCILIATION', 'READY']);
    // The callback backlog was applied once: the mirror no longer holds the lock.
    expect(await delegated()).not.toContain(lockId.toLowerCase());
    // The lease is renewed only after READY.
    const renewed = await until(barrier, (b) => b.lease.renewedAt !== null && Date.parse(b.lease.renewedAt) >= Date.parse(walk.at(-1)!.at), minutes(2));
    expect(await validUntil()).toBeGreaterThan(leaseBeforeOutage);

    // What became of the queued transfer: whatever it is, it never ran on the stale mirror.
    const queued = await until(() => nodes.bri.transaction(queuedKey), (t) => t?.status !== 'pending', minutes(8)).catch((err: Error) => ({ status: 'pending', note: err.message }));
    const queuedMoved = queued?.status === 'success' ? queuedAmount : 0n;
    // The hook group's transitions after the atom, in ledger order: the handleDelegateUnlock callback comes before the
    // queued transfer, so the transfer runs on the corrected mirror. BI's node applies the callback while it starts.
    const queuedHash = queued?.status === 'success' && 'receipt' in queued ? queued.receipt.transactionHash : null;
    const afterAtom = await groupTransitionsOf(group.address, executed.blockNumber + 1, await besuBlock());
    const queuedAt = queuedHash ? afterAtom.findIndex((t) => t.transactionHash === queuedHash) : afterAtom.length;
    expect(queuedAt).not.toBe(-1);
    const callbackBlocks = afterAtom.slice(0, queuedAt);
    expect(callbackBlocks.length).toBeGreaterThan(0);
    toMandiriTotal += atomAmount + queuedMoved;

    // No lost or doubled balance change: canonical Noto, its supply and the hook's mirror agree.
    await until(() => canonical(wallet.mandiri), (b) => b === String(toMandiriTotal));
    expect(await canonical(wallet.bri)).toBe(String(MINTED - toMandiriTotal));
    const supply = await nodes.bi.notoSupply(noto);
    expect(supply.total).toBe(String(MINTED));
    const mirror = await until(() => nodes.bi.hookMirror(group, hook, owners), (m) => owners.every((o) => m.balances[o] === supply.balances[o]));
    expect(mirror.totalSupply).toBe(String(MINTED));
    // Bank BCA, not a party, holds none of it.
    expect((await nodes.bca.notoSupply(noto)).total).toBe('0');

    evidence.t26 = {
      atom,
      lockId,
      executed: executed.transactionHash,
      stoppedAt,
      restartedAt,
      leaseBeforeOutage,
      duringOutage,
      queuedWhileDown,
      queued,
      callbackBlocks,
      barrierWalk: walk,
      leaseRenewedAt: renewed.lease.renewedAt,
      leaseValidUntilAfter: await validUntil(),
      balances: { canonical: supply.balances, mirror: mirror.balances },
    };
  }, minutes(30));
});
