// S3 (spec §11.2): the Recovery Engine (#88, spec §9.3, §9.4, §9.9) on the devnet, each Organization's engine on its own
// node and database. A Primary Award shaped DvP between BI and Bank BRI stops with one leg delegated: BI's engine cancels
// the atom and leaves Bank BRI's undelegated lock to its owner, whose engine recovers it through delegate-to-self and the
// lock's cancelCall. Bank Mandiri, not a party, sees none of it.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { atomSigningIdentity } from '../src/atoms.ts';
import { paladinAdapter, type PaladinAdapter } from '../src/paladin.ts';
import { recoveryEngine } from '../src/recovery.ts';
import { startStack } from '../test/stack.ts';
import { besu, nodeOf, runId, saveEvidence, sdk } from './devnet.ts';
import { DENOMINATION, deploySettlementFixture, RD_MINTED, SRBI_MINTED } from './settlement-fixture.ts';

const minutes = (n: number) => n * 60_000;
const NOMINAL = 2n * DENOMINATION;
const PRICE = 19_800_000_000n;
const custodian = 'bi.custodian';
const briSettlement = 'bri.rd.settlement';

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = minutes(2)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('Recovery Engine on the devnet: BI and Bank BRI, Bank Mandiri as the non-party', () => {
  let bi: PaladinAdapter;
  let bri: PaladinAdapter;
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  let stacks: Awaited<ReturnType<typeof startStack>>[] = [];
  const evidence: Record<string, unknown> = { ticket: 88, runId };

  beforeAll(async () => {
    bi = paladinAdapter(nodeOf('bi').paladinUrl);
    bri = paladinAdapter(nodeOf('bri').paladinUrl);
    const client = (url: string) => new sdk.default({ url, onError: () => {} });
    f = await deploySettlementFixture(client(nodeOf('bi').paladinUrl), client(nodeOf('bri').paladinUrl));
    stacks = await Promise.all([startStack('bi'), startStack('bank')]); // each Organization's own database
  }, minutes(15));

  afterAll(async () => {
    saveEvidence('88-recovery', evidence);
    await Promise.all(stacks.map((s) => s.stop()));
  });

  /** Each Organization's engine on its own node; the deadline has passed with the grace period, so recovery runs. */
  const engines = () => ({
    bi: recoveryEngine({ pool: stacks[0]!.pool, paladin: bi, log: stacks[0]!.app.log }),
    bri: recoveryEngine({ pool: stacks[1]!.pool, paladin: bri, log: stacks[1]!.app.log }),
  });
  const past = () => new Date(Date.now() - minutes(10));

  test('one leg delegated: BI cancels the atom, Bank BRI recovers its prepared, undelegated lock through §9.4; no hung lock', async () => {
    const ref = `${runId}-recovery`;
    const srbiLock = await bi.lockNoto(`${ref}/srbi/lock`, f.srbi.noto, custodian, NOMINAL.toString());
    const srbi = await bi.prepareUnlock(`${ref}/srbi/prepare`, f.srbi.noto, custodian, srbiLock.lockId, [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }]);
    const rdLock = await bri.lockNoto(`${ref}/rd/lock`, f.rd.noto, briSettlement, PRICE.toString());
    const rd = await bri.prepareUnlock(`${ref}/rd/prepare`, f.rd.noto, briSettlement, rdLock.lockId, [{ to: 'bi.rd.treasury@bi', amount: PRICE.toString() }]);
    const names = { bi: atomSigningIdentity('bi', ref), bri: atomSigningIdentity('bri', ref) };
    const ids = [await bi.resolveSigningIdentity(names.bi), await bri.resolveSigningIdentity(names.bri)];
    const now = Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);
    const { atom } = await bi.createAtom(`${ref}/atom`, f.factory, names.bi, {
      kind: 'PRIMARY',
      seriesInstance: f.srbi.instanceId,
      rdInstance: f.rd.instanceId,
      deadline: now + 3600,
      tradeCommitment: `0x${'cd'.repeat(32)}`,
    }, [srbi, rd], ids, ids);
    await bi.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, custodian, srbi.lockId, atom);
    const e = engines();

    const atBi = await e.bi.open({ operationType: 'test.dvp', businessReference: ref, parties: ['bi', 'bri'], signingIdentities: [custodian, names.bi], deadline: past(), dTradeMs: minutes(30) });
    await e.bi.track(atBi, { lock: { noto: f.srbi.noto, lockId: srbi.lockId, owner: custodian, amount: NOMINAL.toString(), cancelCall: srbi.cancelCall } });
    await e.bi.track(atBi, { lock: { noto: f.rd.noto, lockId: rd.lockId, owner: `${briSettlement}@bri`, amount: PRICE.toString() } });
    await e.bi.track(atBi, { atom: { address: atom, canceller: names.bi } });
    expect(await e.bi.recover(atBi.id)).toBe('awaiting-party'); // the atom is cancelled; Bank BRI's lock is its own
    expect((await bi.atom(atom)).status).toBe('CANCELLED');
    expect(await bi.notoLock(f.srbi.noto, srbi.lockId)).toEqual({ active: false });
    expect(await bi.notoLock(f.rd.noto, rd.lockId)).toMatchObject({ active: true, prepared: true });

    const atBri = await e.bri.open({ operationType: 'test.dvp', businessReference: ref, parties: ['bi', 'bri'], signingIdentities: [briSettlement, names.bri], deadline: past(), dTradeMs: minutes(30) });
    await e.bri.track(atBri, { lock: { noto: f.rd.noto, lockId: rd.lockId, owner: briSettlement, amount: PRICE.toString(), cancelCall: rd.cancelCall } });
    await e.bri.track(atBri, { atom: { address: atom, canceller: names.bri } });
    expect(await until(() => e.bri.recover(atBri.id), (o) => o === 'cancelled' || o === 'escalated')).toBe('cancelled');
    expect(await bri.notoLock(f.rd.noto, rd.lockId)).toEqual({ active: false });
    expect(await until(() => e.bi.recover(atBi.id), (o) => o === 'cancelled' || o === 'escalated')).toBe('cancelled');

    await until(() => bi.notoBalance(f.srbi.noto, custodian), (b) => b === SRBI_MINTED.toString());
    await until(() => bri.notoBalance(f.rd.noto, briSettlement), (b) => b === RD_MINTED.toString());
    // Bank Mandiri, not a party, holds none of the prepared outputs.
    const mandiri = paladinAdapter(nodeOf('mandiri').paladinUrl);
    for (const noto of [f.srbi.noto, f.rd.noto]) expect(await mandiri.notoStates(noto, [...srbi.spendOutputs, ...rd.spendOutputs])).toEqual([]);
    evidence.oneLegDelegated = { atom, bi: await e.bi.get(atBi.id), bri: await e.bri.get(atBri.id) };
  }, minutes(15));

  test('a lock that was never prepared is recovered through the matching Noto path: prepare back to the owner, then §9.4', async () => {
    const ref = `${runId}-unprepared`;
    const { lockId } = await bri.lockNoto(`${ref}/rd/lock`, f.rd.noto, briSettlement, PRICE.toString());
    const e = engines();
    const a = await e.bri.open({ operationType: 'test.dvp', businessReference: ref, parties: ['bi', 'bri'], signingIdentities: [briSettlement], deadline: past(), dTradeMs: minutes(30) });
    await e.bri.track(a, { lock: { noto: f.rd.noto, lockId, owner: briSettlement, amount: PRICE.toString() } });

    expect(await until(() => e.bri.recover(a.id), (o) => o === 'cancelled' || o === 'escalated')).toBe('cancelled');
    expect(await bri.notoLock(f.rd.noto, lockId)).toEqual({ active: false });
    await until(() => bri.notoBalance(f.rd.noto, briSettlement), (b) => b === RD_MINTED.toString());
    evidence.unprepared = await e.bri.get(a.id);
  }, minutes(15));
});
