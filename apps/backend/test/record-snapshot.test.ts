// S1: the Record Date snapshot (spec §5.9 steps 1 and 2, T18-A, ADR-0010): the checkpoint is the last final Besu block
// before 00:00:00 WIB on the day after the Record Date; ownership at it is a replay projection of canonical Noto history,
// reconciled with the hook mirror first. If either fails, no holding comes out. The nodes are stand-ins answering from a
// scripted history; S3 runs the same function on the devnet (s3/coupon-event.test.ts).
import { describe, expect, it } from 'vitest';
import type { BesuAdapter } from '../src/besu.ts';
import type { NotoCoinEvent, PaladinAdapter } from '../src/paladin.ts';
import { checkpointInstant, recordSnapshot, SnapshotRefusal } from '../src/record-snapshot.ts';

const [bni, bri, mandiri, bca] = ['0xc0', '0xb1', '0xa2', '0xbc'].map((a) => a.padEnd(42, '0'));
const holders = new Map<string, string>([
  [bni!, 'bni'],
  [bri!, 'bri'],
  [mandiri!, 'mandiri'],
  [bca!, 'bca'],
]);
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const lock = id(0x10c);

/** Blocks 1..20 one minute apart; the instant falls between blocks 10 and 11. */
const genesis = 1_800_000_000;
const instant = genesis + 10 * 60 + 30;

let tx = 0;
const event = (blockNumber: number, e: Partial<NotoCoinEvent>): NotoCoinEvent => ({
  transactionHash: id(++tx),
  blockNumber,
  transactionIndex: 0,
  logIndex: 0,
  inputs: [],
  outputs: [],
  lockedOutputs: [],
  ...e,
});

/**
 * Block 2: 10 issued to BNI (state 1). Block 4: BNI sells 3 to BRI (states 2 to BRI, 3 change).
 * Block 6: BNI locks 4 for a DvP with Mandiri (locked state 4, change 5). Block 8: BRI locks its 3 for a trade
 * with BCA (locked state 6). Block 9: BNI's lock is spent to Mandiri (state 7): a final DvP. After the
 * checkpoint, block 12: BRI's lock is spent to BCA (state 8).
 */
const history = () => ({
  events: [
    event(2, { outputs: [id(1)] }),
    event(4, { inputs: [id(1)], outputs: [id(2), id(3)] }),
    event(6, { inputs: [id(3)], outputs: [id(5)], lockedOutputs: [id(4)] }),
    event(8, { inputs: [id(2)], lockedOutputs: [id(6)] }),
    event(9, { inputs: [id(4)], outputs: [id(7)], endsLock: id(0x4c) }),
    event(12, { inputs: [id(6)], outputs: [id(8)], endsLock: lock }),
  ],
  states: {
    [id(1)]: { owner: bni!, amount: '10' },
    [id(2)]: { owner: bri!, amount: '3' },
    [id(3)]: { owner: bni!, amount: '7' },
    [id(4)]: { owner: bni!, amount: '4' },
    [id(5)]: { owner: bni!, amount: '3' },
    [id(6)]: { owner: bri!, amount: '3' },
    [id(7)]: { owner: mandiri!, amount: '4' },
    [id(8)]: { owner: bca!, amount: '3' },
  } as Record<string, { owner: string; amount: string }>,
});

/** Holdings now (block 20): what the hook's callbacks leave in its mirror. */
const settledMirror = () => ({ [bni!]: '3', [mandiri!]: '4', [bca!]: '3' }) as Record<string, string>;

function nodes(o: { head?: number; indexed?: number; scripted?: ReturnType<typeof history>; mirror?: Record<string, string>; delegated?: string[] } = {}) {
  const head = o.head ?? 20;
  const scripted = o.scripted ?? history();
  const mirror = o.mirror ?? settledMirror();
  const paladin: Pick<PaladinAdapter, 'health' | 'notoHistory' | 'hookMirror' | 'delegatedLocks'> = {
    health: async () => ({ ok: true, node: 'bi', blockHeight: o.indexed ?? head }),
    notoHistory: async (_noto, toBlock) => ({ events: scripted.events.filter((e) => e.blockNumber <= toBlock), states: scripted.states }),
    hookMirror: async (_g, _h, owners) => ({
      totalSupply: String(Object.values(mirror).reduce((s, b) => s + BigInt(b), 0n)),
      balances: Object.fromEntries(owners.map((w) => [w, mirror[w] ?? '0'])),
    }),
    delegatedLocks: async () => o.delegated ?? [],
  };
  const besu: Pick<BesuAdapter, 'block'> = {
    block: async (n) => {
      const number = n === 'latest' ? head : n;
      return { number, hash: id(0xb000 + number), timestamp: genesis + number * 60 };
    },
  };
  return { paladin, besu };
}

const target = { noto: '0xn0', group: { id: 'g', address: '0xg' }, hook: '0xh0', holders };
const refusal = (p: Promise<unknown>) => p.then(() => null, (err: unknown) => (err instanceof SnapshotRefusal ? err.code : err));

describe('Record Date checkpoint', () => {
  it('is 00:00:00 WIB on the day after the Record Date', () => {
    expect(new Date(checkpointInstant('2027-09-13') * 1000).toISOString()).toBe('2027-09-13T17:00:00.000Z');
  });

  it('is the last final block before that instant', async () => {
    const snapshot = await recordSnapshot(nodes(), { ...target, instant });
    expect(snapshot.checkpoint).toEqual({ blockNumber: 10, blockHash: id(0xb000 + 10), timestamp: genesis + 600 });
  });

  it('is not taken before a block at or after the instant is final and indexed', async () => {
    expect(await refusal(recordSnapshot(nodes({ head: 10 }), { ...target, instant }))).toBe('checkpoint-not-reached');
    expect(await refusal(recordSnapshot(nodes({ indexed: 9 }), { ...target, instant }))).toBe('checkpoint-not-reached');
  });
});

describe('Ownership at the checkpoint', () => {
  it('follows the checkpoint table: unlocked to its owner, locked to the lock owner, a final DvP to the new owner', async () => {
    const { holdings } = await recordSnapshot(nodes(), { ...target, instant });
    expect(holdings).toEqual([
      { organizationId: 'bni', owner: bni, unlocked: '3', locked: '0' },
      { organizationId: 'bri', owner: bri, unlocked: '0', locked: '3' },
      { organizationId: 'mandiri', owner: mandiri, unlocked: '4', locked: '0' },
    ]);
  });

  it('orders events by block, transaction index and log index, whatever order the node returns them in', async () => {
    const scripted = history();
    scripted.events.reverse();
    // Two events in one block: the second spends what the first created.
    scripted.events.push(event(10, { transactionIndex: 1, inputs: [id(9)], outputs: [id(10)] }), event(10, { transactionIndex: 0, inputs: [id(7)], outputs: [id(9)] }));
    scripted.states[id(9)] = { owner: bca!, amount: '4' };
    scripted.states[id(10)] = { owner: bri!, amount: '4' };
    const mirror = { ...settledMirror(), [mandiri!]: '0', [bri!]: '4' };
    const { holdings } = await recordSnapshot(nodes({ scripted, mirror }), { ...target, instant });
    expect(holdings).toEqual([
      { organizationId: 'bni', owner: bni, unlocked: '3', locked: '0' },
      { organizationId: 'bri', owner: bri, unlocked: '4', locked: '3' },
    ]);
  });

  it('serves any checkpoint instant, such as a Redemption trading cutoff', async () => {
    // Before block 5 (instant between 4 and 5): BNI's 7 and the 3 it sold BRI in block 4.
    const { checkpoint, holdings } = await recordSnapshot(nodes(), { ...target, instant: genesis + 4 * 60 + 1 });
    expect(checkpoint.blockNumber).toBe(4);
    expect(holdings).toEqual([
      { organizationId: 'bni', owner: bni, unlocked: '7', locked: '0' },
      { organizationId: 'bri', owner: bri, unlocked: '3', locked: '0' },
    ]);
  });
});

describe('Reconciliation before the checkpoint is used', () => {
  it('fails on a hook mirror that disagrees with the replayed ledger', async () => {
    expect(await refusal(recordSnapshot(nodes({ mirror: { ...settledMirror(), [bca!]: '2' } }), { ...target, instant }))).toBe('mirror-mismatch');
  });

  it('treats a mirror waiting for the callback of a settled lock as lag, not a mismatch', async () => {
    // BRI's lock was spent on Noto in block 12; the hook still holds it as delegated and BRI's 3 as locked.
    const lagging = { ...settledMirror(), [bca!]: '0', [bri!]: '3' };
    expect(await refusal(recordSnapshot(nodes({ mirror: lagging, delegated: [lock] }), { ...target, instant }))).toBe('mirror-lagging');
  });

  it('fails when a state of the projection is missing: the state set is not complete', async () => {
    const scripted = history();
    delete scripted.states[id(6)];
    expect(await refusal(recordSnapshot(nodes({ scripted }), { ...target, instant }))).toBe('incomplete-state-set');
  });

  it('fails on a holder that is no Organization of the configuration', async () => {
    const stranger = '0x5e'.padEnd(42, '0');
    const scripted = history();
    scripted.states[id(2)] = { owner: stranger, amount: '3' };
    scripted.states[id(6)] = { owner: stranger, amount: '3' };
    expect(await refusal(recordSnapshot(nodes({ scripted }), { ...target, instant }))).toBe('unknown-holder');
  });
});
