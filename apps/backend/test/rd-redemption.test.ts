// RD Redemption end to end (#84, spec §5.4, FR-05, AC-05.1, T13-A and T13-B at S1): BI's and Bank BRI's backends with their
// peer listeners, the real Mock RTGS, and scripted Paladin nodes on one shared ledger that enforces the RD core hook. The
// burn is final first and the Giro credit follows, exactly once, on canonical burn evidence.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { call, clock, signed } from './peer-stack.ts';
import { startIssuanceStacks, until, type Conversion } from './issuance-stacks.ts';
import type { Session } from './stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';

interface Run {
  t: string | null;
  s: string | null;
  iP: string | null;
  rP: string | null;
  startedAt: string;
  findings: { scope: string; subject: string | null; class: string; detail: Record<string, unknown> }[];
}

describe('RD Redemption between Bank BRI and BI', { timeout: 60_000 }, () => {
  let env: Awaited<ReturnType<typeof startIssuanceStacks>>;
  let supervisor: Session;
  let policyAdmin: Session;
  /** Credits Mock RTGS fails before it books the next one: BI cannot reach it. */
  let creditFailures = 0;
  const failingCredits = (adapter: MockRtgsAdapter): MockRtgsAdapter => ({
    ...adapter,
    async move(request) {
      if (request.type === 'credit' && creditFailures > 0) {
        creditFailures--;
        throw new Error('Mock RTGS unreachable (test)');
      }
      return adapter.move(request);
    },
  });

  beforeAll(async () => {
    env = await startIssuanceStacks(failingCredits, {}, { reconciliationIntervalMs: 50 });
    [supervisor, policyAdmin] = await Promise.all([env.bi.stack.signIn('bi.supervisor'), env.bi.stack.signIn('bi.policy-admin')]);
    const requestId = await env.requestIssuance('10000000000'); // Rp1,000,000 of RD to redeem from
    await exchange();
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
    await exchange();
  });
  afterAll(async () => {
    clock.offsetMs = 0;
    await env?.stop();
  });

  /** Business Messages both ways: the bank's requests and locks to BI, BI's answers back. */
  async function exchange() {
    await env.bri.deliver();
    await env.bi.process();
    await env.bi.deliver();
    await env.bri.process();
  }
  /** Exchanges messages until BI's record of the conversion satisfies `done`. */
  const atBiUntil = (requestId: string, done: (c: Conversion) => boolean) =>
    until(
      async () => {
        await exchange();
        return (await env.atBi(requestId))[0];
      },
      (c) => !!c && done(c),
    ) as Promise<Conversion>;
  const atBriUntil = (requestId: string, done: (c: Conversion) => boolean) =>
    until(
      async () => {
        await exchange();
        return env.atBri(requestId);
      },
      (c) => !!c && done(c),
    ) as Promise<Conversion>;

  /** A Bank Operator requests an RD Redemption and a Bank Approver approves it; returns the requestId. */
  async function requestRedemption(amount: string) {
    const made = await env.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...env.briOperator, payload: { operation: 'rd.redemption', payload: { amount } } });
    expect(made.statusCode).toBe(201);
    const approved = await env.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...env.briApprover });
    expect(approved.statusCode).toBe(200);
    return made.json().id as string;
  }

  const rdBalance = async () => BigInt((await env.balance()).balance);
  const mirror = () => env.ledger.hooks.get(env.hook)!.mirror.get(env.ledger.addressOf('bri', 'bri.rd.settlement')) ?? 0n;
  const runs = async () => (await env.bi.stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=5', cookies: supervisor.cookies })).json().items as Run[];
  /** The first reconciliation run that starts after now. */
  const nextRun = async () => {
    const after = new Date().toISOString();
    return (await until(runs, (rs) => rs.some((r) => r.startedAt > after))).find((r) => r.startedAt > after)!;
  };
  /** The supply invariant of #81 holds and nothing is unexplained. */
  const invariantHolds = (r: Run) => {
    expect(BigInt(r.t!)).toBe(BigInt(r.s!) + BigInt(r.iP!) + BigInt(r.rP!));
    expect(r.findings.filter((f) => f.class === 'MISMATCH')).toEqual([]);
  };
  const limits = (overrides: object) => ({
    totalCirculation: '100000000000000000',
    perIssuance: '0',
    perRedemption: '0',
    perTransfer: '0',
    maximumBalance: '0',
    minimumBalance: '0',
    ...overrides,
  });
  const setLimits = async (overrides: object) => {
    expect(await approvedRdPolicyChange(env.bi.stack.app, policyAdmin, env.biApprover, { change: 'limits', limits: limits(overrides) })).not.toBeNull();
  };

  it('burns first and credits the Giro Account second, exactly once, on canonical burn evidence; the mirror drops balance and supply (T13-A)', async () => {
    const [giroBefore, rdBefore, mirrorBefore] = [await env.giro(), await rdBalance(), mirror()];
    const requestId = await requestRedemption('4000000000'); // Rp400,000
    expect(await env.atBri(requestId)).toMatchObject({ conversionType: 'REDEMPTION', status: 'REDEMPTION_REQUESTED', wallet: 'bri.rd.settlement', amount: '4000000000' });

    const redeemed = await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
    expect(redeemed.history.map((h) => h.status)).toEqual(['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED']);
    expect(redeemed).toMatchObject({ organizationId: 'bri', conversionType: 'REDEMPTION', failure: null, attempt: { status: 'SETTLED' } });

    // The bank burn-locked its own RD and delegated the lock to bi.rd.redemption, which burned it.
    const [end] = env.ledger.lockEvents.filter((e) => e.transactionHash === redeemed.ledger!.transactionHash);
    expect(end).toMatchObject({ outcome: 'spent', spender: env.ledger.addressOf('bi', 'bi.rd.redemption') });
    expect(env.ledger.locks.get(end!.lockId)).toMatchObject({ owner: env.ledger.addressOf('bri', 'bri.rd.settlement'), amount: 4000000000n, burn: true, active: false });
    expect(env.briScript.submitted).toEqual(expect.arrayContaining(['createBurnLock', 'delegateLock']));

    expect(await rdBalance()).toBe(rdBefore - 4000000000n);
    expect(mirror()).toBe(mirrorBefore - 4000000000n);
    expect(await env.mockRtgs.find('credit', redeemed.conversionReference!)).toMatchObject({ account: 'giro.bri', amount: '4000000000' });
    expect(await env.giro()).toBe(giroBefore + 4000000000n);

    const atBri = await atBriUntil(requestId, (c) => c.status === 'REDEEMED');
    expect(atBri.history.map((h) => h.status)).toEqual(['REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'REDEEMED']);
    expect(atBri).toMatchObject({ conversionReference: redeemed.conversionReference, ledger: redeemed.ledger, attempt: { status: 'SETTLED' } });
    invariantHolds(await nextRun());
  });

  it('keeps a final burn whose credit fails as CREDIT_PENDING, counted in R_p, and retries the credit until it succeeds; never a re-mint', async () => {
    creditFailures = 1_000_000;
    const minted = env.ledger.minters.get(env.hook)!.length;
    const giroBefore = await env.giro();
    const requestId = await requestRedemption('1000000000');

    const pending = await atBiUntil(requestId, (c) => c.status === 'CREDIT_PENDING' && !!c.failure);
    expect(pending.failure).toMatch(/Mock RTGS unreachable/);
    expect(await env.mockRtgs.find('credit', pending.conversionReference!)).toBeNull();
    const run = await nextRun();
    expect(run.rP).toBe('1000000000');
    expect(run.findings).toContainEqual(expect.objectContaining({ scope: 'RD_SUPPLY', subject: pending.conversionReference, class: 'EXPECTED' }));
    invariantHolds(run);

    creditFailures = 0;
    const redeemed = await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
    expect(redeemed.history.filter((h) => h.status === 'CREDIT_PENDING')).toHaveLength(1);
    expect(await env.giro()).toBe(giroBefore + 1000000000n); // exactly one credit
    expect(env.ledger.minters.get(env.hook)).toHaveLength(minted); // answered by the credit, never by a mint
    invariantHolds(await nextRun());
  });

  it('credits a final burn and reconciles canonical supply after the RD Asset Instance becomes COMPROMISED (#103, §5.11)', async () => {
    creditFailures = 1_000_000;
    const giroBefore = await env.giro();
    const requestId = await requestRedemption('1000000000');
    await atBiUntil(requestId, (c) => c.status === 'CREDIT_PENDING' && !!c.failure);
    await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'COMPROMISED' WHERE series_code = 'RD'`);
    try {
      const run = await nextRun();
      expect(BigInt(run.s!)).toBeGreaterThan(0n); // canonical Noto, never S = 0
      invariantHolds(run);
      creditFailures = 0;
      await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
      expect(await env.giro()).toBe(giroBefore + 1000000000n);
    } finally {
      creditFailures = 0;
      await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'ACTIVE' WHERE series_code = 'RD'`);
    }
  });

  it('sends no burn on a delegated burn-lock once RD is COMPROMISED; the bank can still cancel (§5.11, §8.7)', async () => {
    const minted = env.ledger.minters.get(env.hook)!.length;
    const rdBefore = await rdBalance();
    const requestId = await requestRedemption('300000000');
    await env.bri.deliver();
    await env.bi.process();
    await until(async () => (await env.atBi(requestId))[0], (c) => !!c?.attempt); // BI accepted it, before the bank locks
    await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'COMPROMISED' WHERE series_code = 'RD'`);
    try {
      const held = await atBiUntil(requestId, (c) => c.status === 'DELEGATED' && /COMPROMISED/.test(c.failure ?? ''));
      expect(held.attempt!.transactions.spend).toBeUndefined();
      expect(await rdBalance()).toBe(rdBefore - 300000000n); // locked, never burned

      const bank = (await atBriUntil(requestId, (c) => c.status === 'DELEGATED'))!;
      expect(bank.actions).toEqual(['cancel']);
      const cancelled = await env.bri.stack.app.inject({ method: 'POST', url: `/v1/conversions/${bank.id}/cancel`, ...env.briOperator });
      expect(cancelled.statusCode).toBeLessThan(300);
      await atBiUntil(requestId, (c) => c.status === 'CANCELLED');
      expect(await rdBalance()).toBe(rdBefore);
      expect(env.ledger.minters.get(env.hook)).toHaveLength(minted);
    } finally {
      await env.bi.stack.pool.query(`UPDATE asset_instance SET status = 'ACTIVE' WHERE series_code = 'RD'`);
    }
  });

  it('holds the burn when RD becomes COMPROMISED after the step began, before the burn is sent (§5.11, §8.7)', async () => {
    const mark = (status: string) => env.bi.stack.pool.query(`UPDATE asset_instance SET status = $1 WHERE series_code = 'RD'`, [status]);
    env.biScript.onTransaction = async (key) => key.endsWith('/spend') && mark('COMPROMISED');
    const requestId = await requestRedemption('310000000');
    try {
      const held = await atBiUntil(requestId, (c) => /COMPROMISED/.test(c.failure ?? '') || c.status === 'REDEEMED');
      expect(held.status).toBe('DELEGATED');
      expect(held.attempt!.transactions.spend).toBeUndefined();
    } finally {
      delete env.biScript.onTransaction;
      await mark('ACTIVE');
    }
    await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
  });

  it('credits only on the canonical burn: a burn not yet indexed in a confirmed block gets no credit', async () => {
    env.ledger.indexing = false;
    const giroBefore = await env.giro();
    const requestId = await requestRedemption('500000000');
    const delegated = await atBiUntil(requestId, (c) => c.status === 'DELEGATED' && !!c.attempt?.transactions.spend);
    await new Promise((r) => setTimeout(r, 200));
    expect((await env.atBi(requestId))[0]!.status).toBe('DELEGATED');
    expect(await env.mockRtgs.find('credit', delegated.conversionReference!)).toBeNull();

    env.ledger.indexing = true;
    await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
    expect(await env.giro()).toBe(giroBefore + 500000000n);
  });

  it('never pauses conversions for a burn just landed: neither its event is indexed nor its mirror callback applied yet', async () => {
    Object.assign(env.ledger, { indexing: false, callbacksFail: true });
    const owner = env.ledger.addressOf('bri', 'bri.rd.settlement');
    const requestId = await requestRedemption('600000000');
    try {
      await atBiUntil(requestId, (c) => c.status === 'DELEGATED' && !!c.attempt?.transactions.spend);
      const { findings } = await nextRun();
      expect(findings).toContainEqual(expect.objectContaining({ scope: 'RD_SUPPLY', class: 'UNKNOWN' }));
      expect(findings).toContainEqual(expect.objectContaining({ scope: 'RD_MIRROR', class: 'UNKNOWN' }));
    } finally {
      const balances = env.ledger.hooks.get(env.hook)!.mirror;
      balances.set(owner, balances.get(owner)! - 600000000n); // the callback lands
      Object.assign(env.ledger, { indexing: true, callbacksFail: false });
    }
    await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
    invariantHolds(await nextRun());
  });

  it('cancels before the burn is final, by BI as delegate through the cancelCall, returning the RD to the bank; never after', async () => {
    env.ledger.burnsRevert = true; // BI's burn cannot land
    const rdBefore = await rdBalance();
    const requestId = await requestRedemption('700000000');
    await atBiUntil(requestId, (c) => c.status === 'DELEGATED' && !!c.failure);
    expect(await rdBalance()).toBe(rdBefore - 700000000n); // locked, still supply
    invariantHolds(await nextRun());

    const bank = (await env.atBri(requestId))!;
    expect(bank).toMatchObject({ status: 'DELEGATED', actions: ['cancel'] });
    const cancel = await env.bri.stack.app.inject({ method: 'POST', url: `/v1/conversions/${bank.id}/cancel`, ...env.briOperator });
    expect(cancel.statusCode).toBe(202);

    const cancelled = await atBiUntil(requestId, (c) => c.status === 'CANCELLED');
    expect(cancelled).toMatchObject({ attempt: { status: 'CANCELLED' } });
    expect(await rdBalance()).toBe(rdBefore);
    expect(env.ledger.lockEvents.at(-1)).toMatchObject({ outcome: 'cancelled', spender: env.ledger.addressOf('bi', 'bi.rd.redemption') });
    expect(await env.mockRtgs.find('credit', cancelled.conversionReference!)).toBeNull();
    expect(await atBriUntil(requestId, (c) => c.status === 'CANCELLED')).toMatchObject({ attempt: { status: 'CANCELLED' } });
    env.ledger.burnsRevert = false;

    // After a final burn a cancel changes nothing.
    const redeemedId = await requestRedemption('300000000');
    const redeemed = await atBiUntil(redeemedId, (c) => c.status === 'REDEEMED');
    const late = await call(env.bi.url, env.briCreds, 'POST', '/v1/messages', signed(env.briCreds, 'bi', {
      messageType: 'conversion.cancel',
      payload: { requestId: redeemedId, conversionType: 'REDEMPTION', wallet: 'bri.rd.settlement', amount: '300000000', conversionReference: redeemed.conversionReference },
    }));
    expect(late.status).toBe(202);
    await env.bi.process();
    expect((await env.atBi(redeemedId))[0]).toMatchObject({ status: 'REDEEMED' });
    const refused = await env.bri.stack.app.inject({ method: 'POST', url: `/v1/conversions/${(await env.atBri(redeemedId))!.id}/cancel`, ...env.briOperator });
    expect(refused.statusCode).toBe(409);
  });

  it("refuses an amount above BI's per-redemption limit before anything is locked", async () => {
    await setLimits({ perRedemption: '1000000000' });
    env.briScript.submitted = [];
    const requestId = await requestRedemption('2000000000');
    const rejected = await atBiUntil(requestId, (c) => c.status === 'REJECTED');
    expect(rejected.failure).toMatch(/per-redemption limit/);
    expect(await atBriUntil(requestId, (c) => c.status === 'REJECTED')).toMatchObject({ failure: expect.stringMatching(/per-redemption limit/) });
    expect(env.briScript.submitted).toEqual([]);
    await setLimits({});
  });

  it("is refused by the hook below the minimum balance: the bank's burn-lock reverts, nothing is locked and both sides record a rejection", async () => {
    const held = await rdBalance();
    await setLimits({ minimumBalance: String(held - 100n) });
    const requestId = await requestRedemption('200');
    const rejected = await atBriUntil(requestId, (c) => c.status === 'REJECTED');
    expect(rejected.failure).toMatch(/BelowMinimum\(HOLDING\)/);
    expect(await atBiUntil(requestId, (c) => c.status === 'REJECTED')).toMatchObject({ failure: expect.stringMatching(/BelowMinimum\(HOLDING\)/) });
    expect(await rdBalance()).toBe(held);
    await setLimits({});
  });

  it('credits a final burn whose mirror callback failed exactly once, and reconciliation detects the stale mirror (T13-B)', async () => {
    env.ledger.callbacksFail = true;
    const [giroBefore, mirrorBefore, rdBefore] = [await env.giro(), mirror(), await rdBalance()];
    const requestId = await requestRedemption('600000000');
    await atBiUntil(requestId, (c) => c.status === 'REDEEMED');
    expect(await env.giro()).toBe(giroBefore + 600000000n);
    expect(await rdBalance()).toBe(rdBefore - 600000000n);
    expect(mirror()).toBe(mirrorBefore); // the callback failed: the mirror still holds the burned RD

    // Within the conversion settlement time limit the stale mirror is explained by the recent burn; past it, a mismatch.
    expect((await nextRun()).findings).toContainEqual(expect.objectContaining({ scope: 'RD_MIRROR', class: 'UNKNOWN' }));
    clock.offsetMs = 16 * 60_000;
    const late = await until(runs, (rs) => rs.some((r) => r.findings.some((f) => f.scope === 'RD_MIRROR' && f.class === 'MISMATCH')));
    const finding = late.flatMap((r) => r.findings).find((f) => f.scope === 'RD_MIRROR' && f.class === 'MISMATCH')!;
    expect(BigInt(finding.detail.mirror as string) - BigInt(finding.detail.canonical as string)).toBe(600000000n);
  });

  it('is refused while RD conversions are paused', async () => {
    // The T13-B mismatch above set the pause through its incident; a Policy Administrator sets it otherwise.
    const paused = await env.bi.stack.app.inject({ method: 'POST', url: '/v1/rd/conversion-pause', ...policyAdmin, payload: { reason: 'test' } });
    expect([200, 201, 409]).toContain(paused.statusCode);
    const requestId = await requestRedemption('100000000');
    expect(await atBiUntil(requestId, (c) => c.status === 'REJECTED')).toMatchObject({ failure: expect.stringMatching(/paused/) });
  });
});
