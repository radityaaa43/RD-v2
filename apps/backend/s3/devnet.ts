// What every S3 test (spec §11.2) needs from the local devnet: its nodes, raw Besu and kubectl access, the Paladin SDK, the
// S3 contract fixtures and a place for evidence. S3 tests may call the SDK and node RPC directly.
import { execFileSync } from 'node:child_process';
import { keccak256 } from 'ethers';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import type { HookGroup, PaladinAdapter } from '../src/paladin.ts';

const require = createRequire(import.meta.url);
// CommonJS: see src/paladin.ts.
export const sdk = require('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;
export type PaladinClient = InstanceType<typeof sdk.default>;

// "bi=<Paladin RPC>,<Besu RPC>,<IPFS RPC> bri=..." for every Organization, set by devnet.sh smoke.
if (!process.env.DEVNET_NODES) throw new Error('Run the S3 tests with pnpm devnet:smoke, which sets DEVNET_NODES');
export const nodes = process.env.DEVNET_NODES.split(' ').map((entry) => {
  const [org = '', urls = ''] = entry.split('=');
  const [paladinUrl = '', besuUrl = '', ipfsUrl = ''] = urls.split(',');
  return { org, paladinUrl, besuUrl, ipfsUrl };
});

/** An Organization's devnet nodes. */
export function nodeOf(org: string) {
  const node = nodes.find((n) => n.org === org);
  if (!node) throw new Error(`the devnet has no ${org} node`);
  return node;
}

/** A Paladin SDK client for an Organization's node. */
export function paladinOf(org: string): PaladinClient {
  return new sdk.default({ url: nodeOf(org).paladinUrl, onError: () => {} });
}

/** One JSON-RPC call to a Besu node (BI's by default). */
export async function besu<T = unknown>(method: string, params: unknown[] = [], url = nodes[0]!.besuUrl): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** kubectl on the devnet's own context, in an Organization's namespace (its nodes), never the current context (CODING_STANDARDS.md). */
export function kubectl(org: string, ...args: string[]): string {
  return execFileSync('kubectl', ['--context', 'kind-rd-v2-devnet', '-n', `rd-v2-${org}`, ...args], { encoding: 'utf8' });
}

/** ABI and creation bytecode of an S3 fixture contract, built by `forge build` in contracts/. */
export function fixture(file: string, contract: string) {
  const path = new URL(`../../../contracts/out/${file}/${contract}.json`, import.meta.url);
  const json = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: string } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}
export type Abi = { type: string; name?: string }[];

/** The function fragment `name` of an ABI. */
export function fn(abi: Abi, name: string) {
  const fragment = abi.find((e) => e.type === 'function' && e.name === name);
  if (!fragment) throw new Error(`no function ${name}`);
  return fragment;
}

/** Writes a test's evidence to s3/evidence/<name>.json (not committed; results cite it). */
export function saveEvidence(name: string, evidence: unknown) {
  const dir = new URL('./evidence/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(`${name}.json`, dir), `${JSON.stringify(evidence, null, 2)}\n`);
}

export interface RpcCall {
  method: string;
  params: unknown[];
}

/**
 * A JSON-RPC proxy in front of a node that records every call made through it (T32-A RPC traces). Point a client or the
 * adapter at `url`; `calls` lists what was sent, in order.
 */
export async function rpcTrace(target: string) {
  const calls: RpcCall[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    for (const call of [JSON.parse(body)].flat() as RpcCall[]) calls.push({ method: call.method, params: call.params ?? [] });
    const reply = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(await reply.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A fresh name per run, so identities and contracts are never reused (spec §11.7). */
export const runId = `s3-${Date.now().toString(36)}`;

/**
 * Deploys an `AssetRegistry` from an Organization's node (BI's), with `registrar` as its registrar; returns its address.
 * Each S3 run deploys its own, so runs never meet. Production configuration names the registry instead.
 */
export async function deployAssetRegistry(org: string, key: string, registrar: string): Promise<string> {
  const artifact = JSON.parse(readFileSync(new URL('../contracts/AssetRegistry.json', import.meta.url), 'utf8')) as { abi: Abi; bytecode: string };
  const paladin = paladinOf(org);
  const registrarAddress = await paladin.ptx.resolveVerifier(registrar, sdk.Algorithms.ECDSA_SECP256K1, sdk.Verifiers.ETH_ADDRESS);
  const id = await paladin.ptx.sendTransaction({
    idempotencyKey: key,
    type: sdk.TransactionType.PUBLIC,
    abi: artifact.abi as never,
    bytecode: artifact.bytecode,
    function: '',
    from: registrar,
    data: { registrar_: registrarAddress },
  });
  const receipt = (await paladin.pollForReceipt(id, 120_000)) as { success: boolean; contractAddress?: string; failureMessage?: string } | undefined;
  if (!receipt?.success || !receipt.contractAddress) throw new Error(`AssetRegistry deployment failed: ${receipt?.failureMessage ?? 'no receipt'}`);
  return receipt.contractAddress;
}

/**
 * The devnet's approved Noto baseline: the implementation the operator deployed as Noto's default, which T35 matches to
 * upstream source on every smoke run, and the keccak256 of its runtime bytecode.
 */
export async function approvedNotoBaseline() {
  const deployment = JSON.parse(kubectl('bi', 'get', 'smartcontractdeployment', 'noto', '-o', 'json')) as { status: { contractAddress: string } };
  const implementation = deployment.status.contractAddress.toLowerCase();
  return { implementation, codeHash: keccak256(await besu<string>('eth_getCode', [implementation, 'latest'])) };
}

/**
 * Deploys a LeaseGuard (spec §9.6) from BI's node, whose keeper is BI's lease Signing Identity, and returns its address. A
 * BI backend configured with it renews the lease; a fixture no backend serves passes `validForSeconds` to renew it once.
 */
/**
 * A lease for the whole run (24 h), for a test that is not about the startup barrier: the BI backend renews the lease only
 * after a clean, recent reconciliation run (spec §9.6), which a stack without Mock RTGS never has.
 */
export const leaseForTheRun = 24 * 3600;

export async function deployLeaseGuard(key: string, validForSeconds = 0): Promise<string> {
  const artifact = JSON.parse(readFileSync(new URL('../contracts/LeaseGuard.json', import.meta.url), 'utf8')) as { abi: Abi; bytecode: string };
  const paladin = paladinOf('bi');
  const keeper = 'bi.lease.keeper';
  const keeperAddress = await paladin.ptx.resolveVerifier(keeper, sdk.Algorithms.ECDSA_SECP256K1, sdk.Verifiers.ETH_ADDRESS);
  const send = async (suffix: string, tx: Record<string, unknown>) => {
    const id = await paladin.ptx.sendTransaction({ idempotencyKey: `${key}/${suffix}`, type: sdk.TransactionType.PUBLIC, abi: artifact.abi as never, from: keeper, ...tx } as never);
    const receipt = (await paladin.pollForReceipt(id, 120_000)) as { success: boolean; contractAddress?: string; failureMessage?: string } | undefined;
    if (!receipt?.success) throw new Error(`LeaseGuard ${suffix} failed: ${receipt?.failureMessage ?? 'no receipt'}`);
    return receipt;
  };
  const guard = (await send('deploy', { bytecode: artifact.bytecode, function: '', data: { keeper_: keeperAddress } })).contractAddress!;
  if (validForSeconds > 0) await send('renew', { function: 'renew', to: guard, data: { validFor: validForSeconds } });
  return guard;
}

/**
 * Stops an Organization's Paladin node: its StatefulSet to zero replicas (the operator keeps the replica count), until the
 * pod is gone. Besu, IPFS and the other nodes keep running. Devnet nodes are shared: run under the devnet flock and always
 * call `startNode` afterwards.
 */
export function stopNode(org: string) {
  kubectl(org, 'scale', 'statefulset', `paladin-${org}`, '--replicas=0');
  try {
    kubectl(org, 'wait', '--for=delete', 'pod', `paladin-${org}-0`, '--timeout=300s');
  } catch (err) {
    if (!String(err).includes('NotFound')) throw err;
  }
}

/** Starts a node `stopNode` stopped and waits until its RPC answers again. */
export async function startNode(org: string) {
  kubectl(org, 'scale', 'statefulset', `paladin-${org}`, '--replicas=1');
  kubectl(org, 'rollout', 'status', `statefulset/paladin-${org}`, '--timeout=600s');
  const deadline = Date.now() + 600_000;
  for (;;) {
    try {
      await paladinOf(org).transport.nodeName();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/**
 * Bank holdings as a Primary Award leaves them (spec §5.6): `bi.custodian`'s leg locked, prepared to the holder's Wallet,
 * delegated and spent on Besu. The custodian never sends with a plain transfer (`DfabiCoreHook.InventoryTransfer`). The
 * delegate here stands in for the Award's atom; returns once the hook's callback has settled the mirror, so the lease
 * barrier is open again.
 */
export async function distribute(bi: PaladinAdapter, key: string, series: { noto: string; hook: string; group: HookGroup }, holder: string, amount: string) {
  const delegate = 'bi.s3.award';
  const { lockId } = await bi.lockNoto(`${key}/lock`, series.noto, 'bi.custodian', amount);
  const leg = await bi.prepareUnlock(`${key}/prepare`, series.noto, 'bi.custodian', lockId, [{ to: await bi.resolveSigningIdentity(holder), amount }]);
  await bi.delegateLock(`${key}/delegate`, series.noto, 'bi.custodian', lockId, await bi.resolveSigningIdentity(delegate));
  await bi.spendLock(`${key}/spend`, delegate, series.noto, leg.spendCall);
  const deadline = Date.now() + 120_000;
  while (await bi.hookLock(series.group, series.hook, lockId)) {
    if (Date.now() > deadline) throw new Error(`${key}: the hook never settled the Award leg`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}
