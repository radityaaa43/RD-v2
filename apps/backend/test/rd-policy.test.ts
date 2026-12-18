import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from './peer-stack.ts';
import { startStack, type Session } from './stack.ts';
import { leaseGuardAddress } from './issuance-stacks.ts';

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
    { assetRegistryAddress: registry, registryPollMs: 20, notoBaseline: ledger.baseline, leaseGuardAddress },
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
  const change = (session: Session, payload: object) => env.stack.app.inject({ method: 'POST', url: '/v1/rd/policy/changes', ...session, payload });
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
    expect(res.json()).toMatchObject({ policyVersion: 1, limits: limits(), paused: false, marketOpen: true, frozenWallets: [], eligibleWallets: [] });
    expect(env.hook.policyVersion).toBe(1);
    expect(env.hook.limits).toEqual(limits());
  });

  it('lets a BI Policy Administrator change the limits without redeploy, as the next version on the hook', async () => {
    const res = await change(admin, { change: 'limits', limits: limits({ perIssuance: RP_1M, perTransfer: RP_1M }) });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ version: 2, changedBy: admin.user.id, policy: { limits: limits({ perIssuance: RP_1M, perTransfer: RP_1M }) } });
    expect(res.json().transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(env.hook).toMatchObject({ policyVersion: 2, limits: limits({ perIssuance: RP_1M, perTransfer: RP_1M }) });
  });

  it('versions pause, market status and Wallet freeze changes the same way', async () => {
    expect((await change(admin, { change: 'pause', paused: true })).json()).toMatchObject({ version: 3, policy: { paused: true } });
    expect((await change(admin, { change: 'market', open: false })).json()).toMatchObject({ version: 4, policy: { marketOpen: false } });
    const frozen = await change(admin, { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: true });
    expect(frozen.json()).toMatchObject({ version: 5, policy: { frozenWallets: [{ organizationId: 'bri', wallet: 'bri.rd.settlement' }] } });

    expect(env.hook).toMatchObject({ policyVersion: 5, paused: true, marketOpen: false });
    expect(env.hook.frozen.has(env.ledger.addressOf('bri', 'bri.rd.settlement'))).toBe(true);

    await change(admin, { change: 'freeze', organizationId: 'bri', wallet: 'bri.rd.settlement', frozen: false });
    await change(admin, { change: 'market', open: true });
    await change(admin, { change: 'pause', paused: false });
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 8, paused: false, marketOpen: true, frozenWallets: [] });
  });

  it('shows the policy history, newest first, with who changed what', async () => {
    const res = await versions(supervisor);

    expect(res.statusCode).toBe(200);
    const items = res.json().items as { version: number; change: { change: string }; changedBy: string | null }[];
    expect(items.map((v) => v.version)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(items.at(-1)).toMatchObject({ change: { change: 'initialize' }, changedBy: null });
    expect(items[0]).toMatchObject({ change: { change: 'pause', paused: false }, changedBy: admin.user.id, changedByName: expect.any(String) });
  });

  it('audits every change', async () => {
    const { rows } = await env.stack.pool.query("SELECT actor_id, outcome FROM audit_event WHERE action = 'change-rd-policy'");
    expect(rows.length).toBe(7);
    expect(rows.every((r) => r.actor_id === admin.user.id && r.outcome === 'allowed')).toBe(true);
  });

  it('refuses a change by any other BI Business Role (T31 subset)', async () => {
    for (const role of ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.infra-admin', 'bi.issuer-rep', 'bi.user-admin']) {
      const session = await env.stack.signIn(role);
      expect((await change(session, { change: 'pause', paused: true })).statusCode).toBe(403);
    }
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses a Wallet of an Organization outside the approved configuration (decisions of 2026-12-18)', async () => {
    const res = await change(admin, { change: 'freeze', organizationId: 'danamon', wallet: 'danamon.rd.settlement', frozen: true });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:unknown-organization' });
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses limits where the minimum balance is above the maximum balance, changing nothing', async () => {
    const res = await change(admin, { change: 'limits', limits: limits({ maximumBalance: RP_1M, minimumBalance: '10000000100' }) });

    expect(res.statusCode).toBe(400);
    expect(env.hook.policyVersion).toBe(8);
  });

  it('refuses any field that would change ledger scale or a Denomination (AC-13.2)', async () => {
    expect((await change(admin, { change: 'limits', limits: { ...limits(), ledgerScale: 2 } })).statusCode).toBe(400);
    expect((await change(admin, { change: 'denomination', denomination: '100' })).statusCode).toBe(400);
  });

  it('applies a change whose ledger reply was lost before the next one, never sending it twice', async () => {
    env.script.interrupt = { method: 'sendToHook', after: true };
    expect((await change(admin, { change: 'pause', paused: true })).statusCode).toBe(502);
    expect(env.hook).toMatchObject({ policyVersion: 9, paused: true });
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 8, pending: true });

    const next = await change(admin, { change: 'pause', paused: false });

    expect(next.json()).toMatchObject({ version: 10 });
    expect((await versions(admin)).json().items.slice(0, 2)).toMatchObject([
      { version: 10, policy: { paused: false } },
      { version: 9, policy: { paused: true } },
    ]);
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 10, pending: false });
  });

  it('drops a change the hook refused, so the next change takes its version', async () => {
    env.hook.policyVersion = 11; // the hook moved on outside this backend: its next version is 12, not 11
    expect((await change(admin, { change: 'pause', paused: true })).statusCode).toBe(502);
    expect((await policy(admin)).json()).toMatchObject({ policyVersion: 10, pending: false });
    env.hook.policyVersion = 10;
  });

  it('makes a Wallet eligible for RD transfers, and no longer eligible, as the next version on the hook (spec §6.1 rule 3)', async () => {
    const made = await change(admin, { change: 'eligibility', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', eligible: true });
    expect(made.json()).toMatchObject({ version: 11, policy: { eligibleWallets: [{ organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' }] } });
    expect(env.hook.eligible.has(env.ledger.addressOf('mandiri', 'mandiri.rd.settlement'))).toBe(true);

    const removed = await change(admin, { change: 'eligibility', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', eligible: false });
    expect(removed.json()).toMatchObject({ version: 12, policy: { eligibleWallets: [] } });
    expect(env.hook.eligible.size).toBe(0);
  });
});

describe('RD hook policy functions (AC-13.2)', () => {
  it('are exactly the limits, the four flags and eligibility: none reaches ledger scale or a Denomination', () => {
    const { abi } = JSON.parse(readFileSync(new URL('../contracts/RdCoreHook.json', import.meta.url), 'utf8')) as {
      abi: { type: string; name?: string; stateMutability?: string; inputs?: { name: string }[] }[];
    };
    const writes = abi.filter((e) => e.type === 'function' && e.stateMutability !== 'view' && e.stateMutability !== 'pure');
    const policy = writes.filter((f) => /^(set|initialize)/.test(f.name!));

    expect(policy.map((f) => f.name).sort()).toEqual(['initializePolicy', 'setConversionPaused', 'setEligible', 'setFrozen', 'setLimits', 'setMarketOpen', 'setPaused']);
    expect(JSON.stringify(writes)).not.toMatch(/scale|decimals|denomination/i);
  });
});
