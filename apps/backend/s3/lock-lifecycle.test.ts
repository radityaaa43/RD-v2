// S3 (spec §11.2): the Noto lock lifecycle every DvP leg uses (§5.0) and per-atom Signing Identities (§8.6), through the
// Paladin adapter, between BI and Bank BRI on the devnet (#87). A Primary Award shaped DvP: SRBI from BI's Custodian
// Wallet to Bank BRI's DFABI Holding Wallet against RD from Bank BRI's RD Settlement Wallet to BI's Treasury Wallet.
// Every Paladin call goes through an RPC trace, which T32-A inspects at the end.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { atomSigningIdentity, verifyAtom } from '../src/atoms.ts';
import { besuAdapter } from '../src/besu.ts';
import { paladinAdapter, type PaladinAdapter, type PreparedLock } from '../src/paladin.ts';
import { besu, nodeOf, rpcTrace, runId, saveEvidence, sdk } from './devnet.ts';
import { DENOMINATION, deploySettlementFixture, RD_MINTED, SRBI_MINTED } from './settlement-fixture.ts';

const minutes = (n: number) => n * 60_000;
const NOMINAL = 2n * DENOMINATION;
const PRICE = 19_800_000_000n; // the RD settlement amount of one Award here
const custodian = 'bi.custodian';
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

describe('Noto lock lifecycle and per-atom Signing Identities between BI and Bank BRI', () => {
  let traces: Awaited<ReturnType<typeof rpcTrace>>[];
  let bi: PaladinAdapter;
  let bri: PaladinAdapter;
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  const evidence: Record<string, unknown> = { ticket: 87, runId };
  /** The expected spendable SRBI of BI's custodian and RD of Bank BRI, kept as the tests move them. */
  let custodianSrbi = SRBI_MINTED;
  let briRd = RD_MINTED;

  beforeAll(async () => {
    traces = await Promise.all([rpcTrace(nodeOf('bi').paladinUrl), rpcTrace(nodeOf('bri').paladinUrl)]);
    const [biTrace, briTrace] = traces as [(typeof traces)[0], (typeof traces)[0]];
    bi = paladinAdapter(biTrace.url);
    bri = paladinAdapter(briTrace.url);
    const client = (url: string) => new sdk.default({ url, onError: () => {} });
    f = await deploySettlementFixture(client(biTrace.url), client(briTrace.url));
    evidence.fixture = { registry: f.registry, guard: f.guard, factory: f.factory, rd: f.rd.noto, srbi: f.srbi.noto };
  }, minutes(15));

  afterAll(async () => {
    saveEvidence('87-lock-lifecycle', evidence);
    await Promise.all(traces?.map((t) => t.close()) ?? []);
  });

  /** BI prepares the SRBI leg to Bank BRI, Bank BRI the RD leg to BI's Treasury (spec §5.0 steps 1 and 2). */
  async function prepareLegs(ref: string) {
    const srbiLock = await bi.lockNoto(`${ref}/srbi/lock`, f.srbi.noto, custodian, NOMINAL.toString());
    const srbi = await bi.prepareUnlock(`${ref}/srbi/prepare`, f.srbi.noto, custodian, srbiLock.lockId, [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }]);
    const rdLock = await bri.lockNoto(`${ref}/rd/lock`, f.rd.noto, briSettlement, PRICE.toString());
    const rd = await bri.prepareUnlock(`${ref}/rd/prepare`, f.rd.noto, briSettlement, rdLock.lockId, [{ to: 'bi.rd.treasury@bi', amount: PRICE.toString() }]);
    return { srbi, rd };
  }

  /** Each Organization's per-atom Signing Identity, resolved on its own node; BI creates the atom with its own. */
  async function createAtom(ref: string, legs: PreparedLock[], deadlineSeconds = 3600, key = `${ref}/atom`) {
    const names = { bi: atomSigningIdentity('bi', ref), bri: atomSigningIdentity('bri', ref) };
    const ids = { bi: await bi.resolveSigningIdentity(names.bi), bri: await bri.resolveSigningIdentity(names.bri) };
    const now = Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);
    const settlement = {
      kind: 'PRIMARY' as const,
      seriesInstance: f.srbi.instanceId,
      rdInstance: f.rd.instanceId,
      deadline: now + deadlineSeconds,
      tradeCommitment: `0x${'ab'.repeat(32)}`,
    };
    const { atom, receipt } = await bi.createAtom(key, f.factory, names.bi, settlement, legs, [ids.bi, ids.bri], [ids.bi, ids.bri]);
    // What every verifier checks besides its legs (spec §5.0): the factory deployed it, and it calls the guard first.
    const deployed = { factory: f.factory, deployment: receipt.transactionHash, settlement: { ...settlement, guard: f.guard } };
    return { atom, names, ids, deadline: now + deadlineSeconds, deployed };
  }

  const balance = (adapter: PaladinAdapter, noto: string, owner: string, expected: bigint) =>
    until(() => adapter.notoBalance(noto, owner), (b) => b === expected.toString());

  test('lock → prepareUnlock → delegateLock → spendLock settles both legs; Bank BRI verifies the prepared outputs addressed to it before delegating (T15, T24)', async () => {
    const ref = `${runId}-a`;
    const legs = await prepareLegs(ref);
    const { atom, names, ids, deployed } = await createAtom(ref, [legs.srbi, legs.rd]);

    // T15: Bank BRI checks, on its own nodes, the outputs the atom's SRBI leg creates and that its own RD leg and release
    // are exactly what it prepared; BI checks the RD leg for its Treasury the same way. Both read the atom's code on Besu.
    const [biBesu, briBesu] = [besuAdapter(nodeOf('bi').besuUrl), besuAdapter(nodeOf('bri').besuUrl)];
    const briView = { receive: [{ noto: f.srbi.noto, owner: f.wallets.briHolding, amount: NOMINAL.toString() }], give: [legs.rd], identity: ids.bri, ...deployed };
    expect(await verifyAtom(bri, briBesu, atom, briView)).toEqual([]);
    expect(await verifyAtom(bi, biBesu, atom, { receive: [{ noto: f.rd.noto, owner: f.wallets.treasury, amount: PRICE.toString() }], give: [legs.srbi], identity: ids.bi, ...deployed })).toEqual([]);
    const wrongAmount = { ...briView, receive: [{ ...briView.receive[0]!, amount: (NOMINAL + DENOMINATION).toString() }] };
    expect((await verifyAtom(bri, briBesu, atom, wrongAmount)).length).toBeGreaterThan(0);
    // A non-party bank's node holds none of the prepared outputs.
    const outputs = (await bri.atom(atom)).legs.flatMap((l) => l.outputs);
    for (const bank of ['mandiri', 'bca']) {
      const node = paladinAdapter(nodeOf(bank).paladinUrl);
      expect(await node.notoStates(f.srbi.noto, outputs)).toEqual([]);
      expect(await node.notoStates(f.rd.noto, outputs)).toEqual([]);
    }

    // T24: the atom names per-atom identities only; no Wallet address appears in it.
    const onLedger = await bi.atom(atom);
    const parties = [ids.bi, ids.bri].map((a) => a.toLowerCase());
    expect(onLedger.executors).toEqual(parties);
    expect(onLedger.cancellers).toEqual(parties);
    const atomText = JSON.stringify(onLedger).toLowerCase();
    for (const wallet of Object.values(f.wallets)) expect(atomText).not.toContain(wallet.slice(2).toLowerCase());
    expect(Object.values(f.wallets).map((w) => w.toLowerCase())).not.toContain(ids.bri.toLowerCase());

    await bi.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, custodian, legs.srbi.lockId, atom);
    await bri.delegateLock(`${ref}/rd/delegate`, f.rd.noto, briSettlement, legs.rd.lockId, atom);
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: true, spender: atom, prepared: true });
    const executed = await bri.executeAtom(`${ref}/execute`, atom, names.bri);

    expect(await bri.receiptOf(`${ref}/execute`)).toEqual({ status: 'success', receipt: executed });
    const tx = await besu<{ from: string }>('eth_getTransactionByHash', [executed.transactionHash]);
    expect(tx.from.toLowerCase()).toBe(ids.bri.toLowerCase());
    expect((await bi.atom(atom)).status).toBe('EXECUTED');
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: false });
    custodianSrbi -= NOMINAL;
    briRd -= PRICE;
    await balance(bri, f.srbi.noto, 'bri.dfabi.holding', NOMINAL);
    await balance(bi, f.rd.noto, 'bi.rd.treasury', PRICE);
    await balance(bi, f.srbi.noto, custodian, custodianSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    const [received] = await bri.notoStates(f.srbi.noto, legs.srbi.spendOutputs);
    expect(received).toMatchObject({ owner: f.wallets.briHolding.toLowerCase(), amount: NOMINAL.toString(), confirmed: true, spent: false });
    // handleDelegateUnlock moved both mirrors.
    await until(() => f.mirror(f.srbi, f.wallets.briHolding), (m) => m.balance === NOMINAL);
    await until(() => f.mirror(f.rd, f.wallets.treasury), (m) => m.balance === PRICE);

    // T24: a per-atom identity is never reused (a new write: the same key would find the first atom).
    await expect(createAtom(ref, [legs.srbi], 3600, `${ref}/atom-again`)).rejects.toThrow(/IdentityReused|reverted/);
    evidence.settled = { atom, executor: ids.bri, identities: ids, transactionHash: executed.transactionHash };
  }, minutes(15));

  test('with one leg delegated, cancellation releases it, and the owner recovers the prepared, undelegated leg through delegate-to-self then cancelCall (T16-A, T16-A-U)', async () => {
    const ref = `${runId}-b`;
    const legs = await prepareLegs(ref);
    const { atom, names, ids } = await createAtom(ref, [legs.srbi, legs.rd]);
    await bi.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, custodian, legs.srbi.lockId, atom);

    const cancelled = await bri.cancelAtom(`${ref}/cancel`, atom, names.bri);
    expect((await bi.atom(atom)).status).toBe('CANCELLED');
    // T24: the cancellation is submitted by Bank BRI's canceller identity of this atom, a new one per atom.
    const tx = await besu<{ from: string }>('eth_getTransactionByHash', [cancelled.transactionHash]);
    expect(tx.from.toLowerCase()).toBe(ids.bri.toLowerCase());
    const settled = (evidence.settled as { identities?: typeof ids } | undefined)?.identities;
    if (settled) for (const org of ['bi', 'bri'] as const) expect(ids[org].toLowerCase()).not.toBe(settled[org].toLowerCase());
    expect(await bi.notoLock(f.srbi.noto, legs.srbi.lockId)).toEqual({ active: false });

    // T16-A-U: BI online, Bank BRI prepares its lock back to itself (checkpoint 2: never self-delegated while the spend pays
    // BI), delegates it to its own Wallet and runs the lock's cancelCall.
    const back = await bri.prepareUnlock(`${ref}/rd/back`, f.rd.noto, briSettlement, legs.rd.lockId, [{ to: briSettlement, amount: PRICE.toString() }]);
    await bri.delegateLock(`${ref}/rd/recover`, f.rd.noto, briSettlement, legs.rd.lockId, f.wallets.briSettlement);
    await bri.spendLock(`${ref}/rd/cancel`, briSettlement, f.rd.noto, back.cancelCall);
    expect(await bri.notoLock(f.rd.noto, legs.rd.lockId)).toEqual({ active: false });

    await balance(bi, f.srbi.noto, custodian, custodianSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    await until(() => f.mirror(f.srbi, f.wallets.custodian), (m) => m.locked === 0n && m.balance === custodianSrbi);
    await until(() => f.mirror(f.rd, f.wallets.briSettlement), (m) => m.locked === 0n && m.balance === briRd);
    evidence.cancelled = { atom, canceller: ids.bri, identities: ids, transactionHash: cancelled.transactionHash };
  }, minutes(15));

  test('near-simultaneous execute and cancel give exactly one outcome on Besu (T27-A)', async () => {
    const ref = `${runId}-c`;
    const legs = await prepareLegs(ref);
    const { atom, names } = await createAtom(ref, [legs.srbi, legs.rd]);
    await bi.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, custodian, legs.srbi.lockId, atom);
    await bri.delegateLock(`${ref}/rd/delegate`, f.rd.noto, briSettlement, legs.rd.lockId, atom);

    const [execute, cancel] = await Promise.allSettled([bri.executeAtom(`${ref}/execute`, atom, names.bri), bi.cancelAtom(`${ref}/cancel`, atom, names.bi)]);
    expect([execute.status, cancel.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    const status = (await bi.atom(atom)).status;
    expect(status).toBe(execute.status === 'fulfilled' ? 'EXECUTED' : 'CANCELLED');
    const loser = execute.status === 'fulfilled' ? `${ref}/cancel` : `${ref}/execute`;
    expect(await (loser.endsWith('cancel') ? bi : bri).receiptOf(loser)).toMatchObject({ status: 'failed' });
    if (status === 'EXECUTED') {
      custodianSrbi -= NOMINAL;
      briRd -= PRICE;
      await balance(bri, f.srbi.noto, 'bri.dfabi.holding', 2n * NOMINAL);
    }
    await balance(bi, f.srbi.noto, custodian, custodianSrbi);
    await balance(bri, f.rd.noto, briSettlement, briRd);
    evidence.race = { atom, outcome: status };
  }, minutes(15));

  test('cancellation and the return of a lock to its owner succeed under freeze, pause, eligibility change and past the deadline (AC-13.3)', async () => {
    const ref = `${runId}-d`;
    const delegated = await bi.prepareUnlock(
      `${ref}/a/prepare`, f.srbi.noto, custodian,
      (await bi.lockNoto(`${ref}/a/lock`, f.srbi.noto, custodian, NOMINAL.toString())).lockId,
      [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }],
    );
    const undelegated = await bi.prepareUnlock(
      `${ref}/b/prepare`, f.srbi.noto, custodian,
      (await bi.lockNoto(`${ref}/b/lock`, f.srbi.noto, custodian, NOMINAL.toString())).lockId,
      [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }],
    );
    const { atom, names, deadline } = await createAtom(ref, [delegated], 20);
    await bi.delegateLock(`${ref}/a/delegate`, f.srbi.noto, custodian, delegated.lockId, atom);

    await f.srbiPolicy('setFrozen', { wallet: f.wallets.custodian, frozen_: true });
    await f.srbiPolicy('setPaused', { paused_: true });
    await f.srbiPolicy('setEligible', { wallet: f.wallets.custodian, eligible_: false });
    await until(() => besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false]), (b) => Number(b.timestamp) > deadline);
    try {
      await expect(bi.executeAtom(`${ref}/execute`, atom, names.bi)).rejects.toThrow();
      await expect(bi.lockNoto(`${ref}/c/lock`, f.srbi.noto, custodian, NOMINAL.toString())).rejects.toThrow();

      await bi.cancelAtom(`${ref}/cancel`, atom, names.bi);
      const back = await bi.prepareUnlock(`${ref}/b/back`, f.srbi.noto, custodian, undelegated.lockId, [{ to: custodian, amount: NOMINAL.toString() }]);
      await bi.delegateLock(`${ref}/b/recover`, f.srbi.noto, custodian, undelegated.lockId, f.wallets.custodian);
      await bi.spendLock(`${ref}/b/cancel`, custodian, f.srbi.noto, back.cancelCall);

      await balance(bi, f.srbi.noto, custodian, custodianSrbi);
      await until(() => f.mirror(f.srbi, f.wallets.custodian), (m) => m.locked === 0n && m.balance === custodianSrbi);
    } finally {
      await f.srbiPolicy('setFrozen', { wallet: f.wallets.custodian, frozen_: false });
      await f.srbiPolicy('setPaused', { paused_: false });
      await f.srbiPolicy('setEligible', { wallet: f.wallets.custodian, eligible_: true });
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
