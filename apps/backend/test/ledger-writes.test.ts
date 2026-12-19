import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentLedgerKey, ledgerWrite } from '../src/ledger-writes.ts';
import { startStack } from './stack.ts';

/** A node as s3/rd-policy.test.ts found it: a reverted key answers the same revert for good. */
function node() {
  const answers = new Map<string, string>();
  return { refusal: null as string | null, keys: [] as string[], async send(key: string) {
    const known = answers.get(key);
    if (known) throw new Error(known);
    this.keys.push(key);
    if (this.refusal) {
      answers.set(key, `${key}: reverted: ${this.refusal}`);
      throw new Error(answers.get(key));
    }
    return key;
  } };
}

describe('ledger writes outside the Recovery Engine', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(() => stack?.stop());

  const rowOf = async (key: string) =>
    (await stack.pool.query<{ refusals: number; wait: number; incident_id: string | null }>('SELECT refusals, extract(epoch FROM next_attempt_at - now())::float AS wait, incident_id FROM ledger_write WHERE write_key = $1', [key])).rows[0]!;
  const due = (key: string) => stack.pool.query('UPDATE ledger_write SET next_attempt_at = now() WHERE write_key = $1', [key]);
  const refuseTimes = async (n: ReturnType<typeof node>, key: string, times: number, options = {}) => {
    for (let i = 0; i < times; i++) {
      await expect(ledgerWrite(stack.pool, key, (k) => n.send(k), options)).rejects.toThrow(/reverted/);
      await due(key);
    }
  };

  it('sends a refused write again under a new key, and keeps the key of one that landed', async () => {
    const [n, key] = [node(), `test/${randomUUID()}`];
    n.refusal = 'WalletFrozen';
    await expect(ledgerWrite(stack.pool, key, (k) => n.send(k))).rejects.toThrow(/WalletFrozen/);
    n.refusal = null;
    // Not before its time: nothing is sent.
    await expect(ledgerWrite(stack.pool, key, (k) => n.send(k))).rejects.toThrow(/not sent again before/);
    expect(n.keys).toEqual([key]);
    await due(key);
    expect(await ledgerWrite(stack.pool, key, (k) => n.send(k))).toBe(`${key}/retry-1`);
    expect(await ledgerWrite(stack.pool, key, (k) => n.send(k))).toBe(`${key}/retry-1`);
    expect(await currentLedgerKey(stack.pool, key)).toBe(`${key}/retry-1`);
  });

  it('keeps the key when the reply is lost', async () => {
    const key = `test/${randomUUID()}`;
    await expect(ledgerWrite(stack.pool, key, async (k) => Promise.reject(new Error(`${k}: no receipt within 120s`)))).rejects.toThrow(/no receipt/);
    expect(await currentLedgerKey(stack.pool, key)).toBe(key);
  });

  it('waits longer after each refusal, stops at the fifth with an incident, and starts again once it is resolved', async () => {
    const [n, key] = [node(), `test/${randomUUID()}`];
    n.refusal = 'WalletFrozen';
    for (const minutes of [1, 2, 4, 8, 16]) {
      await expect(ledgerWrite(stack.pool, key, (k) => n.send(k))).rejects.toThrow(/WalletFrozen/);
      expect((await rowOf(key)).wait / 60).toBeCloseTo(minutes, 0);
      await due(key);
    }
    n.refusal = null;
    await expect(ledgerWrite(stack.pool, key, (k) => n.send(k))).rejects.toThrow(/stopped after 5 refusals/);
    expect(n.keys).toHaveLength(5);
    const { incident_id } = await rowOf(key);
    expect((await stack.pool.query('SELECT kind, status FROM incident WHERE id = $1', [incident_id])).rows).toEqual([{ kind: 'ledger-write-refused', status: 'OPEN' }]);

    await stack.pool.query(`UPDATE incident SET status = 'RESOLVED' WHERE id = $1`, [incident_id]);
    expect(await ledgerWrite(stack.pool, key, (k) => n.send(k))).toBe(`${key}/retry-5`);
  });

  it('counts anew after its incident is resolved, and raises another', async () => {
    const [n, key] = [node(), `test/${randomUUID()}`];
    n.refusal = 'WalletFrozen';
    await refuseTimes(n, key, 5);
    const first = (await rowOf(key)).incident_id;
    await stack.pool.query(`UPDATE incident SET status = 'RESOLVED' WHERE id = $1`, [first]);
    await refuseTimes(n, key, 1);
    expect(await rowOf(key)).toMatchObject({ refusals: 1, incident_id: null });
    await refuseTimes(n, key, 4);
    const second = (await rowOf(key)).incident_id;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it('never counts a refusal that says to wait', async () => {
    const [n, key] = [node(), `test/${randomUUID()}`];
    n.refusal = 'SeriesPaused';
    await refuseTimes(n, key, 7);
    expect(await rowOf(key)).toMatchObject({ refusals: 0, incident_id: null });
    n.refusal = null;
    expect(await ledgerWrite(stack.pool, key, (k) => n.send(k))).toBe(`${key}/retry-7`);
  });

  it('never stops a safety write: the incident is raised and it goes on', async () => {
    const [n, key] = [node(), `test/${randomUUID()}`];
    n.refusal = 'InvalidPolicyVersion';
    await refuseTimes(n, key, 8, { safety: true });
    expect((await rowOf(key)).incident_id).not.toBeNull();
    n.refusal = null;
    expect(await ledgerWrite(stack.pool, key, (k) => n.send(k), { safety: true })).toBe(`${key}/retry-8`);
  });
});
