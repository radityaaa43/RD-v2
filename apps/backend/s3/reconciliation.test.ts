// S3 (spec §11.2): RD supply reconciliation on the devnet (#81, T7 (c), AC-14.1 for RD). BI's backend talks to its own
// Paladin node and the real Mock RTGS; RD is deployed by BI's saga first. A contract inside RD's hook group then mints on
// Noto without the hook (RR-05): reconciliation must find canonical Noto supply above the hook's mirror and the RTGS
// technical account, raise an incident and set the conversion pause on the hook.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { rdSigningIdentities } from '../src/deployments.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { mockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployLeaseGuard, deployAssetRegistry, fixture, fn, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const minutes = (n: number) => n * 60_000;
const coreHook = JSON.parse(readFileSync(new URL('../contracts/RdCoreHook.json', import.meta.url), 'utf8')) as { abi: { type: string; name?: string }[] };

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};

interface Finding {
  scope: string;
  class: string;
  detail: Record<string, string>;
  incidentId: string | null;
}
interface Run {
  startedAt: string;
  t: string;
  s: string;
  checkpointBlock: number;
  failure: string | null;
  findings: Finding[];
}
type Receipt = { success: boolean; failureMessage?: string; domainReceipt?: { receipt?: { contractAddress?: string } } };

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value).slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('RD supply reconciliation on the devnet', () => {
  const client = paladinOf('bi');
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let stack: Awaited<ReturnType<typeof startStack>>;
  let supervisor: Session;
  let noto: string;
  let hook: string;
  let group: string;

  beforeAll(async () => {
    const paladin = paladinAdapter(bi.paladinUrl);
    const registry = await deployAssetRegistry('bi', `${run}/reconciliation/asset-registry`, rdSigningIdentities.registrar);
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    const mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    stack = await startStack(
      'bi',
      { paladin, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl), mockRtgs },
      { assetRegistryAddress: registry, registryPollMs: 2000, ledgerPollMs: 1000, reconciliationIntervalMs: 5000, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/reconciliation/lease-guard`) },
    );
    await stack.app.ready();
    const [operator, approver] = await Promise.all([stack.signIn('bi.operator'), stack.signIn('bi.approver')]);
    supervisor = await stack.signIn('bi.supervisor');

    const { id } = (await stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const instance = await until(
      async () => (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    noto = instance.noto;
    hook = instance.hook;
    group = instance.steps.find((s: { step: string }) => s.step === 'create-hook-group').verification.groupId;
  }, minutes(15));
  afterAll(async () => {
    await stack?.stop();
    await rtgs?.stop();
  });

  const runs = async () => (await stack.app.inject({ method: 'GET', url: '/v1/reconciliation/runs?limit=5', cookies: supervisor.cookies })).json().items as Run[];
  const nextRun = async (done: (r: Run) => boolean) => {
    const after = new Date().toISOString();
    return (await until(runs, (rs) => rs.some((r) => r.startedAt > after && done(r)), minutes(3))).find((r) => r.startedAt > after && done(r))!;
  };
  const conversionPaused = async () =>
    String(Object.values((await client.pgroup.call({ domain: 'pente', group, from: 'rd-v2.query', to: hook, function: fn(coreHook.abi, 'conversionPaused') as never, input: [] })) as object)[0]);

  test('a mint on Noto that bypasses the hook is detected by reconciliation, raises an incident and sets the conversion pause (T7 c)', async () => {
    // Before: canonical Noto, the mirror and the RTGS technical account agree.
    const clean = await nextRun(() => true);
    expect(clean).toMatchObject({ t: '0', s: '0', failure: null, findings: [] });
    expect(clean.checkpointBlock).toBeGreaterThan(0);

    // An identity on BI's node deploys a contract into RD's hook group and mints through the group, the Noto's notary.
    const attacker = rdSigningIdentities.deployment;
    const rogue = fixture('RogueMinter.sol', 'RogueMinter');
    const deployed = (await client.pollForReceipt(
      await client.pgroup.sendTransaction({ domain: 'pente', group, from: attacker, bytecode: rogue.bytecode, function: { type: 'constructor', inputs: [] } as never, input: {} }),
      minutes(2),
      true,
    )) as Receipt;
    const inGroup = deployed.domainReceipt!.receipt!.contractAddress!;
    const amount = 50_000_000_000n; // Rp5,000,000
    const owner = await client.ptx.resolveVerifier(`${run}.rogue.wallet`, 'ecdsa:secp256k1', 'eth_address');
    const schemas = (await client.pstate.listSchemas('noto')) as { id: string; signature: string }[];
    const coin = schemas.find((s) => s.signature.startsWith('type=NotoCoin('))!;
    const state = (await client.pstate.storeState('noto', noto, coin.id, { salt: `0x${randomBytes(32).toString('hex')}`, owner, amount: amount.toString() })) as { id: string };
    const minted = (await client.pollForReceipt(
      await client.pgroup.sendTransaction({
        domain: 'pente',
        group,
        from: attacker,
        to: inGroup,
        function: fn(rogue.abi, 'mint') as never,
        input: { noto, txId: `0x${randomBytes(32).toString('hex')}`, outputs: [state.id] },
      }),
      minutes(2),
      true,
    )) as Receipt;
    expect(minted.success, minted.failureMessage).toBe(true);

    const found = await nextRun((r) => r.findings.some((f) => f.class === 'MISMATCH'));
    const supply = found.findings.find((f) => f.scope === 'RD_SUPPLY')!;
    const mirror = found.findings.find((f) => f.scope === 'RD_MIRROR')!;
    expect(supply).toMatchObject({ class: 'MISMATCH', detail: { t: '0', s: amount.toString(), difference: `-${amount}` } });
    expect(mirror).toMatchObject({ class: 'MISMATCH', detail: { canonical: amount.toString(), mirror: '0' } });
    expect(supply.incidentId).not.toBeNull();
    expect(mirror.incidentId).toBe(supply.incidentId);

    const pause = await until(
      async () => (await stack.app.inject({ method: 'GET', url: '/v1/rd/conversion-pause', cookies: supervisor.cookies })).json(),
      (p) => p.paused && p.appliedOnLedger,
      minutes(3),
    );
    expect(pause.incidentId).toBe(supply.incidentId);
    expect(await conversionPaused()).toBe('true');
    saveEvidence('81-t7c-bypass-mint', { runId: run, noto, hook, rogue: inGroup, bypassState: state.id, clean, found, pause });
  }, minutes(10));
});
