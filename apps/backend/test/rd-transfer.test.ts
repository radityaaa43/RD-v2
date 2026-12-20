// RD transfer between banks (#82, spec §5.3, FR-04, AC-04.1, AC-04.2, T5) at S1: BI, Bank BRI (the payer), Bank Mandiri
// (the payee) and Bank BCA (not a party), each backend on its own scripted node of one shared ledger that enforces the RD
// core hook. Bank BRI's backend enforces its own daily and counterparty limits before anything reaches the ledger.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrganizationConfig } from '../src/config.ts';
import { directTransferData } from '../src/rd-terms.ts';
import { startIssuanceStacks, until } from './issuance-stacks.ts';
import { scriptedPaladin, type PaladinScript } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';

const RP_100K = 1_000_000_000n; // Rp100,000 at ledger scale 4
const bank = (id: string, name: string): OrganizationConfig => ({
  id,
  name,
  role: 'bank',
  wallets: [
    { id: `${id}.rd.settlement`, function: 'rd.settlement', signingIdentity: `${id}.rd.settlement` },
    { id: `${id}.dfabi.holding`, function: 'dfabi.holding', signingIdentity: `${id}.dfabi.holding` },
  ],
});

interface Transfer {
  id: string;
  direction: 'OUTGOING' | 'INCOMING';
  counterparty: string | null;
  wallet: string;
  counterpartyWallet: string | null;
  amount: string;
  commitment: string | null;
  status: string;
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
  attempt: { status: string; idempotencyKeys: Record<string, string> } | null;
}

describe('RD transfer from Bank BRI to Bank Mandiri', () => {
  let env: Awaited<ReturnType<typeof startIssuanceStacks>>;
  let mandiri: Awaited<ReturnType<typeof startStack>>;
  let bca: Awaited<ReturnType<typeof startStack>>;
  let mandiriViewer: Session;
  let bcaViewer: Session;
  let policyAdmin: Session;
  const mandiriScript: PaladinScript = { node: 'mandiri', blockHeight: 1 };

  const transfersOf = async (stack: { app: typeof mandiri.app }, session: Session) =>
    (await stack.app.inject({ method: 'GET', url: '/v1/rd/transfers?limit=100', cookies: session.cookies })).json().items as Transfer[];
  const atBri = async (id: string) => (await transfersOf(env.bri.stack, env.briOperator)).find((t) => t.id === id);
  const briUntil = (id: string, done: (t: Transfer) => boolean) => until(() => atBri(id), (t) => !!t && done(t)) as Promise<Transfer>;
  const balanceOf = async (stack: { app: typeof mandiri.app }, session: Session) =>
    (await stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: session.cookies })).json().balance as string;
  const make = (payload: object) =>
    env.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...env.briOperator, payload: { operation: 'rd.transfer', payload } });
  const approve = (id: string) => env.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${id}/approve`, ...env.briApprover });
  /** A Bank Operator makes the transfer and a Bank Approver approves it; returns the transfer id (the Instruction's). */
  const pay = async (recipient: string, amount: bigint) => {
    const made = await make({ recipient, amount: String(amount) });
    expect(made.statusCode).toBe(201);
    expect((await approve(made.json().id)).statusCode).toBe(200);
    return made.json().id as string;
  };
  const eligible = async (organizationId: string, value: boolean) => {
    const made = await approvedRdPolicyChange(env.bi.stack.app, policyAdmin, env.biApprover, { change: 'eligibility', organizationId, wallet: `${organizationId}.rd.settlement`, eligible: value });
    expect(made).not.toBeNull();
  };
  const transfersOnLedger = () => (env.briScript.submitted ?? []).filter((m) => m === 'transferNoto').length;

  beforeAll(async () => {
    // Bank BRI pays Rp1,000,000 a day at most: Bank Mandiri up to Rp700,000 of it, Bank BCA up to Rp500,000.
    const rdTransferLimits = { daily: String(10n * RP_100K), counterparties: { mandiri: String(7n * RP_100K), bca: String(5n * RP_100K) } };
    env = await startIssuanceStacks(undefined, { organization: { ...bank('bri', 'Bank BRI'), rdTransferLimits } });
    [mandiri, bca] = await Promise.all([
      startStack('bank', { paladin: scriptedPaladin(mandiriScript, env.ledger) }, { ...env.polling, organization: bank('mandiri', 'Bank Mandiri') }),
      startStack('bank', { paladin: scriptedPaladin({ node: 'bca', blockHeight: 1 }, env.ledger) }, { ...env.polling, organization: bank('bca', 'Bank BCA') }),
    ]);
    [mandiriViewer, bcaViewer, policyAdmin] = await Promise.all([mandiri.signIn('bank.viewer'), bca.signIn('bank.viewer'), env.bi.stack.signIn('bi.policy-admin')]);

    const requestId = await env.requestIssuance(String(20n * RP_100K));
    await env.bri.deliver();
    await env.bi.process();
    await env.biUntil(requestId, (c) => c.status === 'ISSUED');
  }, 30_000);
  afterAll(async () => {
    await Promise.all([mandiri?.stop(), bca?.stop()]);
    await env?.stop();
  }, 30_000); // five stacks and Mock RTGS, each dropping its database

  it('refuses a transfer the RD hook refuses: an ineligible recipient; the Noto transfer reverts and nothing moves (AC-04.1, T5)', async () => {
    const id = await pay('mandiri', RP_100K);
    const failed = await briUntil(id, (t) => t.status === 'FAILED');
    expect(failed.failure).toBe('Its payee cannot receive RD now');
    expect(failed.ledger).toBeNull();
    expect(await env.balance()).toEqual({ wallet: 'bri.rd.settlement', balance: String(20n * RP_100K) });
    expect(await balanceOf(mandiri, mandiriViewer)).toBe('0');
    await eligible('mandiri', true);
  });

  it('pays Bank Mandiri after maker-checker; Bank Mandiri sees the incoming RD after finality from its own node, Bank BCA sees nothing', async () => {
    const id = await pay('mandiri', 3n * RP_100K);
    const settled = await briUntil(id, (t) => t.status === 'SETTLED');
    expect(settled).toMatchObject({
      direction: 'OUTGOING',
      counterparty: 'mandiri',
      wallet: 'bri.rd.settlement',
      counterpartyWallet: 'mandiri.rd.settlement',
      amount: String(3n * RP_100K),
      failure: null,
      ledger: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), blockNumber: expect.any(Number) },
      attempt: { status: 'SETTLED' },
    });
    expect(await env.balance()).toEqual({ wallet: 'bri.rd.settlement', balance: String(17n * RP_100K) });

    const incoming = await until(
      () => transfersOf(mandiri, mandiriViewer),
      (items) => items.length > 0,
    );
    expect(incoming).toEqual([
      expect.objectContaining({ direction: 'INCOMING', wallet: 'mandiri.rd.settlement', amount: String(3n * RP_100K), status: 'SETTLED', ledger: settled.ledger }),
    ]);
    expect(await balanceOf(mandiri, mandiriViewer)).toBe(String(3n * RP_100K));
    expect(await transfersOf(bca, bcaViewer)).toEqual([]);
    expect(await balanceOf(bca, bcaViewer)).toBe('0');
  });

  it('puts only a salted commitment and the place of the transfer in the Noto data, though nothing waits: no amount, Wallet or Organization (AC-04.2)', async () => {
    const first = await briUntil(await pay('mandiri', RP_100K), (t) => t.status === 'SETTLED');
    const second = await briUntil(await pay('mandiri', RP_100K), (t) => t.status === 'SETTLED');
    for (const t of [first, second]) {
      const data = env.ledger.notoData.get(t.ledger!.transactionHash)!;
      expect(t.commitment).toMatch(/^0x[0-9a-f]{64}$/);
      expect(data).toBe(directTransferData(t.commitment!, false, 5));
      expect(data).not.toContain(BigInt(t.amount).toString(16));
      expect(data).not.toContain(Buffer.from('mandiri').toString('hex'));
    }
    // Same amount, same payee: the salt makes the two commitments differ.
    expect(first.commitment).not.toBe(second.commitment);
  });

  it('keeps a timed-out transfer UNKNOWN, then reconciles it to the real outcome without resubmitting under a new key', async () => {
    const before = transfersOnLedger();
    const mandiriBefore = await balanceOf(mandiri, mandiriViewer);
    env.briScript.queue = 'transferNoto';
    const id = await pay('mandiri', RP_100K);
    const unknown = await briUntil(id, (t) => t.status === 'UNKNOWN');
    expect(unknown.attempt).toMatchObject({ status: 'UNKNOWN', idempotencyKeys: { transfer: expect.any(String) } });
    // Polls go on: the node is asked about the key, nothing is sent again, and the payee holds nothing new.
    await new Promise((r) => setTimeout(r, 200));
    expect((await atBri(id))!.status).toBe('UNKNOWN');
    expect(await balanceOf(mandiri, mandiriViewer)).toBe(mandiriBefore);

    env.briScript.queue = undefined;
    env.ledger.flush();
    const settled = await briUntil(id, (t) => t.status === 'SETTLED');
    expect(settled.attempt!.idempotencyKeys.transfer).toBe(unknown.attempt!.idempotencyKeys.transfer);
    expect(transfersOnLedger()).toBe(before + 1);
    expect(await balanceOf(mandiri, mandiriViewer)).toBe(String(BigInt(mandiriBefore) + RP_100K));
  });

  it("refuses, before submission, what breaks Bank BRI's own counterparty and daily limits (AC-04.2)", async () => {
    const before = transfersOnLedger();
    // An Organization that is not one of Bank BRI's counterparties.
    expect((await make({ recipient: 'bni', amount: String(RP_100K) })).json()).toMatchObject({ status: 409, type: expect.stringContaining('counterparty-not-allowed') });
    // Rp600,000 already paid to Bank Mandiri today: its Rp700,000 counterparty limit leaves Rp100,000.
    expect((await make({ recipient: 'mandiri', amount: String(2n * RP_100K) })).json()).toMatchObject({ status: 409, type: expect.stringContaining('counterparty-limit-exceeded') });
    // Two made within the limit; the second's approval is refused once the first is approved.
    const a = (await make({ recipient: 'mandiri', amount: String(RP_100K) })).json();
    const b = (await make({ recipient: 'mandiri', amount: String(RP_100K) })).json();
    expect((await approve(a.id)).statusCode).toBe(200);
    expect((await approve(b.id)).json()).toMatchObject({ status: 409, type: expect.stringContaining('counterparty-limit-exceeded') });
    await briUntil(a.id, (t) => t.status === 'SETTLED');
    expect(transfersOnLedger()).toBe(before + 1);

    const limits = (await env.bri.stack.app.inject({ method: 'GET', url: '/v1/rd/transfer-limits', cookies: env.briOperator.cookies })).json();
    expect(limits).toMatchObject({
      daily: { limit: String(10n * RP_100K), used: String(7n * RP_100K) },
      counterparties: [
        { organizationId: 'mandiri', limit: String(7n * RP_100K), used: String(7n * RP_100K) },
        { organizationId: 'bca', limit: String(5n * RP_100K), used: '0' },
      ],
    });
    // Within Bank BCA's counterparty limit, above what is left of the daily limit.
    expect((await make({ recipient: 'bca', amount: String(4n * RP_100K) })).json()).toMatchObject({ status: 409, type: expect.stringContaining('daily-limit-exceeded') });
  });

  it('refuses an amount that is not whole sen or a payment to its own bank', async () => {
    expect((await make({ recipient: 'mandiri', amount: '150' })).statusCode).toBe(400);
    expect((await make({ recipient: 'bri', amount: String(RP_100K) })).json()).toMatchObject({ status: 409, type: expect.stringContaining('counterparty-not-allowed') });
  });
  it('sends no approved transfer once its own check or BI marks RD COMPROMISED (§5.11)', async () => {
    await eligible('bca', true);
    const before = transfersOnLedger();
    env.briScript.down = true; // the approved transfer cannot be sent yet
    const id = await pay('bca', RP_100K);
    await env.bri.stack.pool.query(`UPDATE registry_instance SET integrity_status = 'COMPROMISED' WHERE series_code = 'RD'`);
    try {
      env.briScript.down = false;
      const held = await briUntil(id, (t) => /COMPROMISED/.test(t.failure ?? ''));
      expect(held.status).toBe('PENDING');
      await new Promise((r) => setTimeout(r, 200));
      expect(transfersOnLedger()).toBe(before);
    } finally {
      await env.bri.stack.pool.query(`UPDATE registry_instance SET integrity_status = 'CLEAN' WHERE series_code = 'RD'`);
    }
    await briUntil(id, (t) => t.status === 'SETTLED');
  });

  it('holds a transfer when RD is marked COMPROMISED after the step began, before it is sent (§5.11)', async () => {
    await eligible('bca', true);
    const before = transfersOnLedger();
    const mark = (status: string) => env.bri.stack.pool.query(`UPDATE registry_instance SET integrity_status = $1 WHERE series_code = 'RD'`, [status]);
    env.briScript.onTransaction = async (key) => key.startsWith('rd-transfer/') && mark('COMPROMISED');
    try {
      const id = await pay('bca', RP_100K);
      const held = await briUntil(id, (t) => /COMPROMISED/.test(t.failure ?? '') || t.status === 'SETTLED');
      expect(held.status).toBe('PENDING');
      expect(transfersOnLedger()).toBe(before);
    } finally {
      delete env.briScript.onTransaction;
      await mark('CLEAN');
    }
  });

  it("records an incoming payment whose states reach the payee's node after the block was processed (#82)", async () => {
    env.ledger.lateNodes.add('bca');
    try {
      const id = await pay('bca', RP_100K);
      const settled = await briUntil(id, (t) => t.status === 'SETTLED');
      const paid = (items: Transfer[]) => items.filter((t) => t.ledger?.transactionHash === settled.ledger!.transactionHash);
      // A later RD event moves Bank BCA's polls past the block while it holds no state of it.
      const minted = await env.requestIssuance(String(RP_100K));
      await env.bri.deliver();
      await env.bi.process();
      await env.biUntil(minted, (c) => c.status === 'ISSUED');
      await new Promise((r) => setTimeout(r, 300));
      expect(paid(await transfersOf(bca, bcaViewer))).toEqual([]);
      env.ledger.distributeLateStates();
      const incoming = await until(
        async () => paid(await transfersOf(bca, bcaViewer)),
        (items) => items.length > 0,
      );
      expect(incoming).toEqual([expect.objectContaining({ direction: 'INCOMING', amount: String(RP_100K), status: 'SETTLED' })]);
    } finally {
      env.ledger.lateNodes.delete('bca');
    }
  });
});
