// The RD payment queue (ADR-0025) at S1: Bank BRI's transfers that cannot be paid at once wait in the RD hook, and BI pays
// them when their turn comes. BI and Bank BRI on one scripted ledger that enforces the queue's rules.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OrganizationConfig } from '../src/config.ts';
import { acceptanceData, rdDigests, serviceEnd } from '../src/rd-terms.ts';
import { retryAtOnce, startIssuanceStacks, until, type IssuanceStacks } from './issuance-stacks.ts';
import { clock } from './peer-stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import { scriptedPaladin, scriptedSignature } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

const RP = 10_000n;
const hour = 3_600_000;
const bri: OrganizationConfig = {
  id: 'bri',
  name: 'Bank BRI',
  role: 'bank',
  wallets: [
    { id: 'bri.rd.settlement', function: 'rd.settlement', signingIdentity: 'bri.rd.settlement' },
    { id: 'bri.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'bri.dfabi.holding' },
  ],
  rdTransferLimits: { counterparties: { mandiri: '0', bca: '0' } },
};

interface Transfer {
  id: string;
  status: string;
  failure: string | null;
  urgent: boolean;
  priority: number;
  expiresAt: string | null;
  changePending: boolean;
  changeRefusal: string | null;
  ledger: { transactionHash: string } | null;
}

describe('the RD payment queue', () => {
  let s: IssuanceStacks;
  let admin: Session;

  beforeAll(async () => {
    s = await startIssuanceStacks(undefined, { organization: bri }, { rdUrgentPurposes: ['CASH'] });
    s.ledger.now = () => clock.now().getTime();
    admin = await s.bi.stack.signIn('bi.policy-admin');
    await retryAtOnce(s.bi.stack.pool);
    for (const organizationId of ['mandiri', 'bca']) await policy({ change: 'eligibility', organizationId, wallet: `${organizationId}.rd.settlement`, eligible: true });
  }, 30_000);
  afterEach(() => {
    clock.offsetMs = 0;
    s.biScript.interrupt = undefined;
  });
  afterAll(() => s?.stop(), 30_000);

  const policy = async (change: object) => expect(await approvedRdPolicyChange(s.bi.stack.app, admin, s.biApprover, change)).not.toBeNull();
  const maximum = (maximumBalance: string, perTransfer = '0', minimumBalance = '0') =>
    policy({ change: 'limits', limits: { totalCirculation: '0', perIssuance: '0', perRedemption: '0', perTransfer, maximumBalance, minimumBalance } });
  const exchange = async () => {
    await s.bri.deliver();
    await s.bi.process();
    await s.bi.deliver();
    await s.bri.process();
  };
  const instruct = async (operation: string, payload: object) => {
    const made = await s.bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...s.briOperator, payload: { operation, payload } });
    if (made.statusCode !== 201) return made;
    return s.bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...s.briApprover });
  };
  const pay = async (recipient: string, rupiah: bigint, more: object = {}) => {
    const approved = await instruct('rd.transfer', { recipient, amount: String(rupiah * RP), ...more });
    expect(approved.statusCode, approved.body).toBe(200);
    return approved.json().id as string;
  };
  const reach = (id: string, done: (t: Transfer) => boolean) =>
    until(
      async () => {
        await exchange();
        const items = (await s.bri.stack.app.inject({ method: 'GET', url: '/v1/rd/transfers?limit=100', cookies: s.briOperator.cookies })).json().items as Transfer[];
        return items.find((t) => t.id === id)!;
      },
      (t) => !!t && done(t),
    );
  const atBi = async () => {
    await exchange();
    return (await s.bi.stack.app.inject({ method: 'GET', url: '/v1/rd/queue', cookies: s.biOperator.cookies })).json() as { transferId: string; status: string }[];
  };
  /** Waiting for this reason, on the ledger too: the bank says why from its own record before BI answers. */
  const queued = async (id: string, why: RegExp) => {
    await until(atBi, (q) => q.some((e) => e.transferId === id && e.status === 'WAITING'));
    return reach(id, (t) => t.status === 'QUEUED' && why.test(t.failure ?? ''));
  };
  const settled = (id: string) => reach(id, (t) => t.status === 'SETTLED');
  const cancel = async (id: string) => {
    expect((await instruct('rd.transfer.cancel', { transferId: id, reason: 'No longer needed' })).statusCode).toBe(200);
    return reach(id, (t) => t.status === 'CANCELLED');
  };
  const held = (bank: string) => s.ledger.held(s.noto, s.ledger.addressOf(bank, `${bank}.rd.settlement`)) / RP;
  const fund = (rupiah: bigint) => {
    const wallet = s.ledger.addressOf('bri', 'bri.rd.settlement');
    const hook = s.ledger.hooks.get(s.hook)!;
    s.ledger.fund(s.noto, wallet, rupiah * RP);
    hook.mirror.set(wallet, (hook.mirror.get(wallet) ?? 0n) + rupiah * RP);
  };
  const blockOf = (t: Transfer) => s.ledger.transfers.findIndex((x) => x.transactionHash === t.ledger!.transactionHash);

  it('waits for RD, and is then paid in the order of class, priority and entry; only BI sees every queue', async () => {
    const first = await pay('mandiri', 5n);
    const waiting = await queued(first, /^Not enough RD$/);
    expect(new Date(waiting.expiresAt!)).toEqual(serviceEnd(clock.now()));
    const behind = await pay('bca', 1n);
    const important = await pay('bca', 2n, { priority: 1 });
    const urgent = await pay('bca', 3n, { urgent: true, priority: 9 });
    await queued(behind, /^Behind another transfer of this bank$/);
    await queued(urgent, /^Not enough RD$/);

    const queue = await until(atBi, (q) => q.length === 4 && q.every((e) => e.status === 'WAITING'));
    expect(queue.map((q) => q.transferId)).toEqual([urgent, important, first, behind]);
    expect((await s.bri.stack.app.inject({ method: 'GET', url: '/v1/rd/queue', cookies: s.briOperator.cookies })).statusCode).toBe(404);

    const listed = async (status: string) =>
      ((await s.bri.stack.app.inject({ method: 'GET', url: `/v1/rd/transfers?status=${status}`, cookies: s.briOperator.cookies })).json().items as Transfer[]).map((t) => t.id);
    expect([await listed('QUEUED'), await listed('SETTLED')]).toEqual([[first, behind, important, urgent], []]);

    const before = held('mandiri');
    fund(11n);
    const ends = [await settled(urgent), await settled(important), await settled(first), await settled(behind)];
    expect(ends.map(blockOf)).toEqual([...ends.map(blockOf)].sort((a, b) => a - b));
    expect([held('mandiri') - before, held('bri')]).toEqual([5n, 0n]);
  });

  it('pays directly what goes before all that waits, and queues what does not', async () => {
    const big = await pay('mandiri', 50n);
    await queued(big, /Not enough RD/);
    fund(10n);
    const direct = s.briScript.submitted!.filter((m) => m === 'transferNoto').length;
    await settled(await pay('bca', 1n, { priority: 1 }));
    expect(s.briScript.submitted!.filter((m) => m === 'transferNoto').length).toBe(direct + 1);

    const small = await pay('bca', 1n);
    await queued(small, /Behind/);
    // Nor does the ledger let the bank's own node pass it.
    const node = scriptedPaladin(s.briScript, s.ledger);
    await expect(node.transferNoto('around-the-queue', s.noto, 'bri.rd.settlement', 'bca.rd.settlement@bca', String(RP), '0x')).rejects.toThrow('NotNext');
    await cancel(big);
    await settled(small);
    s.ledger.fund(s.noto, s.ledger.addressOf('bri', 'bri.rd.settlement'), -8n * RP);
    s.ledger.hooks.get(s.hook)!.mirror.set(s.ledger.addressOf('bri', 'bri.rd.settlement'), 0n);
  });

  it('never queues a transfer to settle or reject', async () => {
    const ended = await reach(await pay('mandiri', 5n, { settleOrReject: true }), (t) => t.status === 'REJECTED');
    expect(ended).toMatchObject({ failure: 'Not enough RD', expiresAt: null });
  });

  it('waits, or is rejected, when it would take the bank below its minimum balance', async () => {
    await maximum('0', '0', String(5n * RP));
    fund(10n);
    const rejected = await reach(await pay('mandiri', 8n, { settleOrReject: true }), (t) => t.status === 'REJECTED' || t.status === 'FAILED');
    expect(rejected).toMatchObject({ status: 'REJECTED', failure: 'Not enough RD' });
    const id = await pay('mandiri', 8n);
    await queued(id, /^Not enough RD$/);
    fund(3n);
    await settled(id);
    expect(held('bri')).toBe(5n);
    await maximum('0');
    await settled(await pay('mandiri', 5n));
  });

  it('fails at once when its payee cannot receive it, and tells the payer no more than that', async () => {
    fund(5n);
    const refused = async () => (await reach(await pay('mandiri', 5n), (t) => t.status === 'FAILED')).failure;
    await maximum(String((held('mandiri') + 1n) * RP));
    expect(await refused()).toBe('Its payee cannot receive RD now');
    await maximum('0');
    const eligibility = (organizationId: string, eligible: boolean) => policy({ change: 'eligibility', organizationId, wallet: `${organizationId}.rd.settlement`, eligible });
    await eligibility('mandiri', false);
    expect(await refused()).toBe('Its payee cannot receive RD now');
    await eligibility('mandiri', true);
    await eligibility('bri', false);
    expect(await refused()).toMatch(/NotEligible/);
    await eligibility('bri', true);
    await settled(await pay('mandiri', 5n));
  });

  it('moves in the queue by two persons and a signature, and an urgent one stays urgent', async () => {
    const [a, b] = [await pay('mandiri', 5n), await pay('bca', 5n)];
    await queued(a, /Not enough RD/);
    await queued(b, /Behind/);
    const reorder = (payload: object) => instruct('rd.transfer.reorder', payload);
    expect((await reorder({ transferId: b, urgent: false, priority: 1 })).statusCode).toBe(200);
    expect((await reorder({ transferId: b, urgent: false, priority: 2 })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:change-pending' });
    await reach(b, (t) => t.priority === 1 && !t.changePending && t.failure === 'Not enough RD');
    expect((await reorder({ transferId: b, urgent: true, priority: 4 })).statusCode).toBe(200);
    await reach(b, (t) => t.urgent && t.priority === 4 && !t.changePending);
    expect((await reorder({ transferId: b, urgent: false, priority: 4 })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:transfer-stays-urgent' });

    fund(5n);
    await settled(b);
    await queued(a, /Not enough RD/);
    await cancel(a);
    expect((await instruct('rd.transfer.cancel', { transferId: a, reason: 'Again' })).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:transfer-not-queued' });
  });

  it('lets BI say which purposes may be urgent', async () => {
    const refused = await reach(await pay('mandiri', 5n, { urgent: true, purposeCode: 'SUPP' }), (t) => t.status === 'REJECTED');
    expect(refused.failure).toBe('BI allows no urgent transfer for purpose SUPP');
    const normal = await pay('mandiri', 5n, { purposeCode: 'SUPP' });
    await queued(normal, /Not enough RD/);
    expect((await instruct('rd.transfer.reorder', { transferId: normal, urgent: true, priority: 1 })).statusCode).toBe(200);
    expect(await reach(normal, (t) => t.changeRefusal !== null)).toMatchObject({ status: 'QUEUED', urgent: false, changePending: false, changeRefusal: 'BI allows no urgent transfer for purpose SUPP' });
    // The refused change used up no number: the next one counts.
    expect((await instruct('rd.transfer.reorder', { transferId: normal, urgent: false, priority: 2 })).statusCode).toBe(200);
    await reach(normal, (t) => t.priority === 2 && !t.changePending);
    await cancel(normal);
  });

  it('passes over a payee that may not receive, and tells the payer no more than that', async () => {
    const toMandiri = await pay('mandiri', 50n);
    const toBca = await pay('bca', 2n);
    await queued(toBca, /Behind/);
    await maximum(String((held('bca') + 2n) * RP));
    fund(52n);
    await settled(toBca);
    expect((await queued(toMandiri, /payee/)).failure).toBe('Its payee cannot receive RD now; it holds up no other transfer');
    await maximum('0');
    await settled(toMandiri);
  });

  it('tells the payer when a limit lowered since keeps its transfer from being paid', async () => {
    const id = await pay('mandiri', 5n);
    await queued(id, /Not enough RD/);
    await maximum('0', String(4n * RP));
    await queued(id, /^Above the RD transfer limit, which changed since/);
    await cancel(id);
    const over = await reach(await pay('mandiri', 5n), (t) => t.status === 'REJECTED');
    expect(over.failure).toBe('Outside the RD transfer limit');
    await maximum('0');
  });

  it('rejects at the end of the service hours what is still waiting, once Besu is past them', async () => {
    const id = await pay('mandiri', 5n);
    const { expiresAt } = await queued(id, /Not enough RD/);
    s.ledger.now = () => Date.now(); // BI's clock ahead of Besu's
    clock.offsetMs = new Date(expiresAt!).getTime() - Date.now() + 1000;
    await exchange();
    expect((await reach(id, () => true)).status).toBe('QUEUED');
    s.ledger.now = () => clock.now().getTime();
    expect(await reach(id, (t) => t.status === 'REJECTED')).toMatchObject({ failure: 'Its time ended before it could be paid' });
  });

  it('lets no bank wait past the service hours BI keeps', async () => {
    const id = crypto.randomUUID();
    await s.bi.stack.pool.query(
      `INSERT INTO rd_debit (payer, transfer_id, payee, urgent, priority, amount, expiry, purpose_code, contract_ref, nonce, signature)
       VALUES ('bri', $1, 'mandiri', false, 5, 10000, $2, 'CASH', $3, $3, '0x')`,
      [id, new Date(serviceEnd(clock.now()).getTime() + 1000), `0x${'8'.repeat(64)}`],
    );
    const { rows } = await until(() => s.bi.stack.pool.query('SELECT status, reason FROM rd_debit WHERE transfer_id = $1', [id]), (r) => r.rows[0].status !== 'RECEIVED');
    expect(rows[0]).toEqual({ status: 'REJECTED', reason: 'Its time ends after the RD service hours' });
  });

  it('pays once, though the reply of the payment is lost', async () => {
    const id = await pay('mandiri', 5n);
    await queued(id, /Not enough RD/);
    const before = held('mandiri');
    s.biScript.interrupt = { method: 'transferNotoFrom', after: true };
    fund(5n);
    await settled(id);
    expect(s.biScript.interrupt).toBeUndefined();
    expect([held('mandiri') - before, held('bri')]).toEqual([5n, 0n]);
  });

  it('stops counting the RD of a lock whose payee withdrew its acceptance after the deadline', async () => {
    const deadline = Math.floor(clock.now().getTime() / 1000) + 3600;
    const [payer, payee] = [s.ledger.addressOf('bri', 'bri.rd.settlement'), s.ledger.addressOf('mandiri', 'mandiri.rd.settlement')];
    const terms = { payer, payee, amount: String(5n * RP), deadline, nonce: `0x${'7'.repeat(64)}` };
    const digests = rdDigests(s.noto, 1337);
    const acceptance = digests.acceptance(terms);
    fund(5n);
    const lock = (data: string, key: string) =>
      scriptedPaladin(s.briScript, s.ledger).createTransferLock(key, s.noto, 'bri.rd.settlement', [{ to: 'mandiri.rd.settlement@mandiri', amount: terms.amount }], data);
    await expect(lock('0x', 'lock-without')).rejects.toThrow('NotAccepted');
    await lock(acceptanceData(deadline, terms.nonce, scriptedSignature(payee, acceptance)), 'lock-accepted');

    await s.bi.stack.pool.query('INSERT INTO rd_acceptance_withdrawal (payee, nonce, payer, amount, deadline, signature) VALUES ($1, $2, $3, $4, $5, $6)', [
      'mandiri', terms.nonce, 'bri', terms.amount, deadline, scriptedSignature(payee, digests.withdrawal(acceptance)),
    ]);
    const withdrawn = () => [...s.ledger.modules.values()].some((m) => m.queue.acceptances.get(acceptance)?.withdrawn);
    const done = async () => (await s.bi.stack.pool.query('SELECT 1 FROM rd_acceptance_withdrawal WHERE done_at IS NOT NULL')).rowCount === 1;
    await new Promise((r) => setTimeout(r, 100));
    expect([withdrawn(), await done()]).toEqual([false, false]);
    clock.offsetMs = 2 * hour;
    await until(done, Boolean);
    expect(withdrawn()).toBe(true);
  });

  it('ends the service hours today, or tomorrow once they are over (WIB)', () => {
    expect(serviceEnd(new Date('2026-12-21T09:59:00Z'), '17:00').toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(serviceEnd(new Date('2026-12-21T10:00:00Z'), '17:00').toISOString()).toBe('2026-12-22T10:00:00.000Z');
    expect(serviceEnd(new Date('2026-12-21T16:59:00Z')).toISOString()).toBe('2026-12-21T17:00:00.000Z');
    expect(serviceEnd(new Date(Date.parse('2026-12-21T17:00:00Z') + hour)).toISOString()).toBe('2026-12-22T17:00:00.000Z');
  });
});
