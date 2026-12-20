import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from './peer-stack.ts';
import { startStack, type Session } from './stack.ts';
import { hookContracts, retryAtOnce } from './issuance-stacks.ts';
import { couponPaymentRefusal, currentRdPolicy, mintPolicyRefusal, redemptionRefusal } from '../src/rd-policy.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
  businessCalendar: 'IDJA-2026-v1',
};

const RP_10_TRILIUN = '100000000000000000'; // at ledger scale 4
const RP_1M = '10000000000';

/** A BI backend with an ACTIVE RD Asset Instance on a scripted ledger. */
async function biWithActiveRd() {
  const ledger = new ScriptedLedger();
  const script: PaladinScript = { node: 'bi', blockHeight: 1 };
  const paladin = scriptedPaladin(script, ledger);
  const registry = deployScriptedRegistry(script, ledger, 'bi.asset.registrar');
  const stack = await startStack(
    'bi',
    {
      paladin,
      besu: scriptedBesu(ledger),
      ipfs: scriptedIpfs(new Map()),
      // The banks of the approved Organization configuration (the peer directory).
      peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))),
    },
    { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20, notoBaseline: ledger.baseline, ...hookContracts },
  );
  const operator = await stack.signIn('bi.operator');
  const approver = await stack.signIn('bi.approver');
  const post = (url: string, session: Session, payload?: object) => stack.app.inject({ method: 'POST', url, ...session, payload });
  const { id } = (await post('/v1/asset-instances', operator, { terms: rdTerms })).json();
  await post(`/v1/asset-instances/${id}/submit`, operator);
  await post(`/v1/asset-instances/${id}/approve`, approver);
  for (let i = 0; ; i++) {
    const instance = (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
    if (instance.status === 'ACTIVE') return { stack, ledger, script, hook: ledger.hooks.get(instance.hook)!, operator, approver };
    if (i > 300) throw new Error('RD never became ACTIVE');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('RD policy administration (FR-13)', () => {
  let env: Awaited<ReturnType<typeof biWithActiveRd>>;
  let admin: Session;
  let supervisor: Session;
  beforeAll(async () => {
    env = await biWithActiveRd();
    admin = await env.stack.signIn('bi.policy-admin');
    supervisor = await env.stack.signIn('bi.supervisor');
  });
  afterAll(() => env.stack.stop());

  const policy = (session: Session) => env.stack.app.inject({ method: 'GET', url: '/v1/rd/policy', cookies: session.cookies });
  const versions = (session: Session) => env.stack.app.inject({ method: 'GET', url: '/v1/rd/policy/versions', cookies: session.cookies });
  const submit = (session: Session, payload: object) =>
    env.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...session, payload: { operation: 'rd.policy.change', payload } });
  const change = (payload: object) => approvedRdPolicyChange(env.stack.app, admin, env.approver, payload);
  const limits = (overrides: object = {}) => ({
    totalCirculation: RP_10_TRILIUN,
    perIssuance: '0',
    perRedemption: '0',
    perTransfer: '0',
    maximumBalance: '0',
    minimumBalance: '0',
    ...overrides,
  });

  it('starts at version 1 with the §6.2 defaults: only the circulation cap is active', async () => {
    const res = await policy(admin);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ policyVersion: 1, limits: limits(), paused: false, marketOpen: true, frozenWallets: [], suspendedWallets: [], eligibleWallets: [] });
    expect(env.hook.policyVersion).toBe(1);
    expect(env.hook.limits).toEqual(limits());
  });

  it('a change is an Instruction: nothing reaches the hook until a BI Approver approves it, and nobody approves their own', async () => {
    const made = await submit(admin, { change: 'pause', paused: true });
    expect(made.statusCode).toBe(201);
    const own = await env.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...admin });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 20));

    expect(own.statusCode).toBe(403);
    expect(env.hook.policyVersion).toBe(1);
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 1, pending: false, paused: false });
    expect((await env.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/reject`, ...env.approver })).statusCode).toBe(200);
  });

  it('lets a BI Policy Administrator change the limits without redeploy, as the next version on the hook, with maker and checker', async () => {
    const made = await change({ change: 'limits', limits: limits({ perIssuance: RP_1M }) });

    expect(made).toMatchObject({ version: 2, changedBy: admin.user.id, checkerId: env.approver.user.id, policy: { limits: limits({ perIssuance: RP_1M }) } });
    expect(made!.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(env.hook).toMatchObject({ policyVersion: 2, limits: limits({ perIssuance: RP_1M }) });
  });

  it('versions pause, market status and Wallet freeze changes the same way', async () => {
    expect(await change({ change: 'pause', paused: true })).toMatchObject({ version: 3, policy: { paused: true } });
    expect(await change({ change: 'market', open: false })).toMatchObject({ version: 4, policy: { marketOpen: false } });
    const frozen = await change({ change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true });
    expect(frozen).toMatchObject({ version: 5, policy: { frozenWallets: [{ organizationId: 'bri', wallet: 'bri.rd.settlement' }] } });

    expect(env.hook).toMatchObject({ policyVersion: 5, paused: true, marketOpen: false });
    expect(env.hook.frozen.has(env.ledger.addressOf('bri', 'bri.rd.settlement'))).toBe(true);

    await change({ change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: false });
    await change({ change: 'market', open: true });
    await change({ change: 'pause', paused: false });
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 8, paused: false, marketOpen: true, frozenWallets: [] });
  });

  it('shows the policy history, newest first, with who made and who approved each change', async () => {
    const res = await versions(supervisor);

    expect(res.statusCode).toBe(200);
    const items = res.json().items as { version: number; change: { change: string }; changedBy: string | null }[];
    expect(items.map((v) => v.version)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(items.at(-1)).toMatchObject({ change: { change: 'initialize' }, changedBy: null, checkerId: null });
    expect(items[0]).toMatchObject({ change: { change: 'pause', paused: false }, changedBy: admin.user.id, changedByName: expect.any(String), checkerId: env.approver.user.id });
  });

  it('audits every submission and approval', async () => {
    const { rows } = await env.stack.pool.query("SELECT action, actor_id FROM audit_event WHERE target LIKE 'rd.policy.change %' AND outcome = 'allowed'");
    expect(rows.filter((r) => r.action === 'submit-instruction').every((r) => r.actor_id === admin.user.id)).toBe(true);
    expect(rows.filter((r) => r.action === 'approve-instruction')).toHaveLength(7);
  });

  it('refuses a change made by any other BI Business Role, and an approval by anyone but a BI Approver (T31 subset)', async () => {
    for (const role of ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.infra-admin', 'bi.issuer-rep', 'bi.user-admin']) {
      const session = await env.stack.signIn(role);
      expect((await submit(session, { change: 'pause', paused: true })).statusCode).toBe(403);
    }
    const made = await submit(admin, { change: 'pause', paused: true });
    const operator = await env.stack.signIn('bi.operator');
    expect((await env.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...operator })).statusCode).toBe(403);
    await env.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/reject`, ...env.approver });
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses a Wallet of an Organization outside the approved configuration (decisions of 2026-12-18)', async () => {
    const res = await submit(admin, { change: 'freeze', organizationId: 'danamon', wallet: 'danamon.rd.settlement', frozen: true });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:unknown-organization' });
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses limits where the minimum balance is above the maximum balance, changing nothing', async () => {
    const res = await submit(admin, { change: 'limits', limits: limits({ maximumBalance: RP_1M, minimumBalance: '10000000100' }) });

    expect(res.statusCode).toBe(400);
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses any field that would change ledger scale or a Denomination (AC-13.2)', async () => {
    expect((await submit(admin, { change: 'limits', limits: { ...limits(), ledgerScale: 2 } })).statusCode).toBe(400);
    expect((await submit(admin, { change: 'denomination', denomination: '100' })).statusCode).toBe(400);
  });

  it('applies a change whose ledger reply was lost, never sending it twice', async () => {
    env.script.interrupt = { method: 'sendToHook', after: true };

    expect(await change({ change: 'pause', paused: true })).toMatchObject({ version: 9, policy: { paused: true } });
    expect(env.hook).toMatchObject({ policyVersion: 9, paused: true });
    expect(await change({ change: 'pause', paused: false })).toMatchObject({ version: 10 });
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 10, pending: false });
  });

  it('drops a change the hook refused, so the next change takes its version', async () => {
    env.hook.policyVersion = 11; // the hook moved on outside this backend: its next version is 12, not 11
    expect(await change({ change: 'market', open: false })).toBeNull();
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 10, pending: false });
    env.hook.policyVersion = 10;
  });

  it('never drops an approved pause, freeze or suspension the hook refuses: it goes again until it lands, however often', async () => {
    await retryAtOnce(env.stack.pool);
    for (const [on, off] of [
      [{ change: 'pause', paused: true }, { change: 'pause', paused: false }],
      [{ change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true }, { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: false }],
      [{ change: 'suspension', organizationId: 'bri', wallet: 'bri.rd.settlement', suspended: true }, { change: 'suspension', organizationId: 'bri', wallet: 'bri.rd.settlement', suspended: false }],
    ]) {
      const before = env.hook.policyVersion!;
      Object.assign(env.script, { refuse: /^(?!.*\/retry-[7-9]).*$/, refusal: 'Scripted' });
      try {
        expect(await change(on!)).toMatchObject({ version: before + 1 }); // after the seventh refusal
      } finally {
        Object.assign(env.script, { refuse: undefined, refusal: undefined });
      }
      expect(await change(off!)).toMatchObject({ version: before + 2 });
    }
    const { rows } = await env.stack.pool.query("SELECT status FROM incident WHERE kind = 'ledger-write-refused'");
    expect(rows).toHaveLength(3); // raised at the fifth refusal, and the write went on
    env.hook.policyVersion = 10;
    await env.stack.pool.query('DELETE FROM rd_policy_version WHERE version > 10');
  });

  it('makes a Wallet eligible for RD transfers, and no longer eligible, as the next version on the hook (spec §6.1 rule 3)', async () => {
    const made = await change({ change: 'eligibility', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', eligible: true });
    expect(made).toMatchObject({ version: 11, policy: { eligibleWallets: [{ organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' }] } });
    expect(env.hook.eligible.has(env.ledger.addressOf('mandiri', 'mandiri.rd.settlement'))).toBe(true);

    const removed = await change({ change: 'eligibility', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', eligible: false });
    expect(removed).toMatchObject({ version: 12, policy: { eligibleWallets: [] } });
    expect(env.hook.eligible.has(env.ledger.addressOf('mandiri', 'mandiri.rd.settlement'))).toBe(false);
  });

  it('suspends a Wallet: the bank starts no RD Issuance or Redemption, and is still paid what it is owed', async () => {
    const wallet = { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' };
    await change({ change: 'eligibility', ...wallet, eligible: true });
    expect(await change({ change: 'suspension', ...wallet, suspended: true })).toMatchObject({ version: 14, policy: { suspendedWallets: [wallet], eligibleWallets: [wallet] } });
    const address = env.ledger.addressOf('mandiri', 'mandiri.rd.settlement');
    expect(env.hook.suspended).toEqual(new Set([address]));

    const current = await currentRdPolicy(env.stack.pool);
    const bank = { organization_id: 'mandiri', wallet: 'mandiri.rd.settlement', amount: '100' };
    expect(redemptionRefusal(current, bank)).toBe('The wallet is suspended');
    expect(mintPolicyRefusal(current, { ...wallet, amount: '100', perIssuance: true })).toBe('The wallet is suspended');
    expect(mintPolicyRefusal(current, { ...wallet, amount: '100', perIssuance: false })).toBeNull();
    expect(couponPaymentRefusal(current, wallet)).toBeNull();

    expect(await change({ change: 'suspension', ...wallet, suspended: false })).toMatchObject({ version: 15, policy: { suspendedWallets: [] } });
    await change({ change: 'eligibility', ...wallet, eligible: false });
    env.hook.policyVersion = 12;
    await env.stack.pool.query('DELETE FROM rd_policy_version WHERE version > 12');
  });

  it('gives each limit of one change its own version, with the same maker and checker', async () => {
    const made = await change({ change: 'limits', limits: limits({ perRedemption: RP_1M, perTransfer: RP_1M }) });

    expect(made).toMatchObject({ version: 15, policy: { limits: limits({ perRedemption: RP_1M, perTransfer: RP_1M }) } });
    const [transfer, redemption, issuance] = (await versions(supervisor)).json().items;
    expect([issuance, redemption, transfer].map((v) => [v.version, v.policy.limits, v.changedBy, v.checkerId])).toEqual([
      [13, limits(), admin.user.id, env.approver.user.id],
      [14, limits({ perRedemption: RP_1M }), admin.user.id, env.approver.user.id],
      [15, limits({ perRedemption: RP_1M, perTransfer: RP_1M }), admin.user.id, env.approver.user.id],
    ]);
    expect(env.hook).toMatchObject({ policyVersion: 15, limits: limits({ perRedemption: RP_1M, perTransfer: RP_1M }) });
  });
});

describe('RD policy module functions (AC-13.2)', () => {
  it('are exactly the limits, the five flags, eligibility and the Wallets of BI: none reaches ledger scale or a Denomination', () => {
    const { abi } = JSON.parse(readFileSync(new URL('../contracts/RdPolicy.json', import.meta.url), 'utf8')) as {
      abi: { type: string; name?: string; stateMutability?: string; inputs?: { name: string }[] }[];
    };
    const writes = abi.filter((e) => e.type === 'function' && e.stateMutability !== 'view' && e.stateMutability !== 'pure');

    expect(writes.map((f) => f.name).sort()).toEqual([
      'initializePolicy', 'setBiWallet', 'setClearing', 'setConversionPaused', 'setEligible', 'setFrozen', 'setLimit', 'setMarketOpen', 'setPaused', 'setSuspended', 'setWalletLimit', 'takeOver',
    ]);
    expect(JSON.stringify(writes)).not.toMatch(/scale|decimals|denomination/i);
  });
});
