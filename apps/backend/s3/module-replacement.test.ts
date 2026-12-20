// S3 (spec §11.2): a module of the RD hook replaced while RD circulates (ADR-0025), on the devnet. BI's saga deploys RD
// with the first versions of the policy module, the one that cannot list its Wallets, and of the obligation module; two
// persons and two keys replace them by this build's, at a time Besu checks. The RD a bank holds and the policy stay; the new module rules the next write.
import { readFileSync } from 'node:fs';
import { id as keccakText, ZeroHash } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { moduleSlot, paladinAdapter, rdKinds, type HookGroup, type PaladinAdapter } from '../src/paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from '../test/peer-stack.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployContracts, fn, leaseForTheRun, nodeOf, paladinOf, runId as run, saveEvidence, type Abi } from './devnet.ts';

const minutes = (n: number) => n * 60_000;
/** A revert of the hook, by name or by its selector, as the node reports it. */
const reverted = (error: string, ...types: string[]) => new RegExp(`${error}|${keccakText(`${error}(${types.join()})`).slice(2, 10)}`);
const bi = nodeOf('bi');
const first = (module: string) => {
  const { abi, bytecode } = JSON.parse(readFileSync(new URL(`../../../contracts/test/deployed/${module}.json`, import.meta.url), 'utf8')) as { abi: Abi; bytecode: string | { object: string } };
  return { abi, bytecode: typeof bytecode === 'string' ? bytecode : bytecode.object, constructor: abi.find((e) => e.type === 'constructor')! };
};
const firstVersions: Partial<Record<string, ReturnType<typeof first>>> = { RdPolicy: first('RdPolicy'), RdObligation: first('RdObligation') };

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('replacing the RD policy module on the devnet', () => {
  const node = paladinAdapter(bi.paladinUrl);
  /** BI's node, but a module that carries no Wallets over is deployed in its first version, if this build has another. */
  const paladin: PaladinAdapter = {
    ...node,
    async deployModule(key, group, args) {
      const version = firstVersions[args.module];
      if (!version || args.wallets?.length) return node.deployModule(key, group, args);
      const client = paladinOf('bi');
      const id = await client.pgroup.sendTransaction({
        idempotencyKey: key, domain: 'pente', group: group.id, from: args.deployer, bytecode: version.bytecode, function: version.constructor,
        input: args.module === 'RdPolicy' ? { core_: args.hook } : { core_: args.hook, chainId_: args.chainId },
      } as never);
      const receipt = (await client.pollForReceipt(id, 120_000, true)) as unknown as { success: boolean; failureMessage?: string; transactionHash: string; blockNumber: number; domainReceipt: { receipt: { contractAddress: string } } };
      if (!receipt.success) throw new Error(receipt.failureMessage);
      return { transactionId: id, transactionHash: receipt.transactionHash, blockNumber: Number(receipt.blockNumber), contractAddress: receipt.domainReceipt.receipt.contractAddress };
    },
  };
  let stack: Awaited<ReturnType<typeof startStack>>;
  let admin: Session;
  let approver: Session;
  let group: HookGroup;
  let hook: string;
  let noto: string;

  const get = async (url: string) => (await stack.app.inject({ method: 'GET', url, cookies: admin.cookies })).json();
  const change = (payload: object) => approvedRdPolicyChange(stack.app, admin, approver, payload, minutes(2));
  const replacement = async () => (await get('/v1/rd/modules')).replacements[0] as { id: string; status: string; address: string; failure: string | null; transactionHash: string; carried: object[] };
  const instruct = async (operation: string, payload: object) => {
    const made = await stack.app.inject({ method: 'POST', url: '/v1/instructions', ...admin, payload: { operation, payload } });
    expect(made.statusCode, made.body).toBe(201);
    const approved = await stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...approver });
    expect(approved.statusCode, approved.body).toBe(200);
  };
  const prepared = async (module = 'RdPolicy') => {
    const made = await stack.app.inject({ method: 'POST', url: '/v1/rd/modules/replacements', ...admin, payload: { module } });
    expect(made.statusCode, made.body).toBe(201);
    return until(replacement, (r) => r.status === 'READY');
  };
  const mint = async (label: string, amount = '500000000') => {
    const owner = 'bri.rd.settlement@bri';
    const key = keccakText(`${run}/module-replacement/${label}`);
    await node.sendToHook(`${run}/module-replacement/register-${label}`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      key, rdKinds.ISSUANCE, await node.resolveSigningIdentity(owner), amount, keccakText(`${run}/module-replacement/rtgs-${label}`), ZeroHash,
    ]);
    return node.mintNoto(`${run}/module-replacement/mint-${label}`, noto, rdSigningIdentities.minter, owner, amount, key);
  };

  beforeAll(async () => {
    const contracts = await deployContracts('module-replacement', leaseForTheRun);
    stack = await startStack(
      'bi',
      { paladin, besu: besuAdapter(bi.besuUrl), ipfs: ipfsAdapter(bi.ipfsUrl), peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))) },
      { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000, notoBaseline: await approvedNotoBaseline(), moduleNoticeMs: 30_000 },
    );
    const operator = await stack.signIn('bi.operator');
    approver = await stack.signIn('bi.approver');
    admin = await stack.signIn('bi.policy-admin');
    const terms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
    const { id } = (await stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms } })).json();
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const instance = await until(
      async () => (await stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    ({ hook, noto } = instance);
    group = { id: instance.steps.find((s: { step: string }) => s.step === 'create-hook-group').verification.groupId, address: instance.group };
    // The record names the version that was deployed.
    await stack.pool.query(`UPDATE deployment_step SET verification = verification || $1 WHERE step = 'deploy-policy-module'`, [{ moduleVersion: 'RdPolicy@first' }]);
    await stack.pool.query(`UPDATE deployment_step SET verification = verification || $1 WHERE step = 'deploy-obligation-module'`, [{ moduleVersion: 'RdObligation@first' }]);
  }, minutes(15));
  afterAll(async () => {
    await stack?.stop();
  });

  test('two persons and two keys replace it at its time; what circulates and the policy stay', async () => {
    const limits = { totalCirculation: '100000000000000000', perIssuance: '1000000000', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' };
    expect(await change({ change: 'limits', limits })).not.toBeNull();
    for (const org of ['bri', 'mandiri']) expect(await change({ change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true })).not.toBeNull();
    expect(await change({ change: 'suspension', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', suspended: true })).not.toBeNull();
    await mint('before');
    const before = await node.installedModule(group, hook, 'RdPolicy');

    const ready = await prepared();
    expect(ready.carried).toHaveLength(3);
    await instruct('rd.module.replace', { replacementId: ready.id, activateAt: new Date(Date.now() + 90_000).toISOString(), reason: 'Newer rules' });
    await until(replacement, (r) => r.status === 'CONFIRMED');
    // Before its time Besu refuses it, whoever sends it and whatever this backend's clock says.
    const early = await node.sendToHook(`${run}/module-replacement/early`, group, hook, rdSigningIdentities.policyAdmin, 'replaceModule', [moduleSlot('RdPolicy')]).then(
      () => null,
      (err: Error) => `${err.message} ${(err.cause as Error | undefined)?.message ?? ''}`,
    );
    expect(early).toMatch(reverted('NotYetValid'));
    expect(await node.installedModule(group, hook, 'RdPolicy')).toBe(before);
    await mint('meanwhile');

    const installed = await until(replacement, (r) => r.status !== 'CONFIRMED');
    expect(installed).toMatchObject({ status: 'INSTALLED', failure: null });
    expect(await node.installedModule(group, hook, 'RdPolicy')).toBe(installed.address);
    expect(installed.address).not.toBe(before);

    // The new module rules: the same limit and suspension, the next version of the policy, and RD goes on.
    await expect(mint('over', '2000000000')).rejects.toThrow(reverted('AboveMaximum', 'uint8'));
    await mint('after');
    expect(await paladinAdapter(nodeOf('bri').paladinUrl).notoBalance(noto, 'bri.rd.settlement')).toBe('1500000000');
    expect(await change({ change: 'suspension', organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', suspended: false })).toMatchObject({ version: 6 });
    // The first module takes no change any more: it is not the one the hook asks.
    const stale = await paladinOf('bi').pgroup.call({ domain: 'pente', group: group.id, from: 'rd-v2.query', to: before, function: fn(firstVersions.RdPolicy!.abi, 'policyVersion') as never, input: [] } as never);
    expect(String(Object.values(stale as object)[0])).toBe('5');
    const { modules } = await get('/v1/rd/modules');
    expect(modules.find((m: { module: string }) => m.module === 'RdPolicy').version).toMatch(/^RdPolicy@0x/);
    saveEvidence('module-replacement', { runId: run, hook, noto, first: before, installed, early });
  }, minutes(15));

  test('then the first obligation module is replaced too, and the bank pays as before', async () => {
    const before = await node.installedModule(group, hook, 'RdObligation');
    const ready = await prepared('RdObligation');
    await instruct('rd.module.replace', { replacementId: ready.id, activateAt: new Date(Date.now() + 60_000).toISOString(), reason: 'A queue banks order' });
    const installed = await until(replacement, (r) => ['INSTALLED', 'CANCELLED'].includes(r.status));
    expect(installed).toMatchObject({ status: 'INSTALLED', failure: null });
    expect(await node.installedModule(group, hook, 'RdObligation')).toBe(installed.address);
    expect(installed.address).not.toBe(before);
    const bri = paladinAdapter(nodeOf('bri').paladinUrl);
    await bri.transferNoto(`${run}/module-replacement/pay`, noto, 'bri.rd.settlement', 'mandiri.rd.settlement@mandiri', '100000000', '0x');
    expect(await bri.notoBalance(noto, 'bri.rd.settlement')).toBe('1400000000');
  }, minutes(10));

  test('called off, the confirmed module can no longer be installed, also by the key that could', async () => {
    const inUse = await node.installedModule(group, hook, 'RdPolicy');
    await stack.pool.query(`UPDATE module_replacement SET to_version = 'RdPolicy@second' WHERE status = 'INSTALLED' AND module = 'RdPolicy'`);
    const ready = await prepared(); // now from a module that lists its Wallets
    await instruct('rd.module.replace', { replacementId: ready.id, activateAt: new Date(Date.now() + 45_000).toISOString(), reason: 'Newer rules' });
    await until(replacement, (r) => r.status === 'CONFIRMED');
    await instruct('rd.module.cancel', { replacementId: ready.id, reason: 'Not yet' });
    expect(await until(replacement, (r) => ['CANCELLED', 'INSTALLED'].includes(r.status))).toMatchObject({ status: 'CANCELLED', failure: 'Not yet' });

    await new Promise((r) => setTimeout(r, 50_000)); // past its time
    await expect(node.sendToHook(`${run}/module-replacement/late`, group, hook, rdSigningIdentities.policyAdmin, 'replaceModule', [moduleSlot('RdPolicy')])).rejects.toThrow(reverted('InvalidModule'));
    expect(await node.installedModule(group, hook, 'RdPolicy')).toBe(inUse);
  }, minutes(10));
});
