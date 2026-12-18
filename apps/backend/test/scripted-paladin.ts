import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { keccak256 } from 'ethers';
import type {
  HookGroup,
  LedgerReceipt,
  NodeHealth,
  PaladinAdapter,
  Registration,
  RegistryEntry,
  RegistryMetadata,
  RegistryStatus,
} from '../src/paladin.ts';

/** What a scripted node answers. Tests change it between calls: set `down` to take the node away. */
export interface PaladinScript {
  node: string;
  blockHeight: number;
  down?: boolean;
  /** The next call to this adapter method fails once: before it reaches the ledger, or after (the reply is lost). */
  interrupt?: { method: keyof PaladinAdapter; after?: boolean; skip?: number };
  /** Every adapter write that reached the ledger, in order; a repeated key does not reach it again. */
  submitted?: string[];
}

interface Hook {
  kind: 'rd' | 'dfabi';
  group: HookGroup;
  deployer: string;
  notary: string;
  policyAdmin: string;
  registry: string;
  instanceId: string;
  noto?: string;
  policyVersion?: number;
  active: boolean;
  /** DFABI only: the configuration fixed at deployment, the raw Denomination as a decimal string. */
  minter?: string;
  custodian?: string;
  guard?: string;
  module?: string;
  denomination?: string;
}

/** A Contract Module in a group, with the Discount Module's Tranche rules (#90). */
interface Module {
  group: HookGroup;
  deployer: string;
  version: string;
  codehash: string;
  hook?: string;
  cumulativeCap: bigint;
  tranches: Map<string, bigint>;
}

/** The `VERSION` of each exported module artifact the double can deploy. */
const moduleVersions: Record<string, string> = { DiscountModule: 'discount-module/1.0.0' };

interface Registry {
  registrar: string;
  entries: Map<string, RegistryEntry>;
  latest: Map<string, string>;
  registered: { instanceId: string; blockNumber: number }[];
}

/**
 * The base ledger and private groups that scripted nodes share, with the rules of the RD core hook (#76) and
 * `AssetRegistry` that the deployment saga depends on. A refused call throws and changes nothing, like a revert.
 */
export class ScriptedLedger {
  block = 1;
  readonly groups = new Map<string, HookGroup>();
  readonly hooks = new Map<string, Hook>();
  readonly modules = new Map<string, Module>();
  readonly notos = new Map<string, { name: string; symbol: string; notary: string; hook: string }>();
  readonly registries = new Map<string, Registry>();
  readonly receipts = new Map<string, unknown>();
  readonly implementation = address('noto-implementation');
}

const address = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;
const noMetadata: RegistryMetadata = { tradingCutoff: 0, maturityDate: 0, freezeWindowStart: 0, freezeWindowEnd: 0, paused: false };
const hash = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex')}`;

/**
 * Stands in for the Paladin adapter in S1 tests (spec §11.2): same interface, answers read from the script on every call.
 * Like a node whose key manager derives keys on demand, it resolves any Signing Identity to a stable address of its own.
 */
export function scriptedPaladin(script: PaladinScript, ledger = new ScriptedLedger()): PaladinAdapter {
  const resolve = (name: string) => address(`${script.node}/${name}`);
  const up = () => {
    if (script.down) throw new Error('node down (scripted)');
  };

  /** Runs a ledger write once per key; the interrupt fires before or after it reaches the ledger. */
  async function write<T>(method: keyof PaladinAdapter, key: string, apply: (receipt: LedgerReceipt) => T): Promise<T> {
    up();
    let interrupt = script.interrupt?.method === method ? script.interrupt : undefined;
    if (interrupt?.skip) {
      interrupt.skip--;
      interrupt = undefined;
    }
    if (interrupt) script.interrupt = undefined;
    if (interrupt && !interrupt.after) throw new Error(`${method} interrupted (scripted)`);
    if (!ledger.receipts.has(key)) {
      const receipt: LedgerReceipt = { transactionId: hash(`tx/${key}`).slice(0, 34), transactionHash: hash(key), blockNumber: ++ledger.block };
      ledger.receipts.set(key, apply(receipt));
      script.submitted?.push(method);
    }
    if (interrupt) throw new Error(`${method} reply lost (scripted)`);
    return ledger.receipts.get(key) as T;
  }

  const hookAt = (hook: string) => {
    const found = ledger.hooks.get(hook);
    if (!found) throw new Error(`no hook at ${hook}`);
    return found;
  };
  const refuse = (error: string): never => {
    throw new Error(`reverted: ${error}`);
  };

  return {
    async health(): Promise<NodeHealth> {
      return script.down ? { ok: false, problem: 'node down (scripted)' } : { ok: true, node: script.node, blockHeight: script.blockHeight };
    },
    async resolveSigningIdentity(signingIdentity) {
      if (script.down) throw new Error(`Paladin could not resolve Signing Identity ${signingIdentity}: node down (scripted)`);
      return resolve(signingIdentity);
    },

    createHookGroup: (key, notary) =>
      write('createHookGroup', key, (receipt) => {
        const group = { id: hash(`group/${key}/${notary}`), address: address(`group/${key}`) };
        ledger.groups.set(group.id, group);
        return { ...group, receipt: { ...receipt, contractAddress: group.address } };
      }),

    deployCoreHook: (key, group, args) =>
      write('deployCoreHook', key, (receipt) => {
        const ids = [args.deployer, args.notary, args.minter, args.conversionRegistrar, args.policyAdmin];
        if (new Set(ids).size !== ids.length) refuse('InvalidConfiguration');
        const hook = address(`hook/${key}`);
        ledger.hooks.set(hook, {
          kind: 'rd',
          group,
          deployer: resolve(args.deployer),
          notary: resolve(args.notary),
          policyAdmin: resolve(args.policyAdmin),
          registry: args.registry,
          instanceId: args.instanceId,
          active: false,
        });
        return { ...receipt, contractAddress: hook };
      }),

    deployModule: (key, group, deployer, artifact) =>
      write('deployModule', key, (receipt) => {
        const version = moduleVersions[artifact] ?? refuse(`no artifact ${artifact}`);
        const { deployedBytecode } = JSON.parse(readFileSync(new URL(`../contracts/${artifact}.json`, import.meta.url), 'utf8')) as { deployedBytecode: string };
        const module = address(`module/${key}`);
        ledger.modules.set(module, { group, deployer: resolve(deployer), version, codehash: keccak256(deployedBytecode), cumulativeCap: 0n, tranches: new Map() });
        return { ...receipt, contractAddress: module };
      }),

    deployDfabiHook: (key, group, args) =>
      write('deployDfabiHook', key, (receipt) => {
        const ids = [args.deployer, args.notary, args.minter, args.custodian, args.policyAdmin];
        if (new Set(ids).size !== ids.length || BigInt(args.denomination) === 0n) refuse('InvalidConfiguration');
        const hook = address(`hook/${key}`);
        ledger.hooks.set(hook, {
          kind: 'dfabi',
          group,
          deployer: resolve(args.deployer),
          notary: resolve(args.notary),
          minter: resolve(args.minter),
          custodian: resolve(args.custodian),
          policyAdmin: resolve(args.policyAdmin),
          registry: args.registry,
          guard: args.guard,
          instanceId: args.instanceId,
          module: args.module,
          denomination: args.denomination,
          active: false,
        });
        return { ...receipt, contractAddress: hook };
      }),

    async hookModule(_group, hookAddress) {
      up();
      const module = ledger.modules.get(hookAt(hookAddress).module ?? '') ?? refuse('no module');
      return { version: module.version, codehash: module.codehash };
    },

    deployNoto: (key, args) =>
      write('deployNoto', key, (receipt) => {
        const noto = address(`noto/${key}`);
        ledger.notos.set(noto, { name: args.name, symbol: args.symbol, notary: args.group.address, hook: args.hook });
        return { ...receipt, contractAddress: noto };
      }),

    async inspectNoto(noto) {
      up();
      const found = ledger.notos.get(noto);
      if (!found) throw new Error(`no Noto at ${noto}`);
      const { name, symbol, notary } = found;
      return { name, symbol, notary, implementation: ledger.implementation, baselineImplementation: ledger.implementation };
    },

    sendToHook: (key, group, hookAddress, from, method, args) =>
      write('sendToHook', key, (receipt) => {
        const module = ledger.modules.get(hookAddress);
        if (module) {
          if (method !== 'bindHook') refuse('no such method');
          if (module.group.id !== group.id) refuse('not in this group');
          if (resolve(from) !== module.deployer) refuse('Unauthorized');
          if (module.hook) refuse('AlreadyBound');
          module.hook = args[0] as string;
          return receipt;
        }
        const hook = hookAt(hookAddress);
        if (hook.group.id !== group.id) refuse('not in this group');
        if (method === 'bindNoto') {
          if (resolve(from) !== hook.deployer) refuse('Unauthorized');
          if (hook.noto) refuse('AlreadyBound');
          hook.noto = args[0] as string;
        } else if (method === 'initializePolicy') {
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          if (hook.policyVersion) refuse('AlreadyInitialized');
          hook.policyVersion = args[0] as number;
        } else if (method === 'approveTranche') {
          if (hook.kind !== 'dfabi') refuse('no such method');
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          const [reference, cap, cumulativeCap] = [args[0] as string, BigInt(args[1] as string), BigInt(args[2] as string)];
          const denomination = BigInt(hook.denomination!);
          if (cap % denomination !== 0n || cumulativeCap % denomination !== 0n) refuse('NotDenominationMultiple');
          const bound = ledger.modules.get(hook.module!)!;
          if (BigInt(reference) === 0n || cap === 0n || cap > cumulativeCap || cumulativeCap < bound.cumulativeCap) refuse('InvalidTranche');
          if (bound.tranches.has(reference)) refuse('TrancheAlreadyApproved');
          bound.tranches.set(reference, cap);
          bound.cumulativeCap = cumulativeCap;
        } else if (method === 'activate') {
          if (resolve(from) !== hook.deployer) refuse('Unauthorized');
          if (!hook.noto) refuse('NotoNotBound');
          if (hook.active) refuse('AlreadyActive');
          if (hook.kind === 'dfabi' && ledger.modules.get(hook.module!)?.hook !== hookAddress) refuse('ModuleNotBound');
          if (!hook.policyVersion) refuse('PolicyNotInitialized');
          // The PenteExternalCall to AssetRegistry.activate, in the same transition: a registry refusal reverts it all.
          const entry = ledger.registries.get(hook.registry)?.entries.get(hook.instanceId);
          if (!entry || entry.registration.group !== hook.group.address) refuse('Unauthorized (registry)');
          if (entry!.status !== 'DEPLOYED') refuse('InvalidStatus (registry)');
          entry!.status = 'ACTIVE';
          hook.active = true;
        } else {
          refuse('no such method');
        }
        return receipt;
      }),

    async hookActive(_group, hook, kind = 'rd') {
      up();
      const found = hookAt(hook);
      if (found.kind !== kind) refuse('no such method');
      return found.active;
    },

    deployAssetRegistry: (key, registrar) =>
      write('deployAssetRegistry', key, (receipt) => {
        const registry = address(`registry/${key}`);
        ledger.registries.set(registry, { registrar: resolve(registrar), entries: new Map(), latest: new Map(), registered: [] });
        return { ...receipt, contractAddress: registry };
      }),

    registerInstance: (key, registryAddress, registrar, instanceId, registration: Registration) =>
      write('registerInstance', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== registry.registrar) refuse('Unauthorized');
        if (registry.entries.has(instanceId)) refuse('AlreadyRegistered');
        const latest = registry.entries.get(registry.latest.get(registration.seriesCode) ?? '')?.status;
        if (latest && latest !== 'RETIRED' && latest !== 'COMPROMISED') refuse('SeriesHasLiveInstance');
        registry.entries.set(instanceId, { status: 'DEPLOYED', registration: { ...registration }, metadata: { ...noMetadata } });
        registry.latest.set(registration.seriesCode, instanceId);
        registry.registered.push({ instanceId, blockNumber: receipt.blockNumber });
        return receipt;
      }),

    updateRegistryMetadata: (key, registryAddress, registrar, instanceId, metadata) =>
      write('updateRegistryMetadata', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== registry.registrar) refuse('Unauthorized');
        const entry = registry.entries.get(instanceId) ?? refuse('NotRegistered');
        if (entry.status === 'RETIRED') refuse('InvalidStatus');
        const noWindow = metadata.freezeWindowStart === 0 && metadata.freezeWindowEnd === 0;
        if (!noWindow && (metadata.freezeWindowStart === 0 || metadata.freezeWindowStart >= metadata.freezeWindowEnd)) refuse('InvalidMetadata');
        // Field by field, in the contract's order, as the ledger answers: never the caller's object.
        const { tradingCutoff, maturityDate, freezeWindowStart, freezeWindowEnd, paused } = metadata;
        entry.metadata = { tradingCutoff, maturityDate, freezeWindowStart, freezeWindowEnd, paused };
        return receipt;
      }),

    async registryEntry(registry, instanceId) {
      up();
      const entry = ledger.registries.get(registry)?.entries.get(instanceId);
      const none: RegistryStatus = 'NONE';
      return entry
        ? structuredClone(entry)
        : {
            status: none,
            registration: { seriesCode: '', termsVersion: '', termsManifestCid: '', moduleVersion: '', noto: '', group: '', hook: '' },
            metadata: { ...noMetadata },
          };
    },

    async registeredInstances(registry, fromBlock) {
      up();
      return (ledger.registries.get(registry)?.registered ?? []).filter((e) => e.blockNumber >= fromBlock);
    },
  };
}
