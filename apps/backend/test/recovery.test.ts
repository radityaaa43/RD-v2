// The Recovery Engine in isolation (#88, spec §9.1 to §9.4, §9.9, ADR-0013) at S1: Settlement Attempts against the scripted
// Paladin adapter, on BI's database. Canonical state decides every action; a timeout is UNKNOWN until the node answers.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PaladinAdapter } from '../src/paladin.ts';
import { recoveryEngine } from '../src/recovery.ts';
import { scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { until } from './issuance-stacks.ts';
import { startStack } from './stack.ts';

describe('Recovery Engine', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let ledger: ScriptedLedger;
  let script: PaladinScript;
  let clock: Date;
  let engine: ReturnType<typeof recoveryEngine>;
  let n = 0;

  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(async () => stack?.stop());
  beforeEach(() => {
    ledger = new ScriptedLedger();
    script = { node: 'bi', blockHeight: 1, submitted: [] };
    clock = new Date('2026-12-18T03:00:00Z');
    bri = { node: 'bri', blockHeight: 1, submitted: [] };
    mandiri = { node: 'mandiri', blockHeight: 1 };
    biNode = scriptedPaladin(script, ledger);
    briNode = scriptedPaladin(bri, ledger);
    engine = recoveryEngine({ pool: stack.pool, paladin: biNode, now: () => clock, log: stack.app.log, pollMs: 10 });
    ledger.fund(rd, ledger.addressOf('bi', 'bi.rd.treasury'), 10_000n);
    ledger.fund(rd, ledger.addressOf('bri', 'bri.rd.settlement'), 10_000n);
  });
  afterEach(() => engine.stop());

  const rd = `0x${'d1'.repeat(20)}`;
  let bri: PaladinScript;
  let mandiri: PaladinScript;
  let biNode: PaladinAdapter;
  let briNode: PaladinAdapter;
  const balance = (node: PaladinAdapter, owner: string) => node.notoBalance(rd, owner);
  const minutes = (m: number) => m * 60_000;

  /** Locks `amount`, its spend prepared, of the owner's RD on its node, the way a flow's forward steps do. */
  async function preparedLock(node: PaladinAdapter, ref: string, owner: string, to: string, amount = '1000') {
    const prepared = await node.createTransferLock(`${ref}/lock/${owner}`, rd, owner, [{ to, amount }], '0x');
    return { prepared, lock: { noto: rd, lockId: prepared.lockId, owner, amount, cancelCall: prepared.cancelCall } };
  }

  /** A DvP-shaped attempt between BI and Bank BRI: each prepares a lock to the other; BI creates the atom. */
  async function dvp() {
    const a = await open({ signingIdentities: ['bi.rd.treasury', 'bi.atom.x'] });
    const ref = a.businessReference;
    const biLeg = await preparedLock(biNode, ref, 'bi.rd.treasury', 'bri.rd.settlement@bri');
    const briLeg = await preparedLock(briNode, ref, 'bri.rd.settlement', 'bi.rd.treasury@bi');
    const parties = [await biNode.resolveSigningIdentity('bi.atom.x'), await briNode.resolveSigningIdentity('bri.atom.x')];
    const { atom } = await biNode.createAtom(`${ref}/atom`, 'factory', 'bi.atom.x', { kind: 'PRIMARY', seriesInstance: '', rdInstance: '', deadline: 0, tradeCommitment: '' }, [biLeg.prepared, briLeg.prepared], parties, parties);
    await engine.track(a, { lock: biLeg.lock });
    await engine.track(a, { lock: { ...briLeg.lock, owner: 'bri.rd.settlement@bri', cancelCall: undefined } });
    await engine.track(a, { atom: { address: atom, canceller: 'bi.atom.x' } });
    const delegate = { bi: () => biNode.delegateLock(`${ref}/delegate/bi`, rd, 'bi.rd.treasury', biLeg.lock.lockId, atom), bri: () => briNode.delegateLock(`${ref}/delegate/bri`, rd, 'bri.rd.settlement', briLeg.lock.lockId, atom) };
    return { a, atom, biLeg, briLeg, delegate };
  }

  /** A Settlement Attempt of a test flow whose deadline is D_trade (30 minutes) from now. */
  const open = (extra: Partial<Parameters<typeof engine.open>[0]> = {}) =>
    engine.open({
      operationType: 'test.flow',
      businessReference: `obligation-${++n}`,
      parties: ['bi', 'bri'],
      signingIdentities: ['bi.asset.registrar'],
      deadline: new Date(clock.getTime() + 30 * 60_000),
      dTradeMs: 30 * 60_000,
      ...extra,
    });

  it('records the flow, parties, keys and the policy values locked when the attempt opens', async () => {
    const a = await open({ idempotencyKeys: { write: 'fixed/write' } });
    expect(a).toMatchObject({
      operationType: 'test.flow',
      attemptNumber: 1,
      parties: ['bi', 'bri'],
      signingIdentities: ['bi.asset.registrar'],
      idempotencyKeys: { write: 'fixed/write' },
      locks: [],
      atom: null,
      policy: { dTradeMs: 30 * 60_000, recoveryGracePeriodMs: 5 * 60_000 },
      status: 'PENDING',
    });
    expect(await open({ businessReference: a.businessReference, dTradeMs: 1 })).toMatchObject({ id: a.id, policy: { dTradeMs: 30 * 60_000 } });
  });

  it('holds a timed-out write as UNKNOWN, asks the node instead of resending, and settles it from canonical state (T28)', async () => {
    const a = await open();
    const send = (key: string) => scriptedPaladin(script, ledger).createHookGroup(key, 'bi.notary').then((g) => g.receipt);
    script.queue = 'createHookGroup'; // the write waits in the node's queue: its submission times out

    expect(await engine.submit(a, 'write', send)).toMatchObject({ status: 'pending' });
    expect(await engine.find(a.operationType, a.businessReference)).toMatchObject({ status: 'UNKNOWN' });
    expect(await engine.submit(await engine.get(a.id), 'write', send)).toMatchObject({ status: 'pending' });
    expect(script.submitted).toEqual(['createHookGroup']); // one submission, never a second under a new key
    expect(ledger.queued.size).toBe(1);

    script.queue = undefined;
    ledger.flush(); // it had settled after all
    const settled = await engine.submit(await engine.get(a.id), 'write', send);
    expect(settled).toMatchObject({ status: 'success' });
    expect(script.submitted).toEqual(['createHookGroup']);
    const after = await engine.get(a.id);
    expect(after).toMatchObject({ status: 'PENDING', idempotencyKeys: { write: `test.flow/${a.businessReference}/1/write` } });
    expect(settled.status === 'success' && after.transactions.write).toEqual(settled.status === 'success' && settled.receipt);
  });

  it('holds a new operation behind a closed startup barrier and sends nothing, while recovery still runs (§9.6)', async () => {
    let open_ = false;
    engine = recoveryEngine({ pool: stack.pool, paladin: biNode, barrier: { open: () => open_, state: () => 'EVENT_CATCH_UP' }, now: () => clock, log: stack.app.log, pollMs: 10 });
    const a = await open({ signingIdentities: ['bi.rd.treasury'] });
    const send = (key: string) => biNode.createHookGroup(key, 'bi.notary').then((g) => g.receipt);

    expect(await engine.submit(a, 'mint', send, { newOperation: true })).toEqual({ status: 'pending', reason: 'held by the startup barrier (EVENT_CATCH_UP)', held: true });
    expect(script.submitted).toEqual([]);
    expect(await engine.get(a.id)).toMatchObject({ status: 'PENDING' });
    expect(await engine.submit(a, 'register', send)).toMatchObject({ status: 'success' }); // not a new operation

    // Recovery of a prepared lock past its grace period is never held.
    const { lock } = await preparedLock(biNode, a.businessReference, 'bi.rd.treasury', 'bri.rd.settlement@bri');
    await engine.track(a, { lock });
    engine.start();
    clock = new Date(a.deadline.getTime() + minutes(5));
    await until(() => engine.get(a.id), (x) => x.status === 'CANCELLED');
    expect(await balance(biNode, 'bi.rd.treasury')).toBe('10000');

    open_ = true;
    const b = await open();
    expect(await engine.submit(b, 'mint', send, { newOperation: true })).toMatchObject({ status: 'success' });
  });

  it('holds a step the ledger barrier reverted, never fails it, and retries it under a new key once the barrier opens (§9.6)', async () => {
    const a = await open();
    let closed = true;
    const keys: string[] = [];
    // The lease guard reverts the whole transition while a delegated lock's callback is unapplied (UnprocessedUnlock).
    const send = (key: string) => {
      keys.push(key);
      if (closed) {
        ledger.failures.set(key, `PrivateEVM transaction failed: 0x5d3f8023${'00'.repeat(32)}`);
        return Promise.reject(new Error(`${key}: reverted: 0x5d3f8023`));
      }
      return biNode.createHookGroup(key, 'bi.notary').then((g) => g.receipt);
    };

    expect(await engine.submit(a, 'mint', send, { newOperation: true })).toMatchObject({ status: 'pending', held: true, reason: expect.stringMatching(/ledger barrier/) });
    expect(await engine.get(a.id)).toMatchObject({ status: 'PENDING' });
    expect(await engine.submit(await engine.get(a.id), 'mint', send, { newOperation: true })).toMatchObject({ status: 'pending', held: true });
    closed = false;
    expect(await engine.submit(await engine.get(a.id), 'mint', send, { newOperation: true })).toMatchObject({ status: 'success' });
    expect(new Set(keys).size).toBe(3); // a new key per retry: the reverted key would only replay its revert
    expect(await engine.get(a.id)).toMatchObject({ status: 'PENDING', idempotencyKeys: { mint: keys[2] } });
  });

  it('holds a step a lapsed lease reverted (LeaseLapsed), never fails it: settlement is only delayed during a BI-backend outage (§9.9)', async () => {
    const a = await open();
    let lapsed = true;
    const send = (key: string) => {
      if (lapsed) {
        ledger.failures.set(key, `PrivateEVM transaction failed: 0x9f201845`);
        return Promise.reject(new Error(`${key}: reverted: 0x9f201845`));
      }
      return biNode.createHookGroup(key, 'bi.notary').then((g) => g.receipt);
    };
    expect(await engine.submit(a, 'mint', send, { newOperation: true })).toMatchObject({ status: 'pending', held: true, reason: expect.stringMatching(/lease/) });
    expect(await engine.get(a.id)).toMatchObject({ status: 'PENDING' });
    lapsed = false;
    expect(await engine.submit(await engine.get(a.id), 'mint', send, { newOperation: true })).toMatchObject({ status: 'success' });
  });

  it('recovers a prepared, undelegated lock through the owner-authorized path of §9.4 once the grace period has passed, never before', async () => {
    const a = await open({ signingIdentities: ['bi.rd.treasury'] });
    const { lock } = await preparedLock(biNode, a.businessReference, 'bi.rd.treasury', 'bri.rd.settlement@bri');
    await engine.track(a, { lock });
    engine.start();

    clock = new Date(a.deadline.getTime() + minutes(4)); // past the deadline, inside the grace period
    expect(engine.executable(await engine.get(a.id))).toBe(false); // the grace period never extends execution rights
    await new Promise((r) => setTimeout(r, 100));
    expect(await biNode.notoLock(rd, lock.lockId)).toMatchObject({ active: true, prepared: true });
    expect(await balance(biNode, 'bi.rd.treasury')).toBe('9000');

    clock = new Date(a.deadline.getTime() + minutes(5)); // the grace period starts recovery
    await until(() => engine.get(a.id), (x) => x.status === 'CANCELLED');
    expect(await biNode.notoLock(rd, lock.lockId)).toEqual({ active: false });
    expect(await balance(biNode, 'bi.rd.treasury')).toBe('10000');
    // prepared back to itself, delegated to itself, then the cancelCall (checkpoint 2: never self-delegated while the spend pays BRI)
    expect(script.submitted).toEqual(['createTransferLock', 'prepareUnlock', 'delegateLock', 'spendLock']);
  });

  it('recovers only an attempt its flow already saw in recovery: a poll that crosses the grace period leaves it to the next poll', async () => {
    // The flow records RECOVERY_PENDING when it sees the recovery phase; recovery ending first would skip that state (T20 flake).
    const a = await open({ signingIdentities: ['bi.rd.treasury'] });
    const { lock } = await preparedLock(biNode, a.businessReference, 'bi.rd.treasury', 'bri.rd.settlement@bri');
    await engine.track(a, { lock });
    const seen: string[] = [];
    engine.register({
      operationType: 'test.flow',
      async run() {
        seen.push(engine.phase(await engine.get(a.id)));
        clock = new Date(a.deadline.getTime() + minutes(5)); // the grace period ends while this poll runs
      },
      async ended() {
        seen.push('ended');
      },
    });
    engine.start();
    await until(async () => seen, (s) => s.includes('ended'));
    expect(seen.slice(0, seen.indexOf('ended'))).toEqual(['execution', 'recovery']);
  });

  it('recovers a lock whose cancel call was never recorded through the matching Noto path: prepare back to the owner, then §9.4', async () => {
    const a = await open({ signingIdentities: ['bi.rd.treasury'] });
    const { lockId } = await biNode.createTransferLock(`${a.businessReference}/lock`, rd, 'bi.rd.treasury', [{ to: 'bri.rd.settlement@bri', amount: '1000' }], '0x');
    await engine.track(a, { lock: { noto: rd, lockId, owner: 'bi.rd.treasury', amount: '1000' } });

    expect(await engine.recover(a.id)).toBe('cancelled');
    expect(await biNode.notoLock(rd, lockId)).toEqual({ active: false });
    expect(await balance(biNode, 'bi.rd.treasury')).toBe('10000');
  });

  it("cancels a fully delegated atom while the counterparty and an uninvolved bank are offline: no hung lock (§9.9)", async () => {
    const { a, biLeg, briLeg, delegate } = await dvp();
    await delegate.bi();
    await delegate.bri();
    // Bank Mandiri, not a party, holds a lock of its own on the same Noto; then it goes offline too.
    const mandiriNode = scriptedPaladin(mandiri, ledger);
    ledger.fund(rd, ledger.addressOf('mandiri', 'mandiri.rd.settlement'), 1000n);
    const unrelated = await mandiriNode.createTransferLock('mandiri/own', rd, 'mandiri.rd.settlement', [{ to: 'bri.rd.settlement@bri', amount: '1000' }], '0x');
    bri.down = true;
    mandiri.down = true;

    expect(await engine.recover(a.id)).toBe('cancelled');
    expect(await biNode.notoLock(rd, unrelated.lockId)).toMatchObject({ active: true }); // untouched
    for (const leg of [biLeg, briLeg]) expect(await biNode.notoLock(rd, leg.lock.lockId)).toEqual({ active: false });
    expect(await balance(biNode, 'bi.rd.treasury')).toBe('10000');
    bri.down = false; // the owner's view completes when its node returns
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('10000');
    expect(script.submitted).toContain('cancelAtom');
  });

  it("with some legs delegated, cancels the atom, and leaves another Organization's undelegated lock to its owner, who recovers it (§9.3, §9.9)", async () => {
    const { a, atom, biLeg, briLeg, delegate } = await dvp();
    await delegate.bi();
    bri.down = true;

    expect(await engine.recover(a.id)).toBe('awaiting-party');
    expect(await biNode.notoLock(rd, biLeg.lock.lockId)).toEqual({ active: false });
    expect(await biNode.notoLock(rd, briLeg.lock.lockId)).toMatchObject({ active: true, prepared: true }); // never forced
    expect((await engine.get(a.id)).status).toBe('PENDING');

    // Back online, Bank BRI's own engine recovers its lock (§9.4).
    bri.down = false;
    const briEngine = recoveryEngine({ pool: stack.pool, paladin: briNode, now: () => clock, log: stack.app.log });
    const own = await briEngine.open({ operationType: 'test.flow', businessReference: `${a.businessReference}@bri`, parties: ['bi', 'bri'], signingIdentities: ['bri.rd.settlement', 'bri.atom.x'], deadline: a.deadline });
    await briEngine.track(own, { lock: briLeg.lock });
    await briEngine.track(own, { atom: { address: atom, canceller: 'bri.atom.x' } });
    expect(await briEngine.recover(own.id)).toBe('cancelled');
    expect(await biNode.notoLock(rd, briLeg.lock.lockId)).toEqual({ active: false });
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('10000');
    expect(await engine.recover(a.id)).toBe('cancelled');
  });

  it('reconciles a final atom as settled and never cancels or executes it again', async () => {
    const { a, atom, delegate } = await dvp();
    await delegate.bi();
    await delegate.bri();
    await briNode.executeAtom(`${a.businessReference}/execute`, atom, 'bri.atom.x');

    expect(await engine.recover(a.id)).toBe('settled');
    expect(await engine.get(a.id)).toMatchObject({ status: 'SETTLED', finality: { atom, status: 'EXECUTED' } });
    expect(script.submitted).not.toContain('cancelAtom');
  });

  it('retries a failed release until the lock returns', async () => {
    const { a, briLeg, delegate } = await dvp();
    await delegate.bi();
    await delegate.bri();
    ledger.failingReleases.add(briLeg.lock.lockId);

    expect(await engine.recover(a.id)).toBe('waiting'); // cancelled; the release of Bank BRI's leg failed and is retried once
    expect(await biNode.notoLock(rd, briLeg.lock.lockId)).toMatchObject({ active: true });
    expect(await engine.recover(a.id)).toBe('waiting');
    ledger.failingReleases.clear();
    expect(await engine.recover(a.id)).toBe('waiting');
    expect(await engine.recover(a.id)).toBe('cancelled');
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('10000');
    expect(script.submitted!.filter((m) => m === 'retryRelease')).toHaveLength(3);
  });

  it('acts only with the decided authorizations: without a canceller of the atom it waits and escalates nothing by force', async () => {
    const { a, briLeg, delegate } = await dvp();
    await delegate.bri();
    await stack.pool.query(`UPDATE settlement_attempt SET signing_identities = '{bi.rd.treasury}' WHERE id = $1`, [a.id]);

    expect(await engine.recover(a.id)).toBe('awaiting-party');
    expect(await biNode.notoLock(rd, briLeg.lock.lockId)).toMatchObject({ active: true });
    expect(script.submitted).not.toContain('cancelAtom');
  });

  /** An RD Redemption-shaped lock (spec §5.4): Bank BRI burn-locks on its node and delegates it to BI's `bi.rd.redemption`. */
  async function burnLockDelegatedToBi(ref: string) {
    const burn = await briNode.createBurnLock(`${ref}/burn-lock`, rd, 'bri.rd.settlement', '1000');
    await briNode.delegateLock(`${ref}/delegate`, rd, 'bri.rd.settlement', burn.lockId, await biNode.resolveSigningIdentity('bi.rd.redemption'));
    return burn;
  }

  it('cancels a lock delegated to its own named delegate through the cancelCall, as that delegate, once the grace period has passed', async () => {
    const a = await open({ signingIdentities: ['bi.rd.redemption'] });
    const burn = await burnLockDelegatedToBi(a.businessReference);
    await engine.track(a, { lock: { noto: rd, lockId: burn.lockId, owner: 'bri.rd.settlement@bri', amount: '1000', cancelCall: burn.cancelCall, delegate: 'bi.rd.redemption' } });
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('9000');
    engine.start();

    clock = new Date(a.deadline.getTime() + minutes(5));
    await until(() => engine.get(a.id), (x) => x.status === 'CANCELLED');
    expect(await biNode.notoLock(rd, burn.lockId)).toEqual({ active: false });
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('10000'); // the RD returned to the bank
    expect(script.submitted).toEqual(['spendLock']); // BI's only write: the cancelCall, as bi.rd.redemption
  });

  it("leaves a lock delegated to another Organization's named delegate to that delegate: the owner waits", async () => {
    const briEngine = recoveryEngine({ pool: stack.pool, paladin: briNode, now: () => clock, log: stack.app.log });
    const own = await briEngine.open({ operationType: 'test.flow', businessReference: `obligation-${++n}@bri`, parties: ['bi', 'bri'], signingIdentities: ['bri.rd.settlement'], deadline: clock });
    const burn = await burnLockDelegatedToBi(own.businessReference);
    await briEngine.track(own, { lock: { noto: rd, lockId: burn.lockId, owner: 'bri.rd.settlement', amount: '1000', cancelCall: burn.cancelCall, delegate: 'bi.rd.redemption@bi' } });

    expect(await briEngine.recover(own.id)).toBe('awaiting-party');
    expect(await biNode.notoLock(rd, burn.lockId)).toMatchObject({ active: true });
    expect(bri.submitted).toEqual(['createBurnLock', 'delegateLock']); // nothing forced
  });

  it('never calls a lock its named delegate spent cancelled: the flow settles it from canonical evidence', async () => {
    const a = await open({ signingIdentities: ['bi.rd.redemption'] });
    const burn = await burnLockDelegatedToBi(a.businessReference);
    await engine.track(a, { lock: { noto: rd, lockId: burn.lockId, owner: 'bri.rd.settlement@bri', amount: '1000', cancelCall: burn.cancelCall, delegate: 'bi.rd.redemption' } });
    await engine.submit(a, 'spend', (key) => biNode.spendLock(key, 'bi.rd.redemption', rd, burn.spendCall));

    expect(await engine.recover(a.id)).toBe('awaiting-party');
    expect((await engine.get(a.id)).status).toBe('PENDING');
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('9000'); // burned, never returned
  });

  it("waits while one of the flow's own writes is still pending on the node, and acts only once it is known", async () => {
    const a = await open({ signingIdentities: ['bi.rd.redemption'] });
    const burn = await burnLockDelegatedToBi(a.businessReference);
    await engine.track(a, { lock: { noto: rd, lockId: burn.lockId, owner: 'bri.rd.settlement@bri', amount: '1000', cancelCall: burn.cancelCall, delegate: 'bi.rd.redemption' } });
    script.queue = 'spendLock';
    expect(await engine.submit(a, 'spend', (key) => biNode.spendLock(key, 'bi.rd.redemption', rd, burn.spendCall))).toMatchObject({ status: 'pending' });
    script.queue = undefined;

    expect(await engine.recover(a.id)).toBe('waiting'); // the burn may still land: nothing is cancelled under it
    expect(await biNode.notoLock(rd, burn.lockId)).toMatchObject({ active: true });
    ledger.flush();
    expect(await engine.recover(a.id)).toBe('awaiting-party');
    expect(await balance(briNode, 'bri.rd.settlement')).toBe('9000');
  });

  it('ends one attempt at a missed deadline, never the obligation: the next attempt has keys of its own, and one settles at most once', async () => {
    const a = await open({ signingIdentities: ['bi.rd.treasury'] });
    const { lock } = await preparedLock(biNode, a.businessReference, 'bi.rd.treasury', 'bri.rd.settlement@bri');
    await engine.track(a, { lock });
    const spec = { operationType: a.operationType, businessReference: a.businessReference, parties: a.parties, signingIdentities: a.signingIdentities, deadline: new Date(clock.getTime() + minutes(60)), dTradeMs: minutes(30) };
    await expect(engine.next(spec)).rejects.toThrow(/still open/);
    expect(await engine.recover(a.id)).toBe('cancelled');

    const second = await engine.next(spec);
    expect(second).toMatchObject({ attemptNumber: 2, status: 'PENDING', locks: [] });
    const send = (key: string) => biNode.createHookGroup(key, 'bi.notary').then((g) => g.receipt);
    await engine.submit(second, 'write', send);
    expect((await engine.get(second.id)).idempotencyKeys.write).toBe(`test.flow/${a.businessReference}/2/write`);
    await engine.mark(second, 'SETTLED');
    await expect(engine.next(spec)).rejects.toThrow(/settles at most once/);
  });
});
