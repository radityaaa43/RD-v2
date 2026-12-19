// RD Issuance when things go wrong (#80, spec §5.2, §7.3, §9.1 to §9.3, FR-03, FR-14, AC-03.3) at S1: duplicates have one
// effect, a timeout is UNKNOWN until canonical state decides it, and a debit is compensated only after its void.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock } from './peer-stack.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';

describe('RD Issuance failure handling and recovery', () => {
  let env: Awaited<ReturnType<typeof startIssuanceStacks>>;
  /** The next Mock RTGS movement books, then its reply is lost. */
  let loseRtgsReply = false;
  /** Another movement of Rp0.01 takes the next reference first. */
  let takeReference = false;
  let asked = 0;
  beforeAll(async () => {
    env = await startIssuanceStacks((adapter) => ({
      ...adapter,
      async move(request) {
        asked++;
        if (takeReference) {
          takeReference = false;
          await adapter.move({ ...request, amount: '100' });
        }
        const confirmation = await adapter.move(request);
        if (loseRtgsReply) {
          loseRtgsReply = false;
          throw new Error('Mock RTGS reply lost (scripted)');
        }
        return confirmation;
      },
    }));
  });
  afterAll(async () => env?.stop());

  const mints = () => env.ledger.minters.get(env.hook)?.length ?? 0;
  const entriesOf = async (reference: string) => (await env.mockRtgs.entries(100)).items.filter((e) => e.reference === reference);

  it('books one debit when the Mock RTGS reply is lost and the movement is asked for again', async () => {
    loseRtgsReply = true;
    const giroBefore = await env.giro();
    const requestId = await env.requestIssuance('600000000');
    await env.bri.deliver();
    await env.bi.process();

    const issued = await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(loseRtgsReply).toBe(false);
    const entries = await entriesOf(issued.conversionReference!);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'debit', account: 'giro.bri', amount: '-600000000' }),
        expect.objectContaining({ type: 'debit', account: 'bi.rd.technical', amount: '600000000' }),
      ]),
    );
    expect(await env.giro()).toBe(giroBefore - 600000000n);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('rejects the issuance when Mock RTGS refuses the debit outside its service hours', async () => {
    const hours = (open: boolean) => env.rtgs.app.inject({ method: 'PUT', url: '/v1/service-hours', headers: env.rtgs.auth, payload: { open } });
    await hours(false);
    const giroBefore = await env.giro();
    const requestId = await env.requestIssuance('600000000');
    await env.bri.deliver();
    await env.bi.process();

    const refused = await env.biUntil(requestId, (c) => c.status === 'REJECTED');
    await hours(true);

    expect(refused.failure).toMatch(/outside its service hours/);
    expect(await env.giro()).toBe(giroBefore);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('mints once when the mint reached the ledger but its reply was lost', async () => {
    env.biScript.interrupt = { method: 'mintNoto', after: true };
    const before = mints();
    const requestId = await env.requestIssuance('700000000');
    await env.bri.deliver();
    await env.bi.process();

    const issued = await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(env.biScript.interrupt).toBeUndefined();
    expect(mints()).toBe(before + 1);
    expect(env.ledger.transfers.filter((t) => t.transactionHash === issued.ledger!.transactionHash)).toHaveLength(1);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('gives a duplicate conversion.request no second debit or mint', async () => {
    const before = mints();
    const request = { requestId: randomUUID(), conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '800000000' };
    await env.sendRequest(request);
    await env.sendRequest(request);
    await env.bi.process();

    const issued = await env.biUntil(request.requestId, (c) => c.status === 'ISSUED');
    expect(await env.atBi(request.requestId)).toHaveLength(1);
    expect((await entriesOf(issued.conversionReference!)).filter((e) => e.account === 'giro.bri')).toHaveLength(1);
    expect(mints()).toBe(before + 1);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('answers a duplicate conversion.request with the same Conversion Reference, before the outcome (#79)', async () => {
    env.ledger.ledgerBarrierClosed = true; // keeps the issuance short of its outcome
    const requestId = await env.requestIssuance('670000000');
    await env.bri.deliver();
    await env.bi.process();
    const held = await env.biUntil(requestId, (c) => c.status === 'MINT_PENDING');
    expect((await env.atBri(requestId))?.conversionReference).toBeNull();

    await env.sendRequest({ requestId, conversionType: 'ISSUANCE', wallet: 'bri.rd.settlement', amount: '670000000' });
    await env.bi.process();
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(requestId)).toMatchObject({ conversionReference: held.conversionReference, status: expect.not.stringMatching(/ISSUED|VOIDED/) });
    expect(await env.atBi(requestId)).toHaveLength(1);

    env.ledger.ledgerBarrierClosed = false;
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    await env.bi.deliver();
    await env.bri.process();
  });

  it('holds a timed-out mint as UNKNOWN, never resubmits it under a new key, and settles it from canonical state (T28)', async () => {
    env.biScript.queue = 'mintNoto'; // the mint waits in the node's queue: its submission times out
    const before = mints();
    const requestId = await env.requestIssuance('400000000');
    await env.bri.deliver();
    await env.bi.process();

    const unknown = await env.biUntil(requestId, (c) => c.attempt?.status === 'UNKNOWN');
    expect(unknown).toMatchObject({ status: 'MINT_PENDING', ledger: null });
    expect(unknown.attempt).toMatchObject({ attemptNumber: 1, idempotencyKeys: { mint: `conversion/${unknown.id}/mint` } });
    await new Promise((r) => setTimeout(r, 200)); // polls query the node; none submits again
    expect(env.ledger.queued.size).toBe(1);
    expect((await env.atBi(requestId))[0]!.attempt!.status).toBe('UNKNOWN');

    env.biScript.queue = undefined;
    env.ledger.flush(); // the queued mint lands after all

    const issued = await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(issued.attempt).toMatchObject({ status: 'SETTLED', idempotencyKeys: unknown.attempt!.idempotencyKeys });
    expect(issued.ledger).toMatchObject({ transactionHash: issued.attempt!.transactions.mint!.transactionHash });
    expect(mints()).toBe(before + 1);
    await env.bi.deliver();
    await env.bri.process();
  });

  /** An issuance whose mint waits in BI's queue: debited, registered, its mint UNKNOWN. */
  const stuckIssuance = async (amount: string) => {
    env.biScript.queue = 'mintNoto';
    const requestId = await env.requestIssuance(amount);
    await env.bri.deliver();
    await env.bi.process();
    const stuck = await env.biUntil(requestId, (c) => c.attempt?.status === 'UNKNOWN');
    env.biScript.queue = undefined;
    return stuck;
  };
  /** Moves the clock past the conversion settlement time limit (15 minutes) until BI escalates. */
  const overdue = async (requestId: string) => {
    clock.offsetMs = 16 * 60_000;
    try {
      return await env.biUntil(requestId, (c) => c.overdueAt !== null);
    } finally {
      clock.offsetMs = 0;
    }
  };

  it('holds a mint the ledger barrier reverts and issues it once the barrier opens, never failing the issuance (§9.6)', async () => {
    env.ledger.ledgerBarrierClosed = true;
    const before = mints();
    const requestId = await env.requestIssuance('650000000');
    await env.bri.deliver();
    await env.bi.process();

    const held = await env.biUntil(requestId, (c) => c.status === 'MINT_PENDING' && /ledger barrier/.test(c.failure ?? ''));
    expect(held.attempt).toMatchObject({ status: 'PENDING' });
    env.ledger.ledgerBarrierClosed = false;
    await env.bi.process();
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(mints()).toBe(before + 1);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('holds a debited issuance whose mint the conversion pause reverts, and issues it once the pause lifts (§5.4)', async () => {
    const hook = env.ledger.hooks.get(env.hook)!;
    hook.conversionPaused = true; // set on the hook after BI accepted and debited the issuance
    const before = mints();
    const requestId = await env.requestIssuance('660000000');
    await env.bri.deliver();
    await env.bi.process();

    const held = await env.biUntil(requestId, (c) => c.status === 'MINT_PENDING' && /conversion pause/.test(c.failure ?? ''));
    expect(held.attempt).toMatchObject({ status: 'PENDING' });
    hook.conversionPaused = false;
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    expect(mints()).toBe(before + 1);
    await env.bi.deliver();
    await env.bri.process();
  });

  it('stops a debited issuance once RD is COMPROMISED: no mint is sent; void and reversal stay open (§5.11, §8.7)', async () => {
    const hook = env.ledger.hooks.get(env.hook)!;
    hook.conversionPaused = true; // holds the issuance at MINT_PENDING, registered and debited
    const before = mints();
    const requestId = await env.requestIssuance('670000000');
    await env.bri.deliver();
    await env.bi.process();
    await env.biUntil(requestId, (c) => c.status === 'MINT_PENDING' && /conversion pause/.test(c.failure ?? ''));

    await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'COMPROMISED' WHERE series_code = 'RD'`);
    try {
      hook.conversionPaused = false; // the hook would take the mint now: the backend must not send it
      const stopped = await env.biUntil(requestId, (c) => /COMPROMISED/.test(c.failure ?? ''));
      expect(stopped).toMatchObject({ status: 'MINT_PENDING', attempt: { status: 'PENDING' } });
      await new Promise((r) => setTimeout(r, 200));
      expect(mints()).toBe(before);
    } finally {
      await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'ACTIVE' WHERE series_code = 'RD'`);
    }
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    await env.bi.deliver();
    await env.bri.process();
  });

  it('holds the mint when RD becomes COMPROMISED after the step began, before the mint is sent (§5.11, §8.7)', async () => {
    const before = mints();
    const mark = (status: string) => env.bi.stack.pool.query(`UPDATE asset_instance SET status = $1 WHERE series_code = 'RD'`, [status]);
    const requestId = await env.requestIssuance('680000000');
    env.biScript.onTransaction = async (key) => key.endsWith('/mint') && mark('COMPROMISED');
    try {
      await env.bri.deliver();
      await env.bi.process();
      const held = await env.biUntil(requestId, (c) => /COMPROMISED/.test(c.failure ?? '') || c.status === 'ISSUED');
      expect(held.status).toBe('MINT_PENDING');
      expect(mints()).toBe(before);
    } finally {
      delete env.biScript.onTransaction;
      await mark('ACTIVE');
    }
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    await env.bi.deliver();
    await env.bri.process();
  });

  it('escalates an issuance past the conversion settlement time limit without reading it as failure', async () => {
    const stuck = await stuckIssuance('900000000');
    expect(stuck.actions).toEqual([]); // nothing to compensate yet: the mint may still land

    expect(stuck.attempt).toMatchObject({ parties: ['bri', 'bi'], policy: { dTradeMs: null, recoveryGracePeriodMs: 300_000 }, escalatedAt: null });

    const escalated = await overdue(stuck.requestId);
    expect(escalated).toMatchObject({ status: 'MINT_PENDING', attempt: { status: 'UNKNOWN', escalatedAt: expect.any(String) }, actions: ['request-void'] });
    await new Promise((r) => setTimeout(r, 100));
    expect(await env.mockRtgs.find('reversal', stuck.conversionReference!)).toBeNull();
    expect(env.ledger.hooks.get(env.hook)!.references.get(stuck.commitment!)!.status).toBe('REGISTERED');

    // Bank BRI sees the escalation; its request is not refused.
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'ISSUANCE_REQUESTED', overdueAt: expect.any(String), actions: [] });

    env.ledger.flush(); // the late mint lands: still a valid outcome
    expect(await env.biUntil(stuck.requestId, (c) => c.status === 'ISSUED')).toMatchObject({ attempt: { status: 'SETTLED' }, actions: [] });
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'ISSUED' });
  });

  /** A BI Operator asks for a compensation step; returns the response. */
  const ask = (operation: 'rd.issuance.void' | 'rd.issuance.reversal', conversionId: string) =>
    env.bi.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...env.biOperator, payload: { operation, payload: { conversionId } } });
  const decide = (instructionId: string, decision: 'approve' | 'reject', session = env.biApprover) =>
    env.bi.stack.app.inject({ method: 'POST', url: `/v1/instructions/${instructionId}/${decision}`, ...session });
  const referenceIn = (commitment: string) => env.ledger.hooks.get(env.hook)!.references.get(commitment)!.status;

  it('voids before it compensates: the void and the reversal each need maker-checker, and the queued mint then fails (AC-03.3, T14-A)', async () => {
    const stuck = await stuckIssuance('1100000000');
    expect((await ask('rd.issuance.void', stuck.id)).statusCode).toBe(409); // not overdue, its mint may still land
    await overdue(stuck.requestId);
    const giroBefore = await env.giro();
    const before = mints();

    const voidAsked = await ask('rd.issuance.void', stuck.id);
    expect(voidAsked.statusCode).toBe(201);
    expect((await decide(voidAsked.json().id, 'approve', env.biOperator)).statusCode).toBe(403); // never by its maker
    await new Promise((r) => setTimeout(r, 100));
    expect(referenceIn(stuck.commitment!)).toBe('REGISTERED'); // nothing happens before a BI Approver approves
    expect((await decide(voidAsked.json().id, 'approve')).json()).toMatchObject({ status: 'approved', from: 'bi.rd.conversion.registrar' });

    const voided = await env.biUntil(stuck.requestId, (c) => c.status === 'VOIDED');
    expect(referenceIn(stuck.commitment!)).toBe('VOIDED');
    expect(voided).toMatchObject({ attempt: { status: 'CANCELLED' }, actions: ['request-reversal'] });
    expect(await env.mockRtgs.find('reversal', stuck.conversionReference!)).toBeNull(); // the void alone moves no money
    expect(await env.giro()).toBe(giroBefore);

    env.ledger.flush(); // the queued mint reaches the ledger after the void, and fails there
    expect(env.ledger.failures.get(stuck.attempt!.idempotencyKeys.mint!)).toMatch(/InvalidReference/);
    expect(mints()).toBe(before);
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'VOIDED' });

    const reversalAsked = await ask('rd.issuance.reversal', stuck.id);
    expect(reversalAsked.statusCode).toBe(201);
    await new Promise((r) => setTimeout(r, 100));
    expect(await env.mockRtgs.find('reversal', stuck.conversionReference!)).toBeNull();
    expect((await decide(reversalAsked.json().id, 'approve')).statusCode).toBe(200);

    const compensated = await env.biUntil(stuck.requestId, (c) => c.status === 'COMPENSATED');
    expect(compensated.history.map((h) => h.status)).toEqual([
      'ISSUANCE_REQUESTED',
      'FUNDING_PENDING',
      'FUNDED',
      'MINT_PENDING',
      'VOID_PENDING',
      'VOIDED',
      'REVERSAL_PENDING',
      'COMPENSATED',
    ]);
    expect(compensated.actions).toEqual([]);
    expect(await env.mockRtgs.find('reversal', stuck.conversionReference!)).toMatchObject({ account: 'giro.bri', amount: '1100000000' });
    expect(await env.giro()).toBe(giroBefore + 1100000000n);
    expect(mints()).toBe(before);
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'COMPENSATED', failure: expect.stringMatching(/reversed/) });
    expect((await ask('rd.issuance.reversal', stuck.id)).statusCode).toBe(409); // compensated once
  });

  it('settles as ISSUED when the mint lands before the void: the void reverts and nothing is compensated (T14-A)', async () => {
    const stuck = await stuckIssuance('1200000000');
    await overdue(stuck.requestId);
    const voidAsked = await ask('rd.issuance.void', stuck.id);
    env.biScript.queue = 'sendToHook'; // the void queues behind the mint
    expect((await decide(voidAsked.json().id, 'approve')).statusCode).toBe(200);
    await env.biUntil(stuck.requestId, (c) => c.status === 'VOID_PENDING' && env.ledger.queued.size === 2);
    env.biScript.queue = undefined;

    env.ledger.flush(); // the mint lands, then the void reverts on the used reference
    const issued = await env.biUntil(stuck.requestId, (c) => c.status === 'ISSUED');
    expect(referenceIn(stuck.commitment!)).toBe('USED');
    expect(env.ledger.failures.get(stuck.attempt!.idempotencyKeys.void!)).toMatch(/InvalidReference/);
    expect(issued).toMatchObject({ attempt: { status: 'SETTLED' }, actions: [] });
    expect(issued.history.map((h) => h.status).slice(-3)).toEqual(['VOID_PENDING', 'MINT_PENDING', 'ISSUED']);
    expect((await ask('rd.issuance.reversal', stuck.id)).statusCode).toBe(409);
    expect(await env.mockRtgs.find('reversal', stuck.conversionReference!)).toBeNull();
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'ISSUED' });
  });

  it('shows a reverted mint and its reason together, never one without the other', async () => {
    const stuck = await stuckIssuance('1250000000');
    env.ledger.hooks.get(env.hook)!.references.get(stuck.commitment!)!.amount = '1'; // the hook will refuse this mint
    // Hold the conversion row: BI's run records the reverted mint and then blocks on writing its reason.
    const holder = await env.bi.stack.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM conversion WHERE id = $1 FOR UPDATE', [stuck.id]);
      env.ledger.flush();
      const { rows } = await holder.query('SELECT pg_backend_pid() AS pid');
      await until(async () => (await holder.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [rows[0].pid])).rowCount, (n) => !!n);

      expect((await env.atBi(stuck.requestId))[0]!.attempt!.status).toBe('UNKNOWN');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const failed = await env.biUntil(stuck.requestId, (c) => c.attempt?.status === 'FAILED');
    expect(failed.failure).toMatch(/reverted/);
  });

  it('never resubmits a reverted mint; BI may compensate it at once, and the bank sees the outcome', async () => {
    const stuck = await stuckIssuance('1300000000');
    env.ledger.hooks.get(env.hook)!.references.get(stuck.commitment!)!.amount = '1'; // the hook will refuse this mint
    env.ledger.flush();

    const failed = await env.biUntil(stuck.requestId, (c) => c.attempt?.status === 'FAILED');
    expect(failed).toMatchObject({ status: 'MINT_PENDING', overdueAt: null, actions: ['request-void'], failure: expect.stringMatching(/reverted/) });
    const submissions = () => env.biScript.submitted!.filter((m) => m === 'mintNoto').length;
    const submitted = submissions();
    await new Promise((r) => setTimeout(r, 100)); // polls see the reverted mint; none sends it again
    expect(submissions()).toBe(submitted);
    expect(env.ledger.failures.get(stuck.attempt!.idempotencyKeys.mint!)).toMatch(/ReferenceMismatch/);

    const voidAsked = await ask('rd.issuance.void', stuck.id);
    expect((await decide(voidAsked.json().id, 'approve')).statusCode).toBe(200);
    await env.biUntil(stuck.requestId, (c) => c.status === 'VOIDED');
    const reversalAsked = await ask('rd.issuance.reversal', stuck.id);
    expect((await decide(reversalAsked.json().id, 'approve')).statusCode).toBe(200);
    await env.biUntil(stuck.requestId, (c) => c.status === 'COMPENSATED');
    await env.bi.deliver();
    await env.bri.process();
    expect(await env.atBri(stuck.requestId)).toMatchObject({ status: 'COMPENSATED' });
  });

  const compensate = async (operation: 'rd.issuance.void' | 'rd.issuance.reversal', conversionId: string) => {
    const asked_ = await ask(operation, conversionId);
    expect(asked_.statusCode, asked_.body).toBe(201);
    expect((await decide(asked_.json().id, 'approve')).statusCode).toBe(200);
  };
  /** An issuance debited, its registration refused for as long as `refuse` matches the key. */
  const unregistered = async (amount: string, refuse = /\/register/) => {
    env.biScript.refuse = refuse;
    const requestId = await env.requestIssuance(amount);
    await env.bri.deliver();
    await env.bi.process();
    return env.biUntil(requestId, (c) => c.status === 'FUNDED' && /reverted/.test(c.failure ?? ''));
  };
  const retryNow = (id: string) => env.bi.stack.pool.query('UPDATE ledger_write SET next_attempt_at = now() WHERE write_key = $1', [`conversion/${id}/register`]);
  const outcomeAtBri = async (requestId: string) => {
    await env.bi.deliver();
    await env.bri.process();
    return env.atBri(requestId);
  };

  it('registers again after the hook refused the registration of a debit, and issues with that one debit', async () => {
    const giroBefore = await env.giro();
    const refused = await unregistered('1310000000', /\/register$/);
    await retryNow(refused.id);

    await env.biUntil(refused.requestId, (c) => c.status === 'ISSUED');
    expect(await env.giro()).toBe(giroBefore - 1310000000n);
    expect(await outcomeAtBri(refused.requestId)).toMatchObject({ status: 'ISSUED' });
  });

  it('returns a debit whose registration the hook refused: each step under maker-checker, no void sent, no RD issued', async () => {
    const [giroBefore, before] = [await env.giro(), mints()];
    const refused = await unregistered('1320000000');
    expect((await ask('rd.issuance.void', refused.id)).statusCode).toBe(409); // not overdue: it is still retried
    expect(await overdue(refused.requestId)).toMatchObject({ status: 'FUNDED', actions: ['request-void'] });

    await compensate('rd.issuance.void', refused.id);
    expect(await env.biUntil(refused.requestId, (c) => c.status === 'VOIDED')).toMatchObject({ attempt: { status: 'CANCELLED' }, actions: ['request-reversal'] });
    expect(await env.giro()).toBe(giroBefore - 1320000000n);
    env.biScript.refuse = undefined; // the hook would take the registration now: none is sent any more
    await retryNow(refused.id);
    await compensate('rd.issuance.reversal', refused.id);
    const compensated = await env.biUntil(refused.requestId, (c) => c.status === 'COMPENSATED');

    expect(compensated.history.map((h) => h.status)).toEqual(['ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'VOID_PENDING', 'VOIDED', 'REVERSAL_PENDING', 'COMPENSATED']);
    expect(await env.giro()).toBe(giroBefore);
    expect(mints()).toBe(before);
    expect(env.ledger.hooks.get(env.hook)!.references.has(refused.commitment!)).toBe(false);
    expect([...env.ledger.receipts.keys(), ...env.ledger.failures.keys()]).not.toContain(refused.attempt!.idempotencyKeys.void);
    expect(await outcomeAtBri(refused.requestId)).toMatchObject({ status: 'COMPENSATED', failure: expect.stringMatching(/never registered/) });
  });

  it('waits for a registration still in the queue before it voids, then voids it on the ledger', async () => {
    const before = mints();
    env.biScript.queue = 'sendToHook';
    const requestId = await env.requestIssuance('1330000000');
    await env.bri.deliver();
    await env.bi.process();
    const stuck = await env.biUntil(requestId, (c) => c.status === 'FUNDED' && env.ledger.queued.size === 1);
    env.biScript.queue = undefined;
    await overdue(requestId);

    await compensate('rd.issuance.void', stuck.id);
    await env.biUntil(requestId, (c) => c.status === 'VOID_PENDING' && /the void waits for its outcome/.test(c.failure ?? ''));
    env.ledger.flush();

    await env.biUntil(requestId, (c) => c.status === 'VOIDED');
    expect(referenceIn(stuck.commitment!)).toBe('VOIDED');
    expect(mints()).toBe(before);
    expect(await outcomeAtBri(requestId)).toMatchObject({ status: 'VOIDED' });
  });

  it('keeps a void approved while the registration is being sent: the reference is voided, never minted', async () => {
    const before = mints();
    const refused = await unregistered('1340000000', /\/register$/);
    await overdue(refused.requestId);
    env.biScript.onTransaction = async (key) => {
      if (key !== `conversion/${refused.id}/register/retry-1`) return;
      delete env.biScript.onTransaction;
      await compensate('rd.issuance.void', refused.id);
    };
    await retryNow(refused.id);

    const ended = await env.biUntil(refused.requestId, (c) => c.status === 'VOIDED' || c.status === 'ISSUED');
    expect(ended.history.map((h) => h.status).slice(-3)).toEqual(['FUNDED', 'VOID_PENDING', 'VOIDED']);
    expect(referenceIn(refused.commitment!)).toBe('VOIDED');
    expect(mints()).toBe(before);
    await outcomeAtBri(refused.requestId);
  });

  // Last: the movement nobody asked for stays in Mock RTGS.
  it('stops with one incident when Mock RTGS holds the reference for another movement', async () => {
    takeReference = true;
    const requestId = await env.requestIssuance('600000000');
    await env.bri.deliver();
    await env.bi.process();

    const stopped = await env.biUntil(requestId, (c) => /incident/.test(c.failure ?? ''));
    const before = asked;
    await new Promise((r) => setTimeout(r, 200));

    expect(stopped.status).toBe('FUNDING_PENDING');
    expect(asked).toBe(before);
    const { rows } = await env.bi.stack.pool.query(`SELECT key, status FROM incident WHERE kind = 'giro-reference-conflict'`);
    expect(rows).toEqual([{ key: `debit/${stopped.conversionReference}`, status: 'OPEN' }]);
  });
});
