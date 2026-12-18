import { createHash } from 'node:crypto';
import type {
  HookGroup,
  LedgerReceipt,
  NodeHealth,
  PaladinAdapter,
  Registration,
  RegistryEntry,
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
  group: HookGroup;
  deployer: string;
  notary: string;
  policyAdmin: string;
  registry: string;
  instanceId: string;
  noto?: string;
  policyVersion?: number;
  active: boolean;
}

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
  readonly notos = new Map<string, { name: string; symbol: string; notary: string; hook: string }>();
  readonly registries = new Map<string, Registry>();
  readonly receipts = new Map<string, unknown>();
  readonly implementation = address('noto-implementation');
  /** Each Noto's ERC-1967 proxy: the implementation slot and its `Upgraded` events. Tests change them to tamper. */
  readonly proxies = new Map<string, { implementation: string; upgrades: { implementation: string; blockNumber: number }[] }>();
  /** keccak256 of the runtime bytecode at an address; an address without an entry has no code. */
  readonly code = new Map<string, string>([[this.implementation, hash('noto-implementation-code')]]);
  /** Every `setPaused` a hook accepted. The RD core hook has none yet (#83), so it refuses the call. */
  readonly paused = new Set<string>();
}

const address = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;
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

    deployNoto: (key, args) =>
      write('deployNoto', key, (receipt) => {
        const noto = address(`noto/${key}`);
        ledger.notos.set(noto, { name: args.name, symbol: args.symbol, notary: args.group.address, hook: args.hook });
        // The proxy's constructor sets the implementation and emits the initialization `Upgraded` event.
        ledger.proxies.set(noto, { implementation: ledger.implementation, upgrades: [{ implementation: ledger.implementation, blockNumber: receipt.blockNumber }] });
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
        } else if (method === 'setPaused') {
          refuse('no setPaused on the RD core hook');
        } else {
          if (resolve(from) !== hook.deployer) refuse('Unauthorized');
          if (!hook.noto) refuse('NotoNotBound');
          if (hook.active) refuse('AlreadyActive');
          if (!hook.policyVersion) refuse('PolicyNotInitialized');
          // The PenteExternalCall to AssetRegistry.activate, in the same transition: a registry refusal reverts it all.
          const entry = ledger.registries.get(hook.registry)?.entries.get(hook.instanceId);
          if (!entry || entry.registration.group !== hook.group.address) refuse('Unauthorized (registry)');
          if (entry!.status !== 'DEPLOYED') refuse('InvalidStatus (registry)');
          entry!.status = 'ACTIVE';
          hook.active = true;
        }
        return receipt;
      }),

    async hookActive(_group, hook) {
      up();
      return hookAt(hook).active;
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
        registry.entries.set(instanceId, { status: 'DEPLOYED', registration: { ...registration } });
        registry.latest.set(registration.seriesCode, instanceId);
        registry.registered.push({ instanceId, blockNumber: receipt.blockNumber });
        return receipt;
      }),

    setRegistryStatus: (key, registryAddress, registrar, instanceId, to) =>
      write('setRegistryStatus', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== registry.registrar) refuse('Unauthorized');
        const entry = registry.entries.get(instanceId) ?? refuse('NotRegistered');
        const from = entry.status;
        if (from === 'RETIRED' || (from === 'COMPROMISED' && to !== 'RETIRED') || ['NONE', 'DEPLOYED', 'ACTIVE'].includes(to)) refuse('InvalidStatus');
        entry.status = to;
        return receipt;
      }),

    async registryEntry(registry, instanceId) {
      up();
      const entry = ledger.registries.get(registry)?.entries.get(instanceId);
      const none: RegistryStatus = 'NONE';
      return entry
        ? structuredClone(entry)
        : { status: none, registration: { seriesCode: '', termsVersion: '', termsManifestCid: '', moduleVersion: '', noto: '', group: '', hook: '' } };
    },

    async registeredInstances(registry, fromBlock) {
      up();
      return (ledger.registries.get(registry)?.registered ?? []).filter((e) => e.blockNumber >= fromBlock);
    },
  };
}
