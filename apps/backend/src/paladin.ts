// The Paladin adapter (spec §3.3, ADR-0015): the only code that imports the Paladin SDK. It speaks to this Organization's own
// node and answers in domain terms, so SDK shapes never leave this file. Tests use test/scripted-paladin.ts in its place.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { Algorithms, notoConstructorABI, TransactionType, Verifiers } from '@lfdecentralizedtrust/paladin-sdk';
import type { ITransactionInput } from '@lfdecentralizedtrust/paladin-sdk';
import { AbiCoder, dataSlice, id as eventTopic, type JsonFragment } from 'ethers';

// The SDK is CommonJS exporting its client as `exports.default`. Node and Vitest disagree on what a default import of it
// gives; require gives the same everywhere.
const { default: PaladinClient } = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;

export type NodeHealth = { ok: true; node: string; blockHeight: number } | { ok: false; problem: string };

/** A confirmed, successful ledger transaction. Every write below takes a key: the same key never submits twice. */
export interface LedgerReceipt {
  transactionId: string;
  transactionHash: string;
  blockNumber: number;
  /** The contract the transaction deployed, if it deployed one. */
  contractAddress?: string;
}

/** A BI-only Pente group: its Paladin id and its address on Besu, which is the on-chain notary authority. */
export interface HookGroup {
  id: string;
  address: string;
}

/** The RD core hook's constructor (#76): Signing Identity names, resolved by the node, plus the registry binding. */
export interface CoreHookArguments {
  deployer: string;
  notary: string;
  minter: string;
  conversionRegistrar: string;
  policyAdmin: string;
  registry: string;
  instanceId: string;
}

/**
 * The DFABI core hook's configuration (#90): Signing Identity names, resolved by the node, the public contracts it is
 * bound to, its Contract Module and the Series Denomination in raw ledger units.
 */
export interface DfabiHookArguments {
  deployer: string;
  notary: string;
  minter: string;
  custodian: string;
  policyAdmin: string;
  registry: string;
  guard: string;
  instanceId: string;
  module: string;
  denomination: string;
}

/** The two core hooks: RD's tracks activation in `active`, the DFABI hook in its lifecycle `status`. */
export type HookKind = 'rd' | 'dfabi';

export interface NotoArguments {
  deployer: string;
  notary: string;
  name: string;
  symbol: string;
  group: HookGroup;
  hook: string;
}

/** What the ledger says about a deployed Noto: its configuration and the implementation behind its proxy. */
export interface NotoInspection {
  name: string;
  symbol: string;
  /** The notary on Besu: in hooks mode, the hook group's address. */
  notary: string;
  implementation: string;
  /** The Noto factory's default implementation, the deployment baseline. */
  baselineImplementation: string;
}

/**
 * Deployment-time and policy methods of the contracts in a hook group: `bindHook` is the Contract Module's, `setPaused` the
 * hook pause (the DFABI core hook has it, the RD core hook gains it with #83 and refuses it until then).
 */
export type HookMethod = 'bindNoto' | 'initializePolicy' | 'activate' | 'bindHook' | 'approveTranche' | 'registerConversionReference' | 'setPaused' | 'setConversionPaused';

/** Raw-unit amounts as decimal strings; owners are ledger addresses, lowercase. */
export interface Supply {
  total: string;
  balances: Record<string, string>;
}

/** A Noto `Transfer` event (mint, transfer or burn) in a confirmed block this node indexed: canonical ledger state, not a receipt. */
export interface NotoTransfer {
  noto: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  /** Spent state ids: none for a mint. */
  inputs: string[];
  outputs: string[];
}

export const registryStatuses = ['NONE', 'DEPLOYED', 'ACTIVE', 'TRADING_CLOSED', 'MATURED', 'RETIRED', 'COMPROMISED'] as const;
export type RegistryStatus = (typeof registryStatuses)[number];

/** An `AssetRegistry` registration (spec §2.6), immutable once registered. */
export interface Registration {
  seriesCode: string;
  termsVersion: string;
  termsManifestCid: string;
  moduleVersion: string;
  noto: string;
  group: string;
  hook: string;
}

/** What `bi.asset.registrar` may change after registration (spec §2.6): Besu seconds, zero when not set. */
export interface RegistryMetadata {
  tradingCutoff: number;
  maturityDate: number;
  freezeWindowStart: number;
  freezeWindowEnd: number;
  paused: boolean;
}

export interface RegistryEntry {
  status: RegistryStatus;
  registration: Registration;
  metadata: RegistryMetadata;
}

export interface PaladinAdapter {
  /** Whether the node answers, its transport name and the last base-ledger block it has confirmed. */
  health(): Promise<NodeHealth>;
  /** The ledger (Ethereum) address of a Signing Identity held in the node's key manager; the key never leaves the node. */
  resolveSigningIdentity(signingIdentity: string): Promise<string>;
  /** Creates a Pente group whose only member is the notary, with external calls enabled. */
  createHookGroup(key: string, notary: string): Promise<HookGroup & { receipt: LedgerReceipt }>;
  /** Deploys the RD core hook into a group, inactive. */
  deployCoreHook(key: string, group: HookGroup, args: CoreHookArguments): Promise<LedgerReceipt>;
  /** Deploys a Contract Module (by its exported artifact name) into a group; it serves no hook until bound. */
  deployModule(key: string, group: HookGroup, deployer: string, artifact: string): Promise<LedgerReceipt>;
  /** Deploys the DFABI core hook into a group, inactive. */
  deployDfabiHook(key: string, group: HookGroup, args: DfabiHookArguments): Promise<LedgerReceipt>;
  /** The Contract Module a DFABI hook is bound to: its `VERSION` and its runtime code hash, read in the group. */
  hookModule(group: HookGroup, hook: string): Promise<{ version: string; codehash: string }>;
  /** Deploys a Noto in hooks mode whose notary authority on Besu is the group. */
  deployNoto(key: string, args: NotoArguments): Promise<LedgerReceipt>;
  inspectNoto(noto: string, deployTransactionHash: string): Promise<NotoInspection>;
  /** One method of a contract in the group (a hook, or a Contract Module for `bindHook`), from a BI Signing Identity. */
  sendToHook(key: string, group: HookGroup, hook: string, from: string, method: HookMethod, args: unknown[]): Promise<LedgerReceipt>;
  hookActive(group: HookGroup, hook: string, kind?: HookKind): Promise<boolean>;
  deployAssetRegistry(key: string, registrar: string): Promise<LedgerReceipt>;
  registerInstance(key: string, registry: string, registrar: string, instanceId: string, registration: Registration): Promise<LedgerReceipt>;
  updateRegistryMetadata(key: string, registry: string, registrar: string, instanceId: string, metadata: RegistryMetadata): Promise<LedgerReceipt>;
  /** One of the registrar's authorized status changes (`TRADING_CLOSED`, `MATURED`, `RETIRED`, `COMPROMISED`). */
  setRegistryStatus(key: string, registry: string, registrar: string, instanceId: string, to: RegistryStatus): Promise<LedgerReceipt>;
  registryEntry(registry: string, instanceId: string): Promise<RegistryEntry>;
  /** Instance ids from the registry's `InstanceRegistered` events in blocks from `fromBlock` on, oldest first. */
  registeredInstances(registry: string, fromBlock: number): Promise<{ instanceId: string; blockNumber: number }[]>;
  /** A Noto mint from a Signing Identity to an owner (`name@node`), with 32 bytes of `data` for the hook. The receipt is progress only. */
  mintNoto(key: string, noto: string, from: string, to: string, amount: string, data: string): Promise<LedgerReceipt>;
  /** The owner's Noto balance in raw units, from the states this node holds. */
  notoBalance(noto: string, owner: string): Promise<string>;
  /** The Noto's `Transfer` events in confirmed blocks from `fromBlock` on, oldest first. */
  notoTransfers(noto: string, fromBlock: number): Promise<NotoTransfer[]>;
  /**
   * Canonical Noto supply, including locked, from the confirmed unspent states this node holds (status `confirmed` excludes spent ones). On BI's node, which holds
   * the notary, that is every state of the token.
   */
  notoSupply(noto: string): Promise<Supply>;
  /** The RD core hook's mirror (#76): its `totalSupply` and the `balanceOf` of each owner given. Derived, never canonical. */
  hookMirror(group: HookGroup, hook: string, owners: string[]): Promise<{ totalSupply: string; balances: Record<string, string> }>;
}

/** ABI and creation bytecode exported from contracts/ (contracts/export-artifacts.sh). */
const artifact = (name: string) =>
  JSON.parse(readFileSync(new URL(`../contracts/${name}.json`, import.meta.url), 'utf8')) as { abi: JsonFragment[]; bytecode: string };
const coreHook = artifact('RdCoreHook');
const dfabiHook = artifact('DfabiCoreHook');
const assetRegistry = artifact('AssetRegistry');
/** Every contract a hook group holds; a method name shared by several has the same signature in each. */
const groupAbi = [...coreHook.abi, ...dfabiHook.abi, ...artifact('DiscountModule').abi];
const fragment = (abi: JsonFragment[], name: string) => {
  const found = abi.find((e) => e.name === name || (name === 'constructor' && e.type === 'constructor'));
  if (!found) throw new Error(`no ${name} in ABI`);
  return found;
};

// Upstream v1.0.0 public ABIs the adapter reads: Noto's configuration, the ERC-1967 upgrade event, the Noto factory.
const notoBuildConfig = { type: 'function', name: 'buildConfig', stateMutability: 'view', inputs: [{ name: 'data', type: 'bytes' }], outputs: [{ name: '', type: 'bytes' }] };
const upgradedEvent = { type: 'event', name: 'Upgraded', anonymous: false, inputs: [{ name: 'implementation', type: 'address', indexed: true }] };
const factoryGetImplementation = { type: 'function', name: 'getImplementation', stateMutability: 'view', inputs: [{ name: 'name', type: 'string' }], outputs: [{ name: 'implementation', type: 'address' }] };
const instanceRegisteredTopic = eventTopic('InstanceRegistered(bytes32,string,address,address,address)');
const notoPrivateAbi = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk/build/domains/abis/INotoPrivate.json').abi as JsonFragment[];
// IConfidentialToken's Transfer, which Noto emits for every mint, transfer and burn.
const notoTransferEvent = {
  type: 'event',
  name: 'Transfer',
  anonymous: false,
  inputs: [
    { name: 'txId', type: 'bytes32', indexed: false },
    { name: 'operator', type: 'address', indexed: true },
    { name: 'inputs', type: 'bytes32[]', indexed: false },
    { name: 'outputs', type: 'bytes32[]', indexed: false },
    { name: 'proof', type: 'bytes', indexed: false },
    { name: 'data', type: 'bytes', indexed: false },
  ],
};
const notoTransferTopic = eventTopic('Transfer(bytes32,address,bytes32[],bytes32[],bytes,bytes)');

/** The SDK's ABI type, from its CommonJS copy of ethers. */
type SdkAbi = NonNullable<ITransactionInput['abi']>;

/** Calls never sign; they still name a sender, which the node resolves like any other. */
const caller = 'rd-v2.query';
const receiptWaitMs = 120_000;
/** Noto coin and locked coin schemas: their states hold an owner and an amount. */
const coinSchema = /^type=Noto(Locked)?Coin\(/;
// ponytail: one query per schema; a token with more unspent states than this fails the read rather than undercount.
const stateLimit = 10_000;

type Receipt = { success: boolean; transactionHash: string; blockNumber: number | string; contractAddress?: string; failureMessage?: string; domainReceipt?: { receipt?: { contractAddress?: string } } };

/** Call outputs carry bytes and addresses as hex without the 0x prefix. */
const hex = (value: unknown) => {
  const text = String(value);
  return text.startsWith('0x') ? text : `0x${text}`;
};

/** The first output of a call: the node keys unnamed outputs "0". */
const firstOutput = (result: unknown) => (result && typeof result === 'object' ? ((result as Record<string, unknown>)['0'] ?? Object.values(result)[0]) : result);

export function paladinAdapter(url: string): PaladinAdapter {
  // Errors are handled here; the SDK's own handler would log every failed call a second time.
  const client = new PaladinClient({ url, onError: () => {} });

  let nodeName: Promise<string> | undefined;
  /** Identities other nodes must reach (the notary, group members) are named with this node: `rd.notary@bi`. */
  const qualified = async (name: string) => `${name}@${await (nodeName ??= client.transport.nodeName())}`;
  const resolve = (name: string) => client.ptx.resolveVerifier(name, Algorithms.ECDSA_SECP256K1, Verifiers.ETH_ADDRESS);

  /**
   * Submits once per idempotency key: a key Paladin already holds is the same transaction, so a resumed saga finds the
   * write whose reply it lost. Waits for the receipt and fails on a reverted one.
   */
  async function submit(key: string, send: () => Promise<string>): Promise<{ id: string; receipt: Receipt }> {
    try {
      const existing = (await client.ptx.getTransactionByIdempotencyKey(key)) as { id: string } | null;
      const id = existing?.id ?? (await send());
      const receipt = (await client.pollForReceipt(id, receiptWaitMs, true)) as Receipt | undefined;
      if (!receipt) throw new Error(`no receipt within ${receiptWaitMs / 1000}s`);
      if (!receipt.success) throw new Error(`reverted: ${receipt.failureMessage}`);
      return { id, receipt };
    } catch (err) {
      // eslint-disable-next-line preserve-caught-error -- the cause is an SDK error, a shape that stays inside the adapter
      throw new Error(`${key}: ${problemOf(err)}`);
    }
  }
  const ledgerReceipt = (id: string, receipt: Receipt, contractAddress?: string): LedgerReceipt => ({
    transactionId: id,
    transactionHash: receipt.transactionHash,
    blockNumber: Number(receipt.blockNumber),
    contractAddress,
  });
  const callPublic = async (to: string, abi: JsonFragment, data: Record<string, unknown>) =>
    firstOutput(await client.ptx.call({ type: TransactionType.PUBLIC, abi: [abi] as SdkAbi, function: abi.name, from: caller, to, data }));

  return {
    async health() {
      try {
        const [node, blockHeight] = await Promise.all([client.transport.nodeName(), client.bidx.getConfirmedBlockHeight()]);
        // The node sends the height as a JSON string, although the SDK types it as a number.
        return { ok: true, node, blockHeight: Number(blockHeight) };
      } catch (err) {
        return { ok: false, problem: problemOf(err) };
      }
    },

    async resolveSigningIdentity(signingIdentity) {
      try {
        return await client.ptx.resolveVerifier(signingIdentity, Algorithms.ECDSA_SECP256K1, Verifiers.ETH_ADDRESS);
      } catch (err) {
        // eslint-disable-next-line preserve-caught-error -- the cause is an SDK error, a shape that stays inside the adapter
        throw new Error(`Paladin could not resolve Signing Identity ${signingIdentity}: ${problemOf(err)}`);
      }
    },

    async createHookGroup(key, notary) {
      // The group's name is the key (in the characters a name allows): a group created before a lost reply is found by
      // it, never created twice.
      const name = key.replace(/[^a-zA-Z0-9._-]/g, '.');
      const [existing] = (await client.pgroup.queryGroups({ eq: [{ field: 'name', value: name }], limit: 1 })) as { id: string; genesisTransaction: string }[];
      const group =
        existing ??
        ((await client.pgroup.createGroup({
          domain: 'pente',
          name,
          members: [await qualified(notary)],
          configuration: { evmVersion: 'shanghai', externalCallsEnabled: 'true' },
          transactionOptions: { idempotencyKey: key },
        })) as { id: string; genesisTransaction: string });
      const { receipt } = await submit(`${key}/genesis`, async () => group.genesisTransaction);
      return { id: group.id, address: receipt.contractAddress!, receipt: ledgerReceipt(group.genesisTransaction, receipt, receipt.contractAddress) };
    },

    async deployCoreHook(key, group, args) {
      const [notary, minter, conversionRegistrar, policyAdmin] = await Promise.all(
        [args.notary, args.minter, args.conversionRegistrar, args.policyAdmin].map(resolve),
      );
      const { id, receipt } = await submit(key, () =>
        client.pgroup.sendTransaction({
          idempotencyKey: key,
          domain: 'pente',
          group: group.id,
          from: args.deployer,
          bytecode: coreHook.bytecode,
          function: fragment(coreHook.abi, 'constructor'),
          input: { notary_: notary, minter_: minter, conversionRegistrar_: conversionRegistrar, policyAdmin_: policyAdmin, registry_: args.registry, instanceId_: args.instanceId },
        }),
      );
      return ledgerReceipt(id, receipt, receipt.domainReceipt?.receipt?.contractAddress);
    },

    async deployModule(key, group, deployer, name) {
      const module = artifact(name);
      const { id, receipt } = await submit(key, () =>
        client.pgroup.sendTransaction({
          idempotencyKey: key,
          domain: 'pente',
          group: group.id,
          from: deployer,
          bytecode: module.bytecode,
          function: fragment(module.abi, 'constructor'),
          input: {},
        }),
      );
      return ledgerReceipt(id, receipt, receipt.domainReceipt?.receipt?.contractAddress);
    },

    async deployDfabiHook(key, group, args) {
      const [notary, minter, custodian, policyAdmin] = await Promise.all([args.notary, args.minter, args.custodian, args.policyAdmin].map(resolve));
      const { registry, guard, instanceId, module, denomination } = args;
      const { id, receipt } = await submit(key, () =>
        client.pgroup.sendTransaction({
          idempotencyKey: key,
          domain: 'pente',
          group: group.id,
          from: args.deployer,
          bytecode: dfabiHook.bytecode,
          function: fragment(dfabiHook.abi, 'constructor'),
          input: { c: { notary, minter, custodian, policyAdmin, registry, guard, instanceId, module, denomination } },
        }),
      );
      return ledgerReceipt(id, receipt, receipt.domainReceipt?.receipt?.contractAddress);
    },

    async hookModule(group, hook) {
      const read = async (name: string) =>
        firstOutput(await client.pgroup.call({ domain: 'pente', group: group.id, from: caller, to: hook, function: fragment(dfabiHook.abi, name), input: [] }));
      const [version, codehash] = await Promise.all([read('moduleVersion'), read('moduleCodehash')]);
      return { version: String(version), codehash: hex(codehash) };
    },

    async deployNoto(key, args) {
      const { members } = (await client.pgroup.getGroupById('pente', args.group.id)) as { members: string[] };
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PRIVATE,
          domain: 'noto',
          abi: [notoConstructorABI(true)],
          function: '',
          from: args.deployer,
          data: {
            name: args.name,
            symbol: args.symbol,
            notary: members[0],
            notaryMode: 'hooks',
            options: { hooks: { privateGroup: { salt: args.group.id, members }, publicAddress: args.group.address, privateAddress: args.hook } },
          },
        }),
      );
      return ledgerReceipt(id, receipt, receipt.contractAddress);
    },

    async inspectNoto(noto, deployTransactionHash) {
      const config = hex(await callPublic(noto, notoBuildConfig, { data: '0x' }));
      // NotoConfig_V1 behind its 4-byte config id: name, symbol, decimals, notary, variant, data.
      const [name, symbol, , notary] = AbiCoder.defaultAbiCoder().decode(['string', 'string', 'uint8', 'address', 'uint64', 'bytes'], dataSlice(config, 4));
      const events = (await client.bidx.decodeTransactionEvents(deployTransactionHash, [upgradedEvent] as SdkAbi, '')) as { address: string; soliditySignature?: string; data?: { implementation?: string } }[];
      const upgraded = events.find((e) => e.address.toLowerCase() === noto.toLowerCase() && e.data?.implementation);
      if (!upgraded) throw new Error(`no ERC-1967 Upgraded event for ${noto}`);
      const [deployTx] = (await client.bidx.queryIndexedTransactions({ eq: [{ field: 'hash', value: deployTransactionHash }], limit: 1 })) as { to: string }[];
      const baselineImplementation = hex(await callPublic(deployTx!.to, factoryGetImplementation, { name: 'default' }));
      return { name, symbol, notary, implementation: hex(upgraded.data!.implementation), baselineImplementation };
    },

    async sendToHook(key, group, hook, from, method, args) {
      const { id, receipt } = await submit(key, () =>
        client.pgroup.sendTransaction({ idempotencyKey: key, domain: 'pente', group: group.id, from, to: hook, function: fragment(groupAbi, method), input: args }),
      );
      return ledgerReceipt(id, receipt);
    },

    async hookMirror(group, hook, owners) {
      const read = async (name: string, input: unknown[]) =>
        BigInt(String(firstOutput(await client.pgroup.call({ domain: 'pente', group: group.id, from: caller, to: hook, function: fragment(coreHook.abi, name), input })))).toString();
      const balances: Record<string, string> = {};
      for (const owner of owners) balances[owner] = await read('balanceOf', [owner]);
      return { totalSupply: await read('totalSupply', []), balances };
    },

    async hookActive(group, hook, kind = 'rd') {
      const abi = kind === 'rd' ? coreHook.abi : dfabiHook.abi;
      const result = firstOutput(
        await client.pgroup.call({ domain: 'pente', group: group.id, from: caller, to: hook, function: fragment(abi, kind === 'rd' ? 'active' : 'status'), input: [] }),
      );
      // A DFABI hook leaves DEPLOYED only by its activation.
      return kind === 'rd' ? String(result) === 'true' : registryStatuses[Number(result)] !== 'DEPLOYED';
    },

    async deployAssetRegistry(key, registrar) {
      const registrarAddress = await resolve(registrar);
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PUBLIC,
          abi: assetRegistry.abi as SdkAbi,
          bytecode: assetRegistry.bytecode,
          function: '',
          from: registrar,
          data: { registrar_: registrarAddress },
        }),
      );
      return ledgerReceipt(id, receipt, receipt.contractAddress);
    },

    async registerInstance(key, registry, registrar, instanceId, registration) {
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PUBLIC,
          abi: [fragment(assetRegistry.abi, 'register')] as SdkAbi,
          function: 'register',
          from: registrar,
          to: registry,
          data: { instanceId, registration },
        }),
      );
      return ledgerReceipt(id, receipt);
    },

    async updateRegistryMetadata(key, registry, registrar, instanceId, metadata) {
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PUBLIC,
          abi: [fragment(assetRegistry.abi, 'updateMetadata')] as SdkAbi,
          function: 'updateMetadata',
          from: registrar,
          to: registry,
          data: { instanceId, metadata },
        }),
      );
      return ledgerReceipt(id, receipt);
    },

    async setRegistryStatus(key, registry, registrar, instanceId, to) {
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PUBLIC,
          abi: [fragment(assetRegistry.abi, 'setStatus')] as SdkAbi,
          function: 'setStatus',
          from: registrar,
          to: registry,
          data: { instanceId, to: registryStatuses.indexOf(to) },
        }),
      );
      return ledgerReceipt(id, receipt);
    },

    async registryEntry(registry, instanceId) {
      const entry = (await callPublic(registry, fragment(assetRegistry.abi, 'instance'), { instanceId })) as {
        registration: Registration;
        metadata: Record<keyof RegistryMetadata, string | number | boolean>;
        status: string | number;
      };
      const r = entry.registration;
      const m = entry.metadata;
      return {
        status: registryStatuses[Number(entry.status)]!,
        registration: { ...r, noto: hex(r.noto), group: hex(r.group), hook: hex(r.hook) },
        metadata: {
          tradingCutoff: Number(m.tradingCutoff),
          maturityDate: Number(m.maturityDate),
          freezeWindowStart: Number(m.freezeWindowStart),
          freezeWindowEnd: Number(m.freezeWindowEnd),
          paused: String(m.paused) === 'true',
        },
      };
    },

    async registeredInstances(registry, fromBlock) {
      // ponytail: up to 1000 events per poll; the checkpoint moves past them and the next poll takes the rest.
      const events = (await client.bidx.queryIndexedEvents({
        eq: [{ field: 'signature', value: instanceRegisteredTopic }],
        gte: [{ field: 'blockNumber', value: fromBlock }],
        sort: ['blockNumber', 'logIndex'],
        limit: 1000,
      })) as { transactionHash: string }[];
      const found: { instanceId: string; blockNumber: number }[] = [];
      for (const hash of new Set(events.map((e) => e.transactionHash))) {
        const decoded = (await client.bidx.decodeTransactionEvents(hash, assetRegistry.abi as SdkAbi, '')) as {
          address: string;
          blockNumber: number;
          soliditySignature?: string;
          data?: { instanceId?: string };
        }[];
        for (const e of decoded) {
          if (e.address.toLowerCase() === registry.toLowerCase() && e.soliditySignature?.startsWith('event InstanceRegistered') && e.data?.instanceId) {
            found.push({ instanceId: hex(e.data.instanceId), blockNumber: Number(e.blockNumber) });
          }
        }
      }
      return found;
    },

    async mintNoto(key, noto, from, to, amount, data) {
      const { id, receipt } = await submit(key, () =>
        client.ptx.sendTransaction({
          idempotencyKey: key,
          type: TransactionType.PRIVATE,
          abi: notoPrivateAbi as SdkAbi,
          function: 'mint',
          to: noto,
          from,
          data: { to, amount, data },
        }),
      );
      return ledgerReceipt(id, receipt);
    },

    async notoBalance(noto, owner) {
      const result = (await client.ptx.call({
        type: TransactionType.PRIVATE,
        domain: 'noto',
        abi: notoPrivateAbi as SdkAbi,
        function: 'balanceOf',
        to: noto,
        from: owner,
        data: { account: owner },
      })) as { totalBalance: string | number };
      return BigInt(result.totalBalance).toString();
    },

    async notoSupply(noto) {
      const schemas = (await client.pstate.listSchemas('noto')) as { id: string; signature: string }[];
      const balances = new Map<string, bigint>();
      for (const schema of schemas.filter((s) => coinSchema.test(s.signature))) {
        const states = (await client.pstate.queryContractStates('noto', noto, schema.id, { limit: stateLimit }, 'confirmed')) as {
          data: { owner: string; amount: string };
        }[];
        if (states.length >= stateLimit) throw new Error(`more than ${stateLimit} unspent Noto states: supply not read`);
        for (const { data } of states) {
          const owner = data.owner.toLowerCase();
          balances.set(owner, (balances.get(owner) ?? 0n) + BigInt(data.amount));
        }
      }
      const total = [...balances.values()].reduce((sum, b) => sum + b, 0n);
      return { total: total.toString(), balances: Object.fromEntries([...balances].map(([o, b]) => [o, b.toString()])) };
    },

    async notoTransfers(noto, fromBlock) {
      // ponytail: up to 1000 Transfer events of every Noto per poll; the caller's checkpoint re-reads from the last block.
      const events = (await client.bidx.queryIndexedEvents({
        eq: [{ field: 'signature', value: notoTransferTopic }],
        gte: [{ field: 'blockNumber', value: fromBlock }],
        sort: ['blockNumber', 'logIndex'],
        limit: 1000,
      })) as { transactionHash: string }[];
      const found: NotoTransfer[] = [];
      for (const hash of new Set(events.map((e) => e.transactionHash))) {
        const decoded = (await client.bidx.decodeTransactionEvents(hash, [notoTransferEvent] as SdkAbi, '')) as {
          address: string;
          blockNumber: number;
          logIndex: number;
          transactionHash: string;
          data?: { inputs?: string[]; outputs?: string[] };
        }[];
        for (const e of decoded) {
          if (e.address.toLowerCase() !== noto.toLowerCase() || !e.data) continue;
          found.push({
            noto,
            transactionHash: hex(e.transactionHash ?? hash),
            blockNumber: Number(e.blockNumber),
            logIndex: Number(e.logIndex),
            inputs: (e.data.inputs ?? []).map(hex),
            outputs: (e.data.outputs ?? []).map(hex),
          });
        }
      }
      return found;
    },
  };
}

/** The node's JSON-RPC error message, or the transport failure; never the SDK's error object, which carries request details. */
function problemOf(err: unknown): string {
  const rpc = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message;
  return rpc ?? (err instanceof Error ? err.message : String(err));
}
