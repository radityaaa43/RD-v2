// Replacing the RD policy module while RD circulates (ADR-0025), at S1: BI's and Bank BRI's backends on one scripted ledger.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { moduleSlot } from '../src/paladin.ts';
import { startIssuanceStacks, until, retryAtOnce, type IssuanceStacks } from './issuance-stacks.ts';
import { clock } from './peer-stack.ts';
import { purposeBytes, rdDigests, transferKind } from '../src/rd-terms.ts';
import { scriptedPaladin, scriptedSignature } from './scripted-paladin.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import type { Session } from './stack.ts';

interface Replacement {
  id: string;
  status: string;
  address: string | null;
  toVersion: string;
  carried: { organizationId: string; wallet: string }[];
  failure: string | null;
}

const minute = 60_000;
const first = `RdPolicy@0x${'1'.repeat(64)}`;
const slot = moduleSlot('RdPolicy');

describe('replacing a module of the RD hook', () => {
  let s: IssuanceStacks;
  let admin: Session;
  beforeAll(async () => {
    s = await startIssuanceStacks(undefined, {}, { moduleNoticeMs: 10 * minute });
    s.ledger.now = () => clock.now().getTime();
    admin = await s.bi.stack.signIn('bi.policy-admin');
    await retryAtOnce(s.bi.stack.pool);
    // RD was deployed with an earlier version than this build's.
    await s.bi.stack.pool.query(`UPDATE deployment_step SET verification = verification || $1 WHERE step = 'deploy-policy-module'`, [{ moduleVersion: first }]);
  });
  afterEach(() => {
    clock.offsetMs = 0;
  });
  afterAll(() => s.stop());

  const app = () => s.bi.stack.app;
  const modules = async () =>
    (await app().inject({ method: 'GET', url: '/v1/rd/modules', cookies: admin.cookies })).json() as { modules: { module: string; version: string; replaceable: boolean }[]; replacements: Replacement[] };
  const prepare = (session = admin) => app().inject({ method: 'POST', url: '/v1/rd/modules/replacements', ...session, payload: { module: 'RdPolicy' } });
  const latest = (done: (r: Replacement) => boolean) => until(async () => (await modules()).replacements[0]!, done);
  const prepared = async () => {
    const made = await prepare();
    expect(made.statusCode, made.body).toBe(201);
    return latest((r) => r.status === 'READY');
  };
  const instruct = (operation: string, payload: object) => app().inject({ method: 'POST', url: '/v1/instructions', ...admin, payload: { operation, payload } });
  const approve = (id: string, session = s.biApprover) => app().inject({ method: 'POST', url: `/v1/instructions/${id}/approve`, ...session });
  const inMinutes = (n: number) => new Date(clock.now().getTime() + n * minute).toISOString();
  const schedule = async (replacementId: string, status = 'CONFIRMED') => {
    const made = await instruct('rd.module.replace', { replacementId, activateAt: inMinutes(20), reason: 'Newer rules' });
    expect(made.statusCode, made.body).toBe(201);
    const approved = await approve(made.json().id);
    expect(approved.statusCode, approved.body).toBe(200);
    return latest((r) => r.status === status);
  };
  const hook = () => s.ledger.hooks.get(s.hook)!;
  const eligible = (organizationId: string, value = true) => ({ change: 'eligibility', organizationId, wallet: `${organizationId}.rd.settlement`, eligible: value });
  const notices = async () => {
    await s.bi.deliver();
    await s.bri.process();
    return (await s.bri.stack.app.inject({ method: 'GET', url: '/v1/rd/module-notices', cookies: s.briOperator.cookies })).json() as { id: string }[];
  };

  it('prepares only from a record that is the policy on the ledger, and only for a Policy Administrator', async () => {
    expect((await prepare(s.biApprover)).statusCode).toBe(403);

    hook().policyVersion! += 1; // a change this backend did not make
    expect((await prepare()).statusCode).toBe(201);
    const held = await latest((r) => r.failure !== null);
    expect(held).toMatchObject({ status: 'PREPARING', address: null, failure: 'the policy on the ledger is version 3, and this record holds 2 versions up to 2' });

    hook().policyVersion! -= 1;
    const ready = await latest((r) => r.status === 'READY');
    expect(ready).toMatchObject({ failure: null, carried: [{ organizationId: 'bi', wallet: 'bi.rd.treasury' }, { organizationId: 'bri', wallet: 'bri.rd.settlement' }] });
    expect(s.ledger.modules.get(ready.address!)!.wallets).toEqual([s.ledger.addressOf('bi', 'bi.rd.treasury'), s.ledger.addressOf('bri', 'bri.rd.settlement')]);
    expect(hook().installed.get('RdPolicy')).not.toBe(ready.address);
  });

  it('is approved by a second person, no sooner than the notice before its time, and only with every Wallet of the policy', async () => {
    const ready = await prepared();
    const soon = await instruct('rd.module.replace', { replacementId: ready.id, activateAt: inMinutes(9), reason: 'Newer rules' });
    expect(soon.json()).toMatchObject({ status: 422, type: 'urn:rd-v2:problem:notice-too-short' });

    const made = (await instruct('rd.module.replace', { replacementId: ready.id, activateAt: inMinutes(20), reason: 'Newer rules' })).json();
    expect((await approve(made.id, admin)).statusCode).toBe(403);
    await approvedRdPolicyChange(app(), admin, s.biApprover, eligible('mandiri'));
    expect((await approve(made.id)).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:wallets-changed' });

    expect((await prepared()).carried.map((w) => w.organizationId)).toEqual(['bi', 'bri', 'mandiri']);
  });

  it('called off by two persons, it can no longer be installed, and the banks hear so', async () => {
    // The banks have their notice from the approval, though the ledger is down and the hook knows nothing yet.
    const ready = await prepared();
    s.biScript.down = true;
    const { id, address } = await schedule(ready.id, 'APPROVED');
    expect((await notices()).map((n) => n.id)).toEqual([id]);
    s.biScript.down = false;
    await latest((r) => r.status === 'CONFIRMED');
    expect(hook().proposals.get(slot)).toMatchObject({ module: address, confirmed: true });
    expect((await prepare()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:replacement-open' });

    const cancel = await instruct('rd.module.cancel', { replacementId: id, reason: 'Not yet' });
    expect((await approve(cancel.json().id)).statusCode).toBe(200);
    expect(await latest((r) => r.status === 'CANCELLED')).toMatchObject({ failure: 'Not yet' });

    const inUse = hook().installed.get('RdPolicy');
    expect(inUse).not.toBe(address);
    expect(hook().proposals.get(slot)).toMatchObject({ module: inUse, confirmed: false });
    expect(await notices()).toEqual([]);
  });

  it('refused by the new module, it ends and the one in use stays', async () => {
    const { address } = await schedule((await prepared()).id);
    const inUse = hook().installed.get('RdPolicy');
    s.ledger.refusedModules.add(address!);
    clock.offsetMs = 21 * minute;

    const ended = await latest((r) => r.status === 'CANCELLED');
    expect(ended.failure).toMatch(/^The hook refused the new module: .*NotCarriedOver/);
    expect(hook().installed.get('RdPolicy')).toBe(inUse);
    expect(hook().proposals.get(slot)).toMatchObject({ confirmed: false });
  });

  it('takes over at its time and not before, with every value; until then the policy takes no new Wallet', async () => {
    const { id, address, toVersion } = await schedule((await prepared()).id);
    const change = (payload: object) => instruct('rd.policy.change', payload);
    expect((await change(eligible('bca'))).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:module-replacement-waiting' });
    expect(await approvedRdPolicyChange(app(), admin, s.biApprover, { change: 'suspension', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', suspended: true })).not.toBeNull();

    // This backend's clock ahead of Besu's: Besu refuses, and it goes again.
    s.ledger.now = () => Date.now();
    clock.offsetMs = 21 * minute;
    expect((await latest((r) => r.failure !== null)).failure).toMatch(/NotYetValid/);
    expect(hook().installed.get('RdPolicy')).not.toBe(address);
    s.ledger.misreads = 1; // one wrong read is no difference
    s.ledger.now = () => clock.now().getTime();

    expect(await latest((r) => r.status === 'INSTALLED')).toMatchObject({ id, failure: null });
    expect(hook().paused).toBe(false);
    expect(hook().installed.get('RdPolicy')).toBe(address);
    expect([...hook().suspended]).toEqual([s.ledger.addressOf('mandiri', 'mandiri.rd.settlement')]);
    expect((await modules()).modules.find((m) => m.module === 'RdPolicy')).toEqual({ module: 'RdPolicy', version: toVersion, replaceable: false });
    expect((await prepare()).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:module-up-to-date' });
    expect(await approvedRdPolicyChange(app(), admin, s.biApprover, eligible('bca'))).not.toBeNull();
  });

  describe('the payment queue', () => {
    const queueSlot = moduleSlot('RdObligation');
    const entry = (digit: string) => ({
      kind: transferKind,
      urgent: false,
      priority: 5,
      payer: s.ledger.addressOf('bri', 'bri.rd.settlement'),
      payee: s.ledger.addressOf('bi', 'bi.rd.treasury'),
      amount: '10000',
      notBefore: 0,
      expiry: Math.floor(clock.now().getTime() / 1000) + 7200,
      purposeCode: purposeBytes('CASH'),
      contractRef: `0x${digit.repeat(64)}`,
      nonce: `0x${digit.repeat(64)}`,
    });
    const replaceQueue = async () => {
      await s.bi.stack.pool.query(`UPDATE deployment_step SET verification = verification || $1 WHERE step = 'deploy-obligation-module'`, [{ moduleVersion: `RdObligation@0x${'1'.repeat(64)}` }]);
      await s.bi.stack.pool.query(`UPDATE module_replacement SET to_version = $1 WHERE module = 'RdObligation'`, [`RdObligation@0x${'1'.repeat(64)}`]);
      const made = await app().inject({ method: 'POST', url: '/v1/rd/modules/replacements', ...admin, payload: { module: 'RdObligation' } });
      expect(made.statusCode, made.body).toBe(201);
      return schedule((await latest((r) => r.status === 'READY')).id);
    };
    const operator = (key: string, method: 'submitDebit', args: unknown[]) => scriptedPaladin(s.biScript, s.ledger).sendToHook(key, s.ledger.hooks.get(s.hook)!.group, s.hook, 'bi.rd.operator', method, args);
    const submit = async (digit: string) => {
      const terms = entry(digit);
      const id = rdDigests(s.noto, 1337).debit(terms);
      await operator(`queue-${digit}`, 'submitDebit', [terms, scriptedSignature(terms.payer, id)]);
      return id;
    };

    it('is replaced with every waiting entry', async () => {
      const id = await submit('a');
      const { address } = await replaceQueue();
      clock.offsetMs = 21 * minute;
      expect(await latest((r) => r.status === 'INSTALLED')).toMatchObject({ module: 'RdObligation', failure: null });
      expect(hook().installed.get('RdObligation')).toBe(address);
      expect(hook().proposals.get(queueSlot)).toBeUndefined();
      expect([...s.ledger.modules.get(address!)!.queue.entries.keys()]).toEqual([id]);
      expect(hook().paused).toBe(false);
    });

    it('that came over without its entries pauses RD', async () => {
      const { id, address } = await replaceQueue();
      s.ledger.lostQueues.add(address!);
      clock.offsetMs = 21 * minute;
      expect((await latest((r) => r.status === 'INSTALLED')).failure).toBe('The new module says something else than the one it replaced: RD is paused');
      expect(hook().paused).toBe(true);
      expect((await s.bi.stack.pool.query(`SELECT 1 FROM incident WHERE kind = 'module-replacement-differs' AND key = $1`, [id])).rowCount).toBe(1);
      expect(await approvedRdPolicyChange(app(), admin, s.biApprover, { change: 'pause', paused: false })).not.toBeNull();
    });
  });

  /** Replaces the module by one that `spoil` made wrong: RD is paused, an incident raised. */
  const differing = async (spoil: (address: string) => unknown) => {
    await s.bi.stack.pool.query(`UPDATE module_replacement SET to_version = $1 WHERE status = 'INSTALLED'`, [first]);
    const { id, address } = await schedule((await prepared()).id);
    spoil(address!);
    clock.offsetMs = 21 * minute;

    expect((await latest((r) => r.status === 'INSTALLED')).failure).toBe('The new module says something else than the one it replaced: RD is paused');
    expect(hook().paused).toBe(true);
    const { rows } = await s.bi.stack.pool.query(`SELECT 1 FROM incident WHERE kind = 'module-replacement-differs' AND key = $1`, [id]);
    expect(rows).toHaveLength(1);
  };

  it('pauses RD when the module in use counts another policy version, which the record cannot follow', async () => {
    const version = hook().policyVersion!;
    await differing((address) => s.ledger.misversionedModules.add(address));
    expect(hook().policyVersion).toBe(version + 2);
    Object.assign(hook(), { policyVersion: version, paused: false });
  });

  it('pauses RD when the module in use lacks a Wallet, until two persons lift the pause', async () => {
    await differing((address) => s.ledger.modules.get(address)!.wallets.pop());
    expect(await approvedRdPolicyChange(app(), admin, s.biApprover, { change: 'pause', paused: false })).not.toBeNull();
    expect(hook().paused).toBe(false);
  });
});
