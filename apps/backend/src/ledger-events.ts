// Ledger event intake (spec §7.4): events from this Organization's own node, kept in ledger_event. The checkpoint is in the
// database, so events emitted while the backend or its node was away are read on the next poll; every event is stored
// once, so reading a block again has no second effect; a failed poll is simply tried again, which is the reconnect.
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';

export interface LedgerEvent {
  transactionHash: string;
  logIndex: number;
  blockNumber: number;
}

export interface LedgerListenerOptions<E extends LedgerEvent> {
  pool: pg.Pool;
  /**
   * What to listen to now: the checkpoint's name, the first block to read without a checkpoint, and how to read events from
   * a block on. Null while there is nothing to listen to.
   */
  source: () => Promise<{ listener: string; startBlock: number; read: (fromBlock: number) => Promise<E[]> } | null>;
  pollMs: number;
  log: FastifyBaseLogger;
}

/** The listener (and checkpoint) name of a Noto's `Transfer` events: every mint, transfer and burn of that Noto. */
export const notoTransfersListener = (noto: string) => `noto-transfer:${noto.toLowerCase()}`;

/** Polls `read` from the checkpoint and stores what it finds. */
export function ledgerListener<E extends LedgerEvent>({ pool, source, pollMs, log }: LedgerListenerOptions<E>) {
  async function sync() {
    const from = await source();
    if (!from) return;
    const { listener } = from;
    const { rows } = await pool.query<{ next_block: string }>('SELECT next_block FROM ledger_checkpoint WHERE listener = $1', [listener]);
    const fromBlock = rows[0] ? Number(rows[0].next_block) : from.startBlock;
    const events = await from.read(fromBlock);
    for (const e of events) {
      await pool.query(
        `INSERT INTO ledger_event (listener, transaction_hash, log_index, block_number, event) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [listener, e.transactionHash, e.logIndex, e.blockNumber, e],
      );
    }
    // The last block is read again next time: a block cut off by the read limit is finished then, and nothing is missed.
    const next = Math.max(fromBlock, ...events.map((e) => e.blockNumber));
    await pool.query(
      `INSERT INTO ledger_checkpoint (listener, next_block) VALUES ($1, $2)
       ON CONFLICT (listener) DO UPDATE SET next_block = greatest(ledger_checkpoint.next_block, excluded.next_block)`,
      [listener, next],
    );
  }

  let running: Promise<void> | undefined;
  let failures = 0;
  const poll = async () => {
    try {
      await sync();
      failures = 0;
    } catch (err) {
      // ponytail: a fixed alert threshold; tie it to the incident flow when #105 brings one.
      if (++failures === 100) log.error({ alert: 'ledger-listener-stuck', errorCategory: err instanceof Error ? err.name : 'unknown' }, 'ledger listener keeps failing');
      else log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'ledger listener poll failed');
    } finally {
      running = undefined;
    }
  };
  const tick = () => {
    running ??= poll();
  };
  let timer: NodeJS.Timeout | undefined;
  return {
    start() {
      tick();
      timer = setInterval(tick, pollMs);
    },
    /** Stops polling and waits for the poll in progress. */
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
