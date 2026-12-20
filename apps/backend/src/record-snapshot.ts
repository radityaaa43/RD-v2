// The Record Date snapshot on BI's notary node (spec §5.9 steps 1 and 2, T18-A, ADR-0010). Paladin has no historical state
// query, so ownership at the Checkpoint is a replay projection of canonical Noto history: every coin-moving event in
// (block, transaction index, log index) order, then the states left. Before the projection is used, the same replay up
// to the node's confirmed height is reconciled with the hook mirror; a mirror still waiting for the callback of a settled
// lock is lag, not a mismatch. If either fails, no holding comes out and Entitlements are not finalized. The Redemption
// Checkpoint (the `tradingCutoff`) uses the same function with its own instant.
import type { BesuAdapter } from './besu.ts';
import type { HookGroup, NotoHistory, PaladinAdapter } from './paladin.ts';

/** Why a snapshot cannot be taken now: retry later (`checkpoint-not-reached`, `mirror-lagging`) or investigate. */
export type SnapshotRefusalCode = 'checkpoint-not-reached' | 'mirror-lagging' | 'mirror-mismatch' | 'incomplete-state-set' | 'unknown-holder';

export class SnapshotRefusal extends Error {
  readonly code: SnapshotRefusalCode;
  readonly detail: Record<string, unknown>;

  constructor(code: SnapshotRefusalCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/** The Record Date Checkpoint instant, Besu seconds: 00:00:00 WIB on the day after the Record Date. */
export const checkpointInstant = (recordDate: string) => Date.parse(`${recordDate}T00:00:00+07:00`) / 1000 + 86_400;

export interface Checkpoint {
  blockNumber: number;
  blockHash: string;
  timestamp: number;
}

/** The last block before `instant`, once a block at or after it exists; null before then. */
async function checkpointBefore(besu: Pick<BesuAdapter, 'block'>, instant: number): Promise<Checkpoint | null> {
  const head = await besu.block('latest');
  if (head.timestamp < instant) return null;
  // Binary search: block `lo` is before the instant (genesis is), block `hi` is not.
  let [lo, hi] = [0, head.number];
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await besu.block(mid)).timestamp < instant) lo = mid;
    else hi = mid;
  }
  const b = await besu.block(lo);
  return { blockNumber: b.number, blockHash: b.hash, timestamp: b.timestamp };
}

interface Projection {
  /** Unlocked and locked raw amounts per owner (lowercase address), owners holding nothing left out. */
  owners: Map<string, { unlocked: bigint; locked: bigint }>;
  total: bigint;
  /** Live states this node does not hold. */
  missing: string[];
  /** Locks the replay saw end. */
  endedLocks: Set<string>;
}

/** The state set after every event up to `toBlock`, replayed in canonical order. */
function project(history: NotoHistory, toBlock: number): Projection {
  const events = history.events
    .filter((e) => e.blockNumber <= toBlock)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex);
  const live = new Map<string, boolean>(); // state id → locked
  const endedLocks = new Set<string>();
  for (const e of events) {
    for (const s of e.inputs) live.delete(s);
    for (const s of e.outputs) live.set(s, false);
    for (const s of e.lockedOutputs) live.set(s, true);
    if (e.endsLock) endedLocks.add(e.endsLock.toLowerCase());
  }
  const owners = new Map<string, { unlocked: bigint; locked: bigint }>();
  const missing: string[] = [];
  let total = 0n;
  for (const [id, locked] of live) {
    const state = history.states[id];
    if (!state) {
      missing.push(id);
      continue;
    }
    const owner = state.owner.toLowerCase();
    const held = owners.get(owner) ?? { unlocked: 0n, locked: 0n };
    held[locked ? 'locked' : 'unlocked'] += BigInt(state.amount);
    owners.set(owner, held);
    total += BigInt(state.amount);
  }
  for (const [owner, held] of owners) if (held.unlocked + held.locked === 0n) owners.delete(owner);
  return { owners, total, missing, endedLocks };
}

/** Whether units of `noto` sit in an open lock now, by what this node indexed. */
export async function anyLocked(paladin: Pick<PaladinAdapter, 'health' | 'notoHistory'>, noto: string) {
  const health = await paladin.health();
  if (!health.ok) throw new Error('the node does not answer');
  return [...project(await paladin.notoHistory(noto, health.blockHeight), health.blockHeight).owners.values()].some((held) => held.locked > 0n);
}

export interface SnapshotTarget {
  noto: string;
  group: HookGroup;
  hook: string;
  /** The Checkpoint instant, Besu seconds. */
  instant: number;
  /** Every Wallet that may hold the Series (lowercase address) and its beneficiary Organization. */
  holders: Map<string, string>;
}

export interface SnapshotHolding {
  organizationId: string;
  owner: string;
  /** Raw ledger units. */
  unlocked: string;
  locked: string;
}

export interface Snapshot {
  checkpoint: Checkpoint;
  /** Each holder's Nominal at the Checkpoint by Organization; empty Wallets left out. */
  holdings: SnapshotHolding[];
}

/** Ownership of a Series at the last block before `instant`, reconciled first. Throws a SnapshotRefusal when it cannot. */
export async function recordSnapshot(
  { paladin, besu }: { paladin: Pick<PaladinAdapter, 'health' | 'notoHistory' | 'hookMirror' | 'delegatedLocks'>; besu: Pick<BesuAdapter, 'block'> },
  t: SnapshotTarget,
): Promise<Snapshot> {
  const checkpoint = await checkpointBefore(besu, t.instant);
  const health = await paladin.health();
  if (!checkpoint || !health.ok || health.blockHeight < checkpoint.blockNumber) {
    throw new SnapshotRefusal('checkpoint-not-reached', 'The Checkpoint block is not final and indexed yet');
  }
  const history = await paladin.notoHistory(t.noto, health.blockHeight);

  // Reconciliation: the replay up to now against the hook mirror, which its callbacks moved independently.
  const now = project(history, health.blockHeight);
  if (now.missing.length > 0) throw new SnapshotRefusal('incomplete-state-set', 'The node does not hold every state of the replay', { missing: now.missing });
  const owners = [...now.owners.keys()].sort();
  const mirror = await paladin.hookMirror(t.group, t.hook, owners);
  const differing = owners
    .map((owner) => ({ owner, ledger: String(now.owners.get(owner)!.unlocked + now.owners.get(owner)!.locked), mirror: mirror.balances[owner] ?? '0' }))
    .filter((d) => d.ledger !== d.mirror);
  if (differing.length > 0 || mirror.totalSupply !== String(now.total)) {
    const detail = { ledgerTotal: String(now.total), mirrorTotal: mirror.totalSupply, owners: differing };
    const pending = (await paladin.delegatedLocks(t.group, t.hook)).some((lock) => now.endedLocks.has(lock.toLowerCase()));
    const moved = await paladin.health().then((h) => h.ok && h.blockHeight !== health.blockHeight);
    if (pending || moved) throw new SnapshotRefusal('mirror-lagging', 'The hook mirror is still catching up with the ledger', detail);
    throw new SnapshotRefusal('mirror-mismatch', 'The hook mirror disagrees with the replayed ledger', detail);
  }

  const at = project(history, checkpoint.blockNumber);
  if (at.missing.length > 0) throw new SnapshotRefusal('incomplete-state-set', 'The node does not hold every state at the Checkpoint', { missing: at.missing });
  const holdings: SnapshotHolding[] = [];
  for (const [owner, held] of [...at.owners].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const organizationId = t.holders.get(owner);
    if (organizationId === undefined) throw new SnapshotRefusal('unknown-holder', 'A holder at the Checkpoint is no Wallet of the configuration', { owner });
    holdings.push({ organizationId, owner, unlocked: String(held.unlocked), locked: String(held.locked) });
  }
  return { checkpoint, holdings: holdings.sort((a, b) => (a.organizationId < b.organizationId ? -1 : a.organizationId > b.organizationId ? 1 : 0)) };
}
