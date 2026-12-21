// S3 (spec §11.2): the Noto lock lifecycle every DvP leg uses (§5.0) and per-atom Signing Identities (§8.6), through the
// Paladin adapter, between two banks on the devnet (#87): SRBI from Bank Mandiri's DFABI Holding Wallet to Bank BRI's
// against RD from Bank BRI's RD Settlement Wallet to Bank Mandiri's. BI's node is only the notary of both tokens.
// Every Paladin call goes through an RPC trace, which T32-A inspects at the end.
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { atomSigningIdentity, verifyAtom } from '../src/atoms.ts';
import { besuAdapter } from '../src/besu.ts';
import { lockPurposes, paladinAdapter, type PaladinAdapter, type PreparedLock } from '../src/paladin.ts';
import { acceptedBy, besu, type LedgerInstance, nodeOf, rpcTrace, runId, saveEvidence } from './devnet.ts';
import { DENOMINATION, deploySettlementFixture, RD_MINTED, SRBI_ISSUED } from './settlement-fixture.ts';

const minutes = (n: number) => n * 60_000;
const NOMINAL = 2n * DENOMINATION;
const PRICE = 19_800_000_000n; // the RD settlement amount of one trade here
const mandiriHolding = 'mandiri.dfabi.holding';
const briSettlement = 'bri.rd.settlement';

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = minutes(2)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('Noto lock lifecycle and per-atom Signing Identities between Bank Mandiri and Bank BRI', () => {
  let traces: Awaited<ReturnType<typeof rpcTrace>>[];
  let bi: PaladinAdapter;
  let bri: PaladinAdapter;
  let mandiri: PaladinAdapter;
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  const evidence: Record<string, unknown> = { ticket: 87, runId };
  /** The expected free SRBI of Bank Mandiri and RD of Bank BRI, kept as the tests move them. */
  let mandiriSrbi = SRBI_ISSUED;
  let briRd = RD_MINTED;

  beforeAll(async () => {
    traces = await Promise.all(['bi', 'bri', 'mandiri'].map((org) => rpcTrace(nodeOf(org).paladinUrl)));
    [bi, bri, mandiri] = traces.map((trace) => paladinAdapter(trace.url)) as [PaladinAdapter, PaladinAdapter, PaladinAdapter];
    f = await deploySettlementFixture({ bi, bri, mandiri }, 'mandiri');
    evidence.fixture = { ...f.contracts, rd: f.rd.noto, srbi: f.srbi.noto };
  }, minutes(25));

  afterAll(async () => {
    saveEvidence('87-lock-lifecycle', evidence);
    await f?.biStack.stop();
    await Promise.all(traces?.map((t) => t.close()) ?? []);
  });

  /** Bank Mandiri locks SRBI with its spend prepared to Bank BRI (spec §5.0 steps 1 and 2). */
  const srbiLeg = (key: string) =>
    mandiri.createTransferLock(key, f.srbi.noto, mandiriHolding, [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }], lockPurposes.DVP);
  /** Both legs: Bank Mandiri's SRBI, and Bank BRI's RD to Bank Mandiri. */
  const prepareLegs = async (ref: string) => ({
    srbi: await srbiLeg(`${ref}/srbi/lock`),
    rd: await bri.createTransferLock(`${ref}/rd/lock`, f.rd.noto, briSettlement, [{ to: 'mandiri.rd.settlement@mandiri', amount: PRICE.toString() }], (await acceptedBy(mandiri, f.rd.noto, PRICE.toString())).data),
  });

  /** Each Organization's per-atom Signing Identity, resolved on its own node; the seller creates the atom with its own. */
  async function createAtom(ref: string, legs: PreparedLock[], deadlineSeconds = 3600, key = `${ref}/atom`) {
    const names = { mandiri: atomSigningIdentity('mandiri', ref), bri: atomSigningIdentity('bri', ref) };
    const ids = { mandiri: await mandiri.resolveSigningIdentity(names.mandiri), bri: await bri.resolveSigningIdentity(names.bri) };
    const now = Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);
    const settlement = {
      kind: 'SECONDARY' as const,
      seriesInstance: f.srbi.instanceId,
      rdInstance: f.rd.instanceId,
      deadline: now + deadlineSeconds,
      tradeCommitment: `0x${'ab'.repeat(32)}`,
    };
    const { atom, receipt } = await mandiri.createAtom(key, f.contracts.atomFactoryAddress, names.mandiri, settlement, legs, [ids.mandiri, ids.bri], [ids.mandiri, ids.bri]);
    // What every verifier checks besides its legs (spec §5.0): the factory deployed it, and it calls the guard first.
    const deployed = { factory: f.contracts.atomFactoryAddress, deployment: receipt.transactionHash, settlement: { ...settlement, guard: f.contracts.settlementGuardAddress } };
    return { atom, names, ids, deadline: now + deadlineSeconds, deployed };
  }

  /** The hook has applied the end of the lock: its mirror holds it no more. */
  const unlocked = (inst: LedgerInstance, lockId: string) => until(() => bi.hookLock(inst.group, inst.hook, lockId), (lock) => lock === null);
  const balance = (adapter: PaladinAdapter, noto: string, owner: string, expected: bigint) =>
    until(() => adapter.notoBalance(noto, owner), (b) => b === expected.toString());

  test('lock → prepareUnlock → delegateLock → spendLock settles both legs; Bank BRI verifies the prepared outputs addressed to it before delegating (T15, T24)', async () => {
    const ref = `${runId}-a`;
    const legs = await prepareLegs(ref);
    const { atom, names, ids, deployed } = await createAtom(ref, [legs.srbi, legs.rd]);

    // T15: Bank BRI checks, on its own nodes, the outputs the atom's SRBI leg creates and that its own RD leg and release
    // are exactly what it prepared; Bank Mandiri checks the RD leg the same way. Both read the atom's code on Besu.
    const [mandiriBesu, briBesu] = [besuAdapter(nodeOf('mandiri').besuUrl), besuAdapter(nodeOf('bri').besuUrl)];
    const briView = { receive: [{ noto: f.srbi.noto, owner: f.wallets.briHolding, amount: NOMINAL.toString() }], give: [legs.rd], identity: ids.bri, ...deployed };
    expect(await verifyAtom(bri, briBesu, atom, briView)).toEqual([]);
    expect(await verifyAtom(mandiri, mandiriBesu, atom, { receive: [{ noto: f.rd.noto, owner: f.wallets.mandiriSettlement, amount: PRICE.toString() }], give: [legs.srbi], identity: ids.mandiri, ...deployed })).toEqual([]);
    const wrongAmount = { ...briView, receive: [{ ...briView.receive[0]!, amount: (NOMINAL + DENOMINATION).toString() }] };
    expect((await verifyAtom(bri, briBesu, atom, wrongAmount)).length).toBeGreaterThan(0);
    // A non-party bank's node holds none of the prepared outputs.
    const outputs = (await bri.atom(atom)).legs.flatMap((l) => l.outputs);
    const outsider = paladinAdapter(nodeOf('bca').paladinUrl);
    for (const noto of [f.srbi.noto, f.rd.noto]) expect(await outsider.notoStates(noto, outputs)).toEqual([]);

    // T24: the atom names per-atom identities only; no Wallet address appears in it.
    const onLedger = await bi.atom(atom);
    const parties = [ids.mandiri, ids.bri].map((a) => a.toLowerCase());
    expect(onLedger.executors).toEqual(parties);
    expect(onLedger.cancellers).toEqual(parties);
    const atomText = JSON.stringify(onLedger).toLowerCase();
    for (const wallet of Object.values(f.wallets)) expect(atomText).not.toContain(wallet.slice(2).toLowerCase());
    expect(Object.values(f.wallets).map((w) => w.toLowerCase())).not.toContain(ids.bri.toLowerCase());

    await mandiri.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, mandiriHolding, legs.srbi.lockId, atom);
    await bri.delegateLock(`${ref}/rd/delegate`, f.rd.noto, briSettlement, legs.rd.lockId, atom);
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: true, spender: atom, prepared: true });
    const executed = await bri.executeAtom(`${ref}/execute`, atom, names.bri);

    expect(await bri.receiptOf(`${ref}/execute`)).toEqual({ status: 'success', receipt: executed });
    const tx = await besu<{ from: string }>('eth_getTransactionByHash', [executed.transactionHash]);
    expect(tx.from.toLowerCase()).toBe(ids.bri.toLowerCase());
    expect((await bi.atom(atom)).status).toBe('EXECUTED');
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: false });
    mandiriSrbi -= NOMINAL;
    briRd -= PRICE;
    await balance(bri, f.srbi.noto, 'bri.dfabi.holding', NOMINAL);
    await balance(mandiri, f.rd.noto, 'mandiri.rd.settlement', PRICE);
    await balance(mandiri, f.srbi.noto, mandiriHolding, mandiriSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    const [received] = await bri.notoStates(f.srbi.noto, legs.srbi.spendOutputs);
    expect(received).toMatchObject({ owner: f.wallets.briHolding.toLowerCase(), amount: NOMINAL.toString(), confirmed: true, spent: false });
    // handleDelegateUnlock moved both mirrors.
    await until(() => f.mirror(f.srbi, f.wallets.briHolding), (m) => m === NOMINAL);
    await until(() => f.mirror(f.rd, f.wallets.mandiriSettlement), (m) => m === PRICE);

    // T24: a per-atom identity is never reused (a new write: the same key would find the first atom). A node that did not
    // deploy the factory reports its error by selector.
    const reused = new RegExp(`IdentityReused|${keccakText('IdentityReused(address)').slice(2, 10)}`);
    await expect(createAtom(ref, [legs.srbi], 3600, `${ref}/atom-again`)).rejects.toThrow(reused);
    evidence.settled = { atom, executor: ids.bri, identities: ids, transactionHash: executed.transactionHash };
  }, minutes(15));

  test('with one leg delegated, cancellation releases it, and the owner recovers the prepared, undelegated leg through delegate-to-self then cancelCall (T16-A, T16-A-U)', async () => {
    const ref = `${runId}-b`;
    const legs = await prepareLegs(ref);
    const { atom, names, ids } = await createAtom(ref, [legs.srbi, legs.rd]);
    await mandiri.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, mandiriHolding, legs.srbi.lockId, atom);

    const cancelled = await bri.cancelAtom(`${ref}/cancel`, atom, names.bri);
    expect((await bi.atom(atom)).status).toBe('CANCELLED');
    // T24: the cancellation is submitted by Bank BRI's canceller identity of this atom, a new one per atom.
    const tx = await besu<{ from: string }>('eth_getTransactionByHash', [cancelled.transactionHash]);
    expect(tx.from.toLowerCase()).toBe(ids.bri.toLowerCase());
    const settled = (evidence.settled as { identities?: typeof ids } | undefined)?.identities;
    if (settled) for (const org of ['mandiri', 'bri'] as const) expect(ids[org].toLowerCase()).not.toBe(settled[org].toLowerCase());
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: false });

    // T16-A-U: BI online, Bank BRI prepares its lock back to itself (checkpoint 2: never self-delegated while the spend pays
    // Bank Mandiri), delegates it to its own Wallet and runs the lock's cancelCall.
    const back = await bri.prepareUnlock(`${ref}/rd/back`, f.rd.noto, briSettlement, legs.rd.lockId, [{ to: briSettlement, amount: PRICE.toString() }]);
    await bri.delegateLock(`${ref}/rd/recover`, f.rd.noto, briSettlement, legs.rd.lockId, f.wallets.briSettlement);
    await bri.spendLock(`${ref}/rd/cancel`, briSettlement, f.rd.noto, back.cancelCall);
    expect(await bri.notoLock(f.rd.noto, legs.rd.lockId)).toEqual({ active: false });

    await balance(mandiri, f.srbi.noto, mandiriHolding, mandiriSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    await unlocked(f.srbi, legs.srbi.lockId);
    await unlocked(f.rd, legs.rd.lockId);
    evidence.cancelled = { atom, canceller: ids.bri, identities: ids, transactionHash: cancelled.transactionHash };
  }, minutes(15));

  test('near-simultaneous execute and cancel give exactly one outcome on Besu (T27-A)', async () => {
    const ref = `${runId}-c`;
    const legs = await prepareLegs(ref);
    const { atom, names } = await createAtom(ref, [legs.srbi, legs.rd]);
    await mandiri.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, mandiriHolding, legs.srbi.lockId, atom);
    await bri.delegateLock(`${ref}/rd/delegate`, f.rd.noto, briSettlement, legs.rd.lockId, atom);

    const [execute, cancel] = await Promise.allSettled([bri.executeAtom(`${ref}/execute`, atom, names.bri), mandiri.cancelAtom(`${ref}/cancel`, atom, names.mandiri)]);
    expect([execute.status, cancel.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    const status = (await bi.atom(atom)).status;
    expect(status).toBe(execute.status === 'fulfilled' ? 'EXECUTED' : 'CANCELLED');
    const loser = execute.status === 'fulfilled' ? `${ref}/cancel` : `${ref}/execute`;
    expect(await (loser.endsWith('cancel') ? mandiri : bri).receiptOf(loser)).toMatchObject({ status: 'failed' });
    if (status === 'EXECUTED') {
      mandiriSrbi -= NOMINAL;
      briRd -= PRICE;
      await balance(bri, f.srbi.noto, 'bri.dfabi.holding', 2n * NOMINAL);
    }
    await balance(mandiri, f.srbi.noto, mandiriHolding, mandiriSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    evidence.race = { atom, outcome: status };
  }, minutes(15));

  test('cancellation and the return of a lock to its owner succeed under freeze, pause, eligibility change and past the deadline (AC-13.3)', async () => {
    const ref = `${runId}-d`;
    const [delegated, undelegated] = [await srbiLeg(`${ref}/a/lock`), await srbiLeg(`${ref}/b/lock`)];
    const { atom, names, deadline } = await createAtom(ref, [delegated], 20);
    await mandiri.delegateLock(`${ref}/a/delegate`, f.srbi.noto, mandiriHolding, delegated.lockId, atom);

    await f.srbiPolicy('setFrozen', [f.wallets.mandiriHolding, true]);
    await f.srbiPolicy('setPaused', [true]);
    await f.srbiPolicy('setEligible', [f.wallets.mandiriHolding, false]);
    await until(() => besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false]), (b) => Number(b.timestamp) > deadline);
    try {
      await expect(mandiri.executeAtom(`${ref}/execute`, atom, names.mandiri)).rejects.toThrow();
      await expect(srbiLeg(`${ref}/c/lock`)).rejects.toThrow();

      await mandiri.cancelAtom(`${ref}/cancel`, atom, names.mandiri);
      const back = await mandiri.prepareUnlock(`${ref}/b/back`, f.srbi.noto, mandiriHolding, undelegated.lockId, [{ to: mandiriHolding, amount: NOMINAL.toString() }]);
      await mandiri.delegateLock(`${ref}/b/recover`, f.srbi.noto, mandiriHolding, undelegated.lockId, f.wallets.mandiriHolding);
      await mandiri.spendLock(`${ref}/b/cancel`, mandiriHolding, f.srbi.noto, back.cancelCall);

      await balance(mandiri, f.srbi.noto, mandiriHolding, mandiriSrbi);
      for (const lock of [delegated, undelegated]) await unlocked(f.srbi, lock.lockId);
    } finally {
      await f.srbiPolicy('setFrozen', [f.wallets.mandiriHolding, false]);
      await f.srbiPolicy('setPaused', [false]);
      await f.srbiPolicy('setEligible', [f.wallets.mandiriHolding, true]);
    }
    evidence.restricted = { atom, deadline };
  }, minutes(15));

  test('RPC traces of deployment, the lock lifecycle and cancellation show no ptx_prepareTransaction and no prepare-only external submit (T32-A)', () => {
    const calls = traces.flatMap((t) => t.calls);
    const methods = [...new Set(calls.map((c) => c.method))].sort();
    evidence.t32a = { methods, calls: calls.length };
    expect(methods.filter((m) => m.startsWith('ptx_prepareTransaction'))).toEqual([]);
    // A prepare-only submit would put a Noto notary operation on Besu from outside the notary's private path. The only
    // public transactions to a Noto are a delegate's spendLock or cancelLock.
    const notos = [f.rd.noto, f.srbi.noto].map((a) => a.toLowerCase());
    const sent = calls
      .filter((c) => c.method === 'ptx_sendTransaction' || c.method === 'ptx_sendTransactions')
      .flatMap((c) => (c.method === 'ptx_sendTransactions' ? (c.params[0] as object[]) : [c.params[0]])) as { type?: string; to?: string; function?: string }[];
    const publicToNoto = sent.filter((t) => t.type === 'public' && notos.includes(String(t.to).toLowerCase()));
    expect(publicToNoto.length).toBeGreaterThan(0);
    for (const t of publicToNoto) expect(['spendLock', 'cancelLock']).toContain(t.function);
  });

  // T24 is split (driving developer, 2026-12-18): the per-atom identity part runs above; the account permissioning sub-test
  // is NOT_TESTED, deferred to #124. Besu 25.8.0 updates an account allowlist at runtime (PERM API), but every devnet
  // validator would have to admit every base-ledger submitter, and Pente submits from a new group-scoped identity per
  // privacy group (docs/validation/t24-per-atom-identities.md).
  test.todo('T24, account permissioning sub-test: NOT_TESTED, deferred to #124 (validators run without an account allowlist)');
});
