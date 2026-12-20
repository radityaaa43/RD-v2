// What every S3 test (spec §11.2) needs from the local devnet: its nodes, raw Besu and kubectl access, the Paladin SDK, the
// S3 contract fixtures and a place for evidence. S3 tests may call the SDK and node RPC directly.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { AbiCoder, encodeBytes32String, id as keccakText, keccak256, ZeroHash } from 'ethers';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { dfabiSigningIdentities, rdSigningIdentities } from '../src/instances.ts';
import { hookModules, paymentData, rdKinds, type HookGroup, type HookMethod, type PaladinAdapter } from '../src/paladin.ts';
import { acceptanceData, rdDigests } from '../src/rd-terms.ts';
import { deployLedgerContracts } from './ledger-contracts.ts';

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
 * The devnet's approved Noto baseline: the implementation the operator deployed as Noto's default, which T35 matches to
 * upstream source on every smoke run, and the keccak256 of its runtime bytecode.
 */
export async function approvedNotoBaseline() {
  const deployment = JSON.parse(kubectl('bi', 'get', 'smartcontractdeployment', 'noto', '-o', 'json')) as { status: { contractAddress: string } };
  const implementation = deployment.status.contractAddress.toLowerCase();
  return { implementation, codeHash: keccak256(await besu<string>('eth_getCode', [implementation, 'latest'])) };
}

/**
 * A lease for the whole run (24 h), for a test that is not about the startup barrier: the BI backend renews the lease only
 * after a clean, recent reconciliation run (spec §9.6), which a stack without Mock RTGS never has.
 */
export const leaseForTheRun = 24 * 3600;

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

/** A set of public contracts for this test file, as a backend's configuration names them; see `leaseForTheRun`. */
export const deployContracts = (name: string, leaseSeconds = 0) => deployLedgerContracts(paladinOf('bi'), `${runId}/${name}`, leaseSeconds);
export type LedgerContracts = Awaited<ReturnType<typeof deployLedgerContracts>>;

/** An Asset Instance on the ledger: what BI's adapter needs to act on it. */
export interface LedgerInstance {
  instanceId: string;
  noto: string;
  hook: string;
  group: HookGroup;
}
/** The instance a BI backend deployed, from its API's answer. */
export const onLedger = (i: { instanceId: string; noto: string; hook: string; group: string; steps: { step: string; verification: Record<string, unknown> }[] }): LedgerInstance => ({
  instanceId: i.instanceId,
  noto: i.noto,
  hook: i.hook,
  group: { id: i.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId as string, address: i.group },
});

/** RD for a bank's eligible RD Settlement Wallet against a registered Conversion Reference, with no Mock RTGS behind it. */
export async function mintRd(bi: PaladinAdapter, key: string, rd: LedgerInstance, bank: string, amount: bigint) {
  const [reference, wallet] = [keccakText(key), `${bank}.rd.settlement@${bank}`];
  const { conversionRegistrar, minter } = rdSigningIdentities;
  const terms = [reference, rdKinds.ISSUANCE, await bi.resolveSigningIdentity(wallet), amount.toString(), keccakText(`${key}/rtgs`), ZeroHash];
  await bi.sendToHook(`${key}/register`, rd.group, rd.hook, conversionRegistrar, 'registerConversionReference', terms);
  await bi.mintNoto(`${key}/mint`, rd.noto, minter, wallet, amount.toString(), reference);
}

/** A view without arguments of a module the RD core hook holds, read on BI's node: its value as a string. */
export async function rdModuleView(groupId: string, hook: string, module: 'RdPolicy' | 'RdServicing', name: string) {
  const call = async (contract: string, to: string, method: string, input: unknown[]) => {
    const { abi } = JSON.parse(readFileSync(new URL(`../contracts/${contract}.json`, import.meta.url), 'utf8')) as { abi: Abi };
    const read = { domain: 'pente', group: groupId, from: 'rd-v2.query', to, function: fn(abi, method) as never, input } as never;
    return String(Object.values((await paladinOf('bi').pgroup.call(read)) as object)[0]);
  };
  return call(module, await call('RdCoreHook', hook, 'moduleOf', [encodeBytes32String(hookModules[module])]), name, []);
}

/** What `issue` has a bank pay for any Nominal: Rp100. */
export const AWARD_CASH = 1_000_000n;

/**
 * Units of a Series as a Primary Award issues them (spec §5.6, ADR-0026), the only way there is: an Award two keys agreed on,
 * its mint-lock, the bank's RD lock that names it, and both in one atom. The bank's two Wallets are eligible and its RD
 * Settlement Wallet holds AWARD_CASH. Returns once both hooks have applied the atom, so the lease barrier is open again.
 */
export async function issue(nodes: Record<string, PaladinAdapter>, key: string, contracts: LedgerContracts, rd: LedgerInstance, series: LedgerInstance, bank: string, nominal: bigint) {
  const [bi, buyer] = [nodes.bi!, nodes[bank]!];
  const { minter, policyAdmin, approver, deployment } = dfabiSigningIdentities;
  const [awardId, trancheReference, salt, record] = ['award', 'tranche', 'salt', 'record'].map((part) => keccakText(`${key}/${part}`)) as [string, string, string, string];
  const now = Number((await besu<{ timestamp: string }>('eth_getBlockByNumber', ['latest', false])).timestamp);
  const [holding, settlement] = [`${bank}.dfabi.holding@${bank}`, `${bank}.rd.settlement@${bank}`];
  const terms = {
    trancheReference,
    winner: await bi.resolveSigningIdentity(holding),
    payer: await bi.resolveSigningIdentity(settlement),
    nominal: nominal.toString(),
    cash: AWARD_CASH.toString(),
    salt,
    deadline: now + 3600,
  };
  const toHook = (step: string, from: string, method: HookMethod, args: unknown[]) => bi.sendToHook(`${key}/${step}`, series.group, series.hook, from, method, args);
  await toHook('tranche', policyAdmin, 'approveTranche', [trancheReference, nominal.toString(), record]);
  await toHook('propose', policyAdmin, 'proposeAward', [awardId, terms, record]);
  const termsHash = keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'address', 'address', 'uint256', 'uint256', 'bytes32', 'uint64'], Object.values(terms)));
  await toHook('approve', approver, 'approveAward', [awardId, termsHash, record]);

  const units = await bi.createMintLock(`${key}/units`, series.noto, minter, [{ to: holding, amount: terms.nominal }], awardId);
  const pays = paymentData({ first: rdKinds.AWARD_PAYMENT, seriesNoto: series.noto, reference: awardId, salt });
  const cash = await buyer.createTransferLock(`${key}/cash`, rd.noto, `${bank}.rd.settlement`, [{ to: 'bi.rd.treasury@bi', amount: terms.cash }], pays);
  const settlementOf = { kind: 'PRIMARY' as const, seriesInstance: series.instanceId, rdInstance: rd.instanceId, deadline: terms.deadline, tradeCommitment: keccakText(`${key}/commitment`) };
  // A per-atom identity of its own: the factory refuses one it has seen.
  const executor = `${deployment}.${keccakText(key).slice(2, 18)}`;
  const parties = [await bi.resolveSigningIdentity(executor)];
  const { atom } = await bi.createAtom(`${key}/atom`, contracts.atomFactoryAddress, executor, settlementOf, [units, cash], parties, parties);
  // The bank first: the Series' hook hands BI's lock only to an atom that already holds the payment.
  await buyer.delegateLock(`${key}/cash/delegate`, rd.noto, `${bank}.rd.settlement`, cash.lockId, atom);
  await bi.delegateLock(`${key}/units/delegate`, series.noto, minter, units.lockId, atom);
  await bi.executeAtom(`${key}/execute`, atom, executor);
  const deadline = Date.now() + 120_000;
  while ((await bi.hookLock(series.group, series.hook, units.lockId)) || (await bi.hookLock(rd.group, rd.hook, cash.lockId))) {
    if (Date.now() > deadline) throw new Error(`${key}: the hooks never applied the Award's atom`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The `data` of Bank BRI's RD lock for a DvP: the payee's acceptance, signed on its own node as its backend signs it (ADR-0025). */
export async function acceptedBy(payee: PaladinAdapter, rdNoto: string, amount: string, seconds = 3600) {
  const terms = {
    payer: await payee.resolveSigningIdentity('bri.rd.settlement@bri'),
    payee: await payee.resolveSigningIdentity('mandiri.rd.settlement'),
    amount,
    deadline: Math.floor(Date.now() / 1000) + seconds,
    nonce: `0x${randomBytes(32).toString('hex')}`,
  };
  const digest = rdDigests(rdNoto, 1337).acceptance(terms);
  return { terms, digest, data: acceptanceData(terms.deadline, terms.nonce, await payee.signDigest('mandiri.rd.settlement', digest)) };
}
