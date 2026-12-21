// S3 (spec §11.2): the Recovery Engine (#88, spec §9.3, §9.4, §9.9) on the devnet, each Organization's engine on its own
// node and database. A DvP between Bank Mandiri and Bank BRI stops with one leg delegated: Bank Mandiri's engine cancels the
// atom and leaves Bank BRI's undelegated lock to its owner, whose engine recovers it through delegate-to-self and the lock's
// cancelCall. Bank BCA, not a party, sees none of it.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { atomSigningIdentity } from '../src/atoms.ts';
import { lockPurposes, paladinAdapter, type PaladinAdapter } from '../src/paladin.ts';
import { recoveryEngine } from '../src/recovery.ts';
import { startStack } from '../test/stack.ts';
import { acceptedBy, besu, nodeOf, runId, saveEvidence } from './devnet.ts';
import { DENOMINATION, deploySettlementFixture, RD_MINTED, SRBI_ISSUED } from './settlement-fixture.ts';

const minutes = (n: number) => n * 60_000;
const NOMINAL = 2n * DENOMINATION;
const PRICE = 19_800_000_000n;
const mandiriHolding = 'mandiri.dfabi.holding';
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

describe('Recovery Engine on the devnet: Bank Mandiri and Bank BRI, Bank BCA as the non-party', () => {
  let mandiri: PaladinAdapter;
  let bri: PaladinAdapter;
  let f: Awaited<ReturnType<typeof deploySettlementFixture>>;
  let stacks: Awaited<ReturnType<typeof startStack>>[] = [];
  const evidence: Record<string, unknown> = { ticket: 88, runId };

  beforeAll(async () => {
    mandiri = paladinAdapter(nodeOf('mandiri').paladinUrl);
    bri = paladinAdapter(nodeOf('bri').paladinUrl);
    f = await deploySettlementFixture({ bi: paladinAdapter(nodeOf('bi').paladinUrl), bri, mandiri }, 'mandiri');
    stacks = await Promise.all([startStack('bank'), startStack('bank')]); // each Organization's own database
  }, minutes(25));

  afterAll(async () => {
    saveEvidence('88-recovery', evidence);
    await Promise.all([f?.biStack.stop(), ...stacks.map((s) => s.stop())]);
  });

  /** Each Organization's engine on its own node; the deadline has passed with the grace period, so recovery runs. */
  const engines = () => ({
    mandiri: recoveryEngine({ pool: stacks[0]!.pool, paladin: mandiri, log: stacks[0]!.app.log }),
    bri: recoveryEngine({ pool: stacks[1]!.pool, paladin: bri, log: stacks[1]!.app.log }),
  });
  const past = () => new Date(Date.now() - minutes(10));

  test('one leg delegated: Bank Mandiri cancels the atom, Bank BRI recovers its prepared, undelegated lock through §9.4; no hung lock', async () => {
    const ref = `${runId}-recovery`;
    const srbi = await mandiri.createTransferLock(`${ref}/srbi/lock`, f.srbi.noto, mandiriHolding, [{ to: 'bri.dfabi.holding@bri', amount: NOMINAL.toString() }], lockPurposes.DVP);
    const rd = await bri.createTransferLock(`${ref}/rd/lock`, f.rd.noto, briSettlement, [{ to: 'mandiri.rd.settlement@mandiri', amount: PRICE.toString() }], (await acceptedBy(mandiri, f.rd.noto, PRICE.toString())).data);
    const names = { mandiri: atomSigningIdentity('mandiri', ref), bri: atomSigningIdentity('bri', ref) };
    const ids = [await mandiri.resolveSigningIdentity(names.mandiri), await bri.resolveSigningIdentity(names.bri)];
    const now = Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);
    const { atom } = await mandiri.createAtom(`${ref}/atom`, f.contracts.atomFactoryAddress, names.mandiri, {
      kind: 'SECONDARY',
      seriesInstance: f.srbi.instanceId,
      rdInstance: f.rd.instanceId,
      deadline: now + 3600,
      tradeCommitment: `0x${'cd'.repeat(32)}`,
    }, [srbi, rd], ids, ids);
    await mandiri.delegateLock(`${ref}/srbi/delegate`, f.srbi.noto, mandiriHolding, srbi.lockId, atom);
    const e = engines();

    const atMandiri = await e.mandiri.open({ operationType: 'test.dvp', businessReference: ref, parties: ['mandiri', 'bri'], signingIdentities: [mandiriHolding, names.mandiri], deadline: past(), dTradeMs: minutes(30) });
    await e.mandiri.track(atMandiri, { lock: { noto: f.srbi.noto, lockId: srbi.lockId, owner: mandiriHolding, amount: NOMINAL.toString(), cancelCall: srbi.cancelCall } });
    await e.mandiri.track(atMandiri, { lock: { noto: f.rd.noto, lockId: rd.lockId, owner: `${briSettlement}@bri`, amount: PRICE.toString() } });
    await e.mandiri.track(atMandiri, { atom: { address: atom, canceller: names.mandiri } });
    expect(await e.mandiri.recover(atMandiri.id)).toBe('awaiting-party'); // the atom is cancelled; Bank BRI's lock is its own
    expect((await mandiri.atom(atom)).status).toBe('CANCELLED');
    expect(await mandiri.notoLock(f.srbi.noto, srbi.lockId)).toEqual({ active: false });
    expect(await mandiri.notoLock(f.rd.noto, rd.lockId)).toMatchObject({ active: true, prepared: true });

    const atBri = await e.bri.open({ operationType: 'test.dvp', businessReference: ref, parties: ['mandiri', 'bri'], signingIdentities: [briSettlement, names.bri], deadline: past(), dTradeMs: minutes(30) });
    await e.bri.track(atBri, { lock: { noto: f.rd.noto, lockId: rd.lockId, owner: briSettlement, amount: PRICE.toString(), cancelCall: rd.cancelCall } });
    await e.bri.track(atBri, { atom: { address: atom, canceller: names.bri } });
    expect(await until(() => e.bri.recover(atBri.id), (o) => o === 'cancelled' || o === 'escalated')).toBe('cancelled');
    expect(await bri.notoLock(f.rd.noto, rd.lockId)).toEqual({ active: false });
    expect(await until(() => e.mandiri.recover(atMandiri.id), (o) => o === 'cancelled' || o === 'escalated')).toBe('cancelled');

    await until(() => mandiri.notoBalance(f.srbi.noto, mandiriHolding), (b) => b === SRBI_ISSUED.toString());
    await until(() => bri.notoBalance(f.rd.noto, briSettlement), (b) => b === RD_MINTED.toString());
    // Bank BCA, not a party, holds none of the prepared outputs.
    const bca = paladinAdapter(nodeOf('bca').paladinUrl);
    for (const noto of [f.srbi.noto, f.rd.noto]) expect(await bca.notoStates(noto, [...srbi.spendOutputs, ...rd.spendOutputs])).toEqual([]);
    evidence.oneLegDelegated = { atom, mandiri: await e.mandiri.get(atMandiri.id), bri: await e.bri.get(atBri.id) };
  }, minutes(15));
});
