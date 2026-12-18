// T33 and T34-A (spec §11.3, §3.6): are the upstream Paladin fixes #1423 and #1394, which the pinned fork lacks, defects on the
// devnet? Each test asserts what the pinned baseline does today, so a changed baseline fails it, and writes its evidence to
// s3/evidence/. A reproduced defect that affects v2 triggers the cherry-pick process of §3.6; results: docs/validation/.
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fixture, fn, paladinOf, runId, saveEvidence, sdk, type PaladinClient } from './devnet.ts';

const WAIT_MS = 120_000;
const bi = paladinOf('bi');
const bri = paladinOf('bri');
const notoAbi = new ethers.Interface(
  createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk/build/domains/abis/INoto.json').abi,
);

type Verifier = ReturnType<PaladinClient['getVerifiers']>[number];
type Receipt = {
  id: string;
  success?: boolean; // absent on failure
  transactionHash?: string;
  failureMessage?: string;
  domainReceipt?: { lockInfo?: { lockId: string; unlockCall?: string; cancelCall?: string } };
};

describe('T33: upstream #1423, Noto unlock input handling', () => {
  // A disposable Noto variant 2 in hooks mode, the v2 baseline (spec §3.6), behind a hook with no policy. The notary,
  // the hook's privacy group and the canceller are on BI's node; the lock owner and the recipient on Bank BRI's.
  const id = (client: PaladinClient, role: string, node: string) => client.getVerifiers(`${runId}.t33.${role}@${node}`)[0]!;
  const notary = id(bi, 'notary', 'bi');
  const canceller = id(bi, 'canceller', 'bi');
  const owner = id(bri, 'owner', 'bri');
  const recipient = id(bri, 'recipient', 'bri');
  let noto: InstanceType<typeof sdk.NotoInstance>;
  const evidence: Record<string, unknown> = { test: 'T33', runId, operations: {} as Record<string, unknown> };
  const record = (operation: string, r: Receipt | undefined) => {
    (evidence.operations as Record<string, unknown>)[operation] = r && {
      txId: r.id,
      success: r.success === true,
      transactionHash: r.transactionHash,
      failureMessage: r.failureMessage,
    };
    if (!r) throw new Error(`${operation}: no receipt within ${WAIT_MS} ms`);
    return r;
  };
  const wait = async (future: { waitForReceipt(ms: number, full: boolean): Promise<Receipt | undefined> }, operation: string) =>
    record(operation, await future.waitForReceipt(WAIT_MS, true));
  const balanceOf = (who: Verifier) =>
    noto.using(bri).balanceOf(who, { account: who.lookup }).then((b) => Number(b.totalBalance));
  /** Polls a balance on Bank BRI's node until it reaches `expected`; states arrive after the receipt. */
  const expectBalance = async (who: Verifier, expected: number) => {
    let actual = await balanceOf(who);
    for (let i = 0; i < 60 && actual !== expected; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      actual = await balanceOf(who);
    }
    expect(actual).toBe(expected);
  };
  /** Lock, then prepare its unlock to `to`: the v2 leg preparation (spec §11.7). */
  const lockAndPrepare = async (amount: number, to: Verifier, operation: string) => {
    const lock = await wait(noto.using(bri).lock(owner, { amount, data: '0x' }), `${operation}: lock ${amount}`);
    const lockId = lock.domainReceipt!.lockInfo!.lockId;
    const prepared = await wait(
      noto.using(bri).prepareUnlock(owner, { lockId, from: owner, recipients: [{ to, amount }], unlockData: '0x', data: '0x' }),
      `${operation}: prepareUnlock`,
    );
    const { unlockCall, cancelCall } = prepared.domainReceipt!.lockInfo!;
    return { lock, prepared, lockId, unlockCall: unlockCall!, cancelCall: cancelCall! };
  };
  /** Delegates a lock, then the delegate submits a prepared call to Noto on Besu, as an atom does. */
  const delegateAndRun = async (lockId: string, delegate: Verifier, client: PaladinClient, call: string, operation: string) => {
    const delegated = await wait(
      noto.using(bri).delegateLock(owner, { lockId, delegate: await delegate.address(), data: '0x' }),
      `${operation}: delegateLock`,
    );
    const parsed = notoAbi.parseTransaction({ data: call })!;
    const [, args, data] = parsed.args as unknown as [string, string, string];
    const future =
      parsed.name === 'spendLock'
        ? noto.using(client).spendLock(delegate, { lockId, spendArgs: args, data })
        : noto.using(client).cancelLock(delegate, { lockId, cancelArgs: args, data });
    return { delegated, run: await wait(future, `${operation}: ${parsed.name}`) };
  };

  beforeAll(async () => {
    const hookFixture = fixture('PassThroughHook.sol', 'PassThroughHook');
    const group = await new sdk.PenteFactory(bi, 'pente')
      .newPrivacyGroup({ members: [notary], evmVersion: 'shanghai', externalCallsEnabled: true })
      .waitForDeploy(WAIT_MS);
    if (!group) throw new Error('no privacy group');
    const hook: string = await group.deploy({ ...hookFixture, from: notary.lookup }).waitForDeploy(WAIT_MS);
    const deployed = await new sdk.NotoFactory(bi, 'noto')
      .newNoto(notary, {
        name: `T33 ${runId}`,
        symbol: 'T33',
        notary,
        notaryMode: 'hooks',
        options: { hooks: { privateGroup: group, publicAddress: group.address, privateAddress: hook } },
      })
      .waitForDeploy(WAIT_MS);
    if (!deployed) throw new Error('no Noto');
    noto = deployed;
    Object.assign(evidence, { group: group.address, hook, noto: noto.address });
    expect((await wait(noto.mint(notary, { to: owner, amount: 100, data: '0x' }), 'mint 100')).success).toBe(true);
    await expectBalance(owner, 100);
  }, 10 * WAIT_MS);

  afterAll(() => saveEvidence('T33', evidence));

  test('partial lock amount: locking 30 of a 100 coin locks 30 and leaves 70 spendable', async () => {
    const lock = await wait(noto.using(bri).lock(owner, { amount: 30, data: '0x' }), 'partial lock: lock 30');
    expect(lock.success).toBe(true);
    await expectBalance(owner, 70);
    evidence.partialLockId = lock.domainReceipt!.lockInfo!.lockId;
  }, 3 * WAIT_MS);

  test('unlock: a direct unlock of the partial lock fails on the pinned fork (#1423 reproduced)', async () => {
    const lockId = evidence.partialLockId as string;
    const unlock = await wait(
      noto.using(bri).unlock(owner, { lockId, from: owner, recipients: [{ to: recipient, amount: 30 }], data: '0x' }),
      'direct unlock 30',
    );
    // The fork passes the lock-info state to spendLock as a second locked input, which Noto rejects on Besu. With the
    // upstream fix the unlock succeeds and the recipient holds 30; then this assertion fails and T33 is re-run.
    expect(unlock.success).not.toBe(true);
    expect(unlock.failureMessage).toMatch(/NotoInvalidUnlockInputs\("1","2"\)/);
    await expectBalance(recipient, 0);
  }, 3 * WAIT_MS);

  test('unlock through a prepared spend: lock, prepareUnlock, delegate, spendLock moves the amount to the recipient', async () => {
    const leg = await lockAndPrepare(20, recipient, 'prepared unlock');
    const { delegated, run } = await delegateAndRun(leg.lockId, canceller, bi, leg.unlockCall, 'prepared unlock');
    expect([leg.lock, leg.prepared, delegated, run].map((r) => r.success)).toEqual([true, true, true, true]);
    await expectBalance(recipient, 20);
    await expectBalance(owner, 50);
  }, 6 * WAIT_MS);

  test('cancellation: a delegate running the prepared cancel returns the lock to its owner', async () => {
    const leg = await lockAndPrepare(20, recipient, 'cancellation');
    await expectBalance(owner, 30);
    const { delegated, run } = await delegateAndRun(leg.lockId, canceller, bi, leg.cancelCall, 'cancellation');
    expect([leg.lock, leg.prepared, delegated, run].map((r) => r.success)).toEqual([true, true, true, true]);
    await expectBalance(owner, 50);
    await expectBalance(recipient, 20);
  }, 6 * WAIT_MS);

  test('lock and recovery: a whole-balance lock, prepared and undelegated, is recovered by its owner (delegate to self, cancel)', async () => {
    const leg = await lockAndPrepare(50, recipient, 'recovery');
    await expectBalance(owner, 0);
    const { delegated, run } = await delegateAndRun(leg.lockId, owner, bri, leg.cancelCall, 'recovery');
    expect([leg.lock, leg.prepared, delegated, run].map((r) => r.success)).toEqual([true, true, true, true]);
    await expectBalance(owner, 50);
    await expectBalance(recipient, 20);
  }, 6 * WAIT_MS);
});

describe('T34-A: upstream #1394, Pente event attribution', () => {
  test('an event emitted by a contract called inside a privacy group is recorded against the called contract', async () => {
    const { abi, bytecode } = fixture('LogAttribution.sol', 'LogCaller');
    const member = bi.getVerifiers(`${runId}.t34a.member@bi`)[0]!;
    const group = await new sdk.PenteFactory(bi, 'pente')
      .newPrivacyGroup({ members: [member], evmVersion: 'shanghai', externalCallsEnabled: false })
      .waitForDeploy(WAIT_MS);
    if (!group) throw new Error('no privacy group');
    const caller: string = await group.deploy({ abi, bytecode, from: member.lookup }).waitForDeploy(WAIT_MS);
    const emitter = Object.values(
      await group.call({ from: member.lookup, to: caller, methodAbi: fn(abi, 'emitter'), data: {} }),
    )[0] as string;

    const receipt = await group
      .sendTransaction({ from: member.lookup, to: caller, methodAbi: fn(abi, 'set'), data: { x: 42 } })
      .waitForReceipt(WAIT_MS, true);
    const logs = (receipt.domainReceipt as { receipt: { logs: { address: string }[] } }).receipt.logs;
    const evidence = {
      test: 'T34-A',
      runId,
      group: group.address,
      caller,
      emitter,
      transactionHash: receipt.transactionHash,
      loggedAddresses: logs.map((l) => l.address),
    };
    saveEvidence('T34-A', evidence);

    expect(receipt.success).toBe(true);
    expect(logs).toHaveLength(1);
    // #1394 reproduced on the pinned fork: the event is recorded against the contract the transaction was sent to.
    // With the upstream fix it is recorded against the emitter; then this assertion fails and T34-A is re-run.
    expect(logs[0]!.address.toLowerCase()).toBe(caller.toLowerCase());
    expect(logs[0]!.address.toLowerCase()).not.toBe(emitter.toLowerCase());
  });
});
