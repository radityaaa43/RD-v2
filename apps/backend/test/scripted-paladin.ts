import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hexlify, Interface, keccak256, toUtf8Bytes, toUtf8String } from 'ethers';
import { atomCommitment, restrictedAtomCodeHash } from '../src/atoms.ts';
import { couponPaymentKey, entitlementBatchCommitment, type Entitlement } from '../src/commitments.ts';
import type {
  Atom,
  AtomSettlement,
  AuthorizationStatus,
  HookGroup,
  LedgerReceipt,
  NodeHealth,
  NotoHistory,
  NotoLockEvent,
  NotoTransfer,
  PaladinAdapter,
  Registration,
  RegistryEntry,
  RegistryMetadata,
  RegistryStatus,
  TransactionState,
} from '../src/paladin.ts';
import type { RdLimits } from '../src/rd-policy.ts';

/** What a scripted node answers. Tests change it between calls: set `down` to take the node away. */
export interface PaladinScript {
  node: string;
  blockHeight: number;
  down?: boolean;
  /**
   * The next call to this adapter method fails once: before it reaches the ledger, or after (the reply is lost).
   */
  interrupt?: { method: keyof PaladinAdapter; after?: boolean; skip?: number };
  /** Every adapter write that reached the ledger, in order; a repeated key does not reach it again. */
  submitted?: string[];
  /** Writes of this method wait in the node's queue, unconfirmed, until `ledger.flush()`; their callers time out. */
  queue?: keyof PaladinAdapter;
  /** The ledger refuses every write whose key matches. */
  refuse?: RegExp;
  /** The revert it refuses them with. */
  refusal?: string;
  /** Runs when a backend asks about a key, which it does right before it sends: a change made here lands mid-step. */
  onTransaction?: (key: string) => Promise<unknown>;
}

interface Hook {
  kind: 'rd' | 'dfabi';
  group: HookGroup;
  deployer: string;
  notary: string;
  policyAdmin: string;
  /** `bi.coupon.servicer`: Coupon Events, Entitlement payments and coupon Payment Authorizations. */
  couponServicer: string;
  /** The recovery identity: mirror correction only (spec §9.7). */
  recovery: string;
  minter: string;
  /** RD only. */
  conversionRegistrar?: string;
  /** RD only: `bi.rd.redemption`, the only delegate of a burn-lock. */
  redemptionDelegate?: string;
  /** RD only: `bi.rd.treasury`, whose locks pay out only under a payment authorization (#101). */
  treasury?: string;
  registry: string;
  instanceId: string;
  noto?: string;
  policyVersion?: number;
  /** RD policy (#83): the Garuda limits, raw units, '0' not active; the flags; frozen Wallet addresses. `paused` is also
   *  the DFABI hook pause. */
  limits?: RdLimits;
  paused: boolean;
  marketOpen: boolean;
  frozen: Set<string>;
  /** Wallet addresses eligible to send, lock and receive: RD's versioned list, the DFABI hook's unversioned one. */
  eligible: Set<string>;
  active: boolean;
  /** DFABI only: the configuration fixed at deployment, the raw Denomination as a decimal string. */
  custodian?: string;
  guard?: string;
  module?: string;
  denomination?: string;
  /** Conversion References by the commitment a mint carries as its data. */
  references: Map<string, { wallet: string; amount: string; rtgsConfirmation: string; status: 'REGISTERED' | 'USED' | 'VOIDED'; eventId?: string; redemption?: boolean }>;
  /** RD (#100): each Coupon Event's funding, reserved in the Treasury Wallet until paid; its authorizations' commitment. */
  couponFundings: Map<string, { treasury: string; amount: bigint; reserved: bigint; commitment: string }>;
  /** RdCoreHook.redemptionFunding: each Redemption Event's funded amount (spec §5.10). */
  redemptionFundings: Map<string, bigint>;
  /** RD (#100): single-use Payment Authorizations by Entitlement id, and the payment key each COUPON transfer carries. */
  /** Payment Authorizations by id (#100 COUPON, #101 REDEMPTION); a Treasury lock reserves a REDEMPTION one while it lasts. */
  authorizations: Map<string, { paymentType: number; eventId: string; beneficiary: string; amount: bigint; status: AuthorizationStatus; lockId: string }>;
  paymentKeys: Map<string, string>;
  /** RD (#100): Wallets that received coupon funding: they pay only under a Payment Authorization. */
  treasuries: Set<string>;
  /** RD (#95): proceeds sweep Payment Authorizations by key, consumed by the Treasury Wallet's burn. */
  sweeps: Map<string, { treasury: string; amount: bigint; status: 'AUTHORIZED' | 'CONSUMED' }>;
  conversionPaused: boolean;
  /** The hook's mirror, moved only by its own callbacks; Noto balances on the ledger stay canonical. */
  mirror: Map<string, bigint>;
  /** Lock ids the mirror holds as delegated (spec §9.6); tests script them. */
  delegated: string[];
  /** DFABI only: the lifecycle status in the hook's private state (spec §5.11). */
  status?: RegistryStatus;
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
  /** The amount authorized to mint per Tranche Reference, raw ledger units. */
  authorized: Map<string, bigint>;
  /** Tranche References already minted: never twice. */
  minted: Set<string>;
  /** Fixed Coupon Module (#98): each Coupon Event registered, with its Entitlement list. */
  couponEvents: Map<string, { checkpoint: number; termsReference: string; batchVersion: number; commitment: string; entitlements: Entitlement[] }>;
  /** `<eventId>/<entitlementId>` of each Entitlement recorded paid. */
  paid: Set<string>;
}

/** The `VERSION` of each exported module artifact the double can deploy. */
const moduleVersions: Record<string, string> = { DiscountModule: 'discount-module/1.0.0', FixedCouponModule: 'fixed-coupon-module/1.0.0' };

interface Registry {
  registrar: string;
  entries: Map<string, RegistryEntry>;
  latest: Map<string, string>;
  /** The registry's InstanceRegistered and StatusChanged events. */
  registered: { instanceId: string; blockNumber: number; registered: boolean }[];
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
  /** Why the transaction under a key reverted. */
  readonly failures = new Map<string, string>();
  /** Writes waiting in a node's queue by key, in order: not on the base ledger yet. */
  readonly queued = new Map<string, () => void>();
  readonly implementation = address('noto-implementation');
  /** Noto balances by Noto, then owner address. */
  readonly balances = new Map<string, Map<string, bigint>>();
  /** Who minted through each hook, in order. */
  readonly minters = new Map<string, string[]>();
  /** Noto Transfer events on the base ledger. While `indexing` is false, none is in a confirmed block a node indexed. */
  readonly transfers: NotoTransfer[] = [];
  /** The `data` each Noto transfer carried on the base ledger, by transaction hash. */
  readonly notoData = new Map<string, string>();
  /** Noto coin states of transfers by id (owner an address), with the nodes that hold them: the owner's and the notary's. */
  readonly states = new Map<string, { noto: string; owner: string; amount: bigint; spent: boolean; holders: string[]; confirmed?: boolean }>();
  indexing = true;
  /** Each Noto's coin history (spec §5.9 replay): tests script it, with the states it names. */
  readonly coinHistory = new Map<string, NotoHistory>();
  /** Each block's Besu timestamp, seconds; tests move it to place a Checkpoint. */
  timestampOf = (block: number) => 1_800_000_000 + block * 2;
  /** The ledger address of a Signing Identity held on a node. */
  addressOf = (node: string, name: string) => address(`${node}/${name}`);
  /** Each Noto's ERC-1967 proxy: the implementation slot and its `Upgraded` events. Tests change them to tamper. */
  readonly proxies = new Map<string, { implementation: string; upgrades: { implementation: string; blockNumber: number }[] }>();
  /** keccak256 of the runtime bytecode at an address; an address without an entry has no code. */
  readonly code = new Map<string, string>([[this.implementation, hash('noto-implementation-code')]]);
  /** The approved Noto baseline (spec §3.6): the implementation every Noto on this ledger is deployed behind. */
  readonly baseline = { implementation: this.implementation, codeHash: hash('noto-implementation-code') };
  /**
   * Noto locks by lockId (owners and spenders are addresses). The spender is the Noto's notary until the owner delegates
   * the prepared lock; a spend pays the prepared recipients, a cancel returns the amount to the owner.
   */
  readonly locks = new Map<
    string,
    {
      noto: string;
      owner: string;
      amount: bigint;
      spender: string;
      recipients?: { to: string; amount: bigint }[];
      outputs?: string[];
      active: boolean;
      burn?: boolean;
      /** The Payment Authorization a Treasury lock reserves (#101). */
      authorization?: string;
    }
  >();
  /** Each lock's end on Besu (LockSpent, LockCancelled). While `indexing` is false, none is in a confirmed block a node indexed. */
  readonly lockEvents: NotoLockEvent[] = [];
  /** While set, the `handleDelegateUnlock` callback of a burn fails (T13-B): the burn is final, the hook's mirror keeps it. */
  callbacksFail = false;
  /** While set, a delegate's burn of a burn-lock reverts: the burn cannot land, the lock stays. */
  burnsRevert = false;
  /** While set, the lease guard's ledger barrier reverts an RD mint (spec §9.6): a delegated lock's callback is unapplied. */
  ledgerBarrierClosed = false;
  /** Nodes a transfer's output states reach late: held back until `distributeLateStates`, after the block is confirmed. */
  readonly lateNodes = new Set<string>();
  private readonly lateStates: { id: string; node: string }[] = [];
  /** A late node's output reaches it: Paladin's state distribution caught up. */
  withholdState(id: string, node: string) {
    this.lateStates.push({ id, node });
  }
  distributeLateStates() {
    for (const { id, node } of this.lateStates.splice(0)) this.states.get(id)?.holders.push(node);
  }
  /** RestrictedAtoms by address (executors and cancellers are addresses). */
  readonly atoms = new Map<string, Omit<Atom, 'address' | 'commitment' | 'guard'>>();
  /** What each atom's settlement guard checks, as BI created it, with the trade commitment the atom binds. */
  readonly atomSettlements = new Map<string, AtomSettlement & { createdAt: number }>();
  /** Each atom-creating transaction's `AtomDeployed` event: the emitting factory and the atom. */
  readonly atomDeployments = new Map<string, { factory: string; atom: string }>();
  /** Locks whose release by an atom fails (LegReleaseFailed): the atom's transaction still succeeds. */
  readonly failingReleases = new Set<string>();
  /** Each lease guard's lease (spec §9.6): until when, in seconds, and who renewed it last. */
  readonly leases = new Map<string, { validUntil: number; keeper: string }>();
  /** The events each private transaction emitted in its group, with the contract that emitted each (T34-B). */
  readonly hookEvents = new Map<string, { address: string; name: string | null }[]>();
  /** Besu time for the settlement guard; tests move it with their clock. */
  now = () => Date.now();

  /** Gives an owner Noto balance outside any hook, for lock tests. */
  fund(noto: string, owner: string, amount: bigint) {
    const balances = this.balances.get(noto) ?? new Map<string, bigint>();
    this.balances.set(noto, balances);
    balances.set(owner, (balances.get(owner) ?? 0n) + amount);
  }

  /** Spends (pays the prepared recipients) or cancels (returns to the owner) an active lock. */
  unlock(lockId: string, how: 'spend' | 'cancel') {
    const lock = this.locks.get(lockId)!;
    lock.active = false;
    // A spend confirms the outputs prepared for its recipients.
    if (how === 'spend') for (const id of lock.outputs ?? []) this.states.get(id)!.confirmed = true;
    for (const { to, amount } of how === 'spend' ? lock.recipients! : [{ to: lock.owner, amount: lock.amount }]) this.fund(lock.noto, to, amount);
    // The hook's handleDelegateUnlock, unless the callback fails: a burn drops the mirror by what nobody received, and a
    // Treasury lock's Payment Authorization is consumed by the spend or released by the return.
    const hook = [...this.hooks.values()].find((h) => h.noto === lock.noto);
    if (!hook || this.callbacksFail) return;
    if (lock.burn && how === 'spend') hook.mirror.set(lock.owner, (hook.mirror.get(lock.owner) ?? 0n) - lock.amount);
    if (!lock.burn && how === 'spend') {
      hook.mirror.set(lock.owner, (hook.mirror.get(lock.owner) ?? 0n) - lock.amount);
      for (const { to, amount } of lock.recipients!) hook.mirror.set(to, (hook.mirror.get(to) ?? 0n) + amount);
    }
    const authorization = lock.authorization && hook.authorizations?.get(lock.authorization);
    if (authorization) Object.assign(authorization, { status: how === 'spend' ? 'CONSUMED' : 'RELEASED', lockId: zero });
  }

  /** A mint on Noto that bypasses the hook (T7 c): canonical Noto supply grows, the hook's mirror does not. */
  bypassMint(noto: string, owner: string, amount: bigint) {
    const balances = this.balances.get(noto) ?? new Map<string, bigint>();
    this.balances.set(noto, balances);
    balances.set(owner, (balances.get(owner) ?? 0n) + amount);
    const block = ++this.block;
    this.transfers.push({ noto, transactionHash: hash(`bypass/${block}`), blockNumber: block, logIndex: 0, inputs: [], outputs: [hash(`bypass-state/${block}`)] });
  }

  /** The queued writes reach the base ledger, in order; each lands or reverts. */
  flush() {
    const writes = [...this.queued.values()];
    this.queued.clear();
    for (const write of writes) {
      try {
        write();
      } catch {
        // reverted: recorded in `failures`, like a failed receipt
      }
    }
  }
}

/**
 * Public transactions (s3/rd-policy.test.ts): the node refuses one whose gas estimate reverts before it takes the key, so the
 * same key may be sent again. A private one that reverts, or a public one that reverts once sent, keeps its key.
 */
const publicWrites = new Set<keyof PaladinAdapter>([
  'registerInstance', 'updateRegistryMetadata', 'setRegistryStatus', 'renewLease', 'spendLock', 'createAtom', 'executeAtom', 'cancelAtom', 'retryRelease',
]);

const address = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;
/** The settlement guard and RestrictedAtomFactory of the scripted ledger: what an S1 stack configures. */
export const scriptedGuard = '0x00000000000000000000000000000000000000a1';
export const scriptedFactory = '0x00000000000000000000000000000000000000fa';
const noMetadata: RegistryMetadata = { tradingCutoff: 0, maturityDate: 0, freezeWindowStart: 0, freezeWindowEnd: 0, paused: false };
const hash = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex')}`;
const zero = `0x${'0'.repeat(64)}`;
/** A lock's prepared spend or cancel: opaque calldata the double alone reads back. */
/** SeriesLifecycle.allows (spec §5.11): ACTIVE → TRADING_CLOSED → MATURED → RETIRED; COMPROMISED from any live status, then only RETIRED. */
function lifecycleAllows(from: RegistryStatus, to: RegistryStatus) {
  const order = ['NONE', 'DEPLOYED', 'ACTIVE', 'TRADING_CLOSED', 'MATURED', 'RETIRED', 'COMPROMISED'];
  if (to === 'COMPROMISED') return from !== 'NONE' && order.indexOf(from) < order.indexOf('RETIRED');
  if (to === 'RETIRED') return from === 'MATURED' || from === 'COMPROMISED';
  return (from === 'ACTIVE' && to === 'TRADING_CLOSED') || (from === 'TRADING_CLOSED' && to === 'MATURED');
}
const lockCall = (how: 'spend' | 'cancel', lockId: string) => hexlify(toUtf8Bytes(`${how}:${lockId}`));
const guardCheck = new Interface(['function checkAtom(uint8 kind, bytes32 seriesInstance, bytes32 rdInstance, uint64 deadline, uint64 createdAt)']);

/**
 * Stands in for the Paladin adapter in S1 tests (spec §11.2): same interface, answers read from the script on every call.
 * Like a node whose key manager derives keys on demand, it resolves any Signing Identity to a stable address of its own.
 */
export function scriptedPaladin(script: PaladinScript, ledger = new ScriptedLedger()): PaladinAdapter {
  /** `name@node` is a Signing Identity on another node, reached over the transport. */
  const resolve = (name: string) => {
    const [local, node = script.node] = name.split('@');
    return ledger.addressOf(node, local!);
  };
  const up = () => {
    if (script.down) throw new Error('node down (scripted)');
  };

  /** Runs a ledger write once per key; the interrupt fires before or after it reaches the ledger. */
  /** An atom as its getters read: the guard call first, then the legs; its commitment as the factory derived it. */
  const atomView = (addressOf: string): Atom => {
    const atom = ledger.atoms.get(addressOf) ?? refuse('no atom');
    const { tradeCommitment, createdAt, ...checked } = ledger.atomSettlements.get(addressOf) ?? {
      kind: 'PRIMARY',
      seriesInstance: hash('none'),
      rdInstance: hash('none'),
      deadline: 0,
      tradeCommitment: hash('none'),
      createdAt: 0,
    };
    const word = (v: string) => v || hash('none'); // a test that names no settlement
    const call = guardCheck.encodeFunctionData('checkAtom', [['PRIMARY', 'SECONDARY', 'REDEMPTION'].indexOf(checked.kind), word(checked.seriesInstance), word(checked.rdInstance), checked.deadline, createdAt]);
    const view = { ...structuredClone(atom), guard: { ...checked, address: scriptedGuard, call, createdAt } };
    return { address: addressOf, commitment: atomCommitment(word(tradeCommitment), view), ...view };
  };

  async function write<T>(method: keyof PaladinAdapter, key: string, apply: (receipt: LedgerReceipt) => T): Promise<T> {
    up();
    let interrupt = script.interrupt?.method === method ? script.interrupt : undefined;
    if (interrupt?.skip) {
      interrupt.skip--;
      interrupt = undefined;
    }
    if (interrupt) script.interrupt = undefined;
    if (interrupt && !interrupt.after) throw new Error(`${method} interrupted (scripted)`);
    // A key whose transaction reverted stays bound to it: the node answers the same revert and runs nothing again.
    const failure = ledger.failures.get(key);
    if (failure) throw new Error(failure);
    const land = () => {
      const receipt: LedgerReceipt = { transactionId: hash(`tx/${key}`).slice(0, 34), transactionHash: hash(key), blockNumber: ++ledger.block };
      try {
        if (script.refuse?.test(key)) refuse(script.refusal ?? 'Scripted');
        ledger.receipts.set(key, apply(receipt));
      } catch (err) {
        ledger.failures.set(key, (err as Error).message);
        throw err;
      }
    };
    if (ledger.queued.has(key) || (script.queue === method && !ledger.receipts.has(key))) {
      if (!ledger.queued.has(key)) {
        ledger.queued.set(key, () => land());
        script.submitted?.push(method);
      }
      throw new Error(`${key}: no receipt within 120s (scripted)`);
    }
    if (!ledger.receipts.has(key)) {
      try {
        land();
      } catch (err) {
        if (!publicWrites.has(method)) throw err;
        ledger.failures.delete(key);
        throw new Error(`${key}: PD012216: Transaction reverted ${(err as Error).message.replace(/^reverted: /, '')}()`, { cause: err });
      }
      script.submitted?.push(method);
    }
    if (interrupt) throw new Error(`${method} reply lost (scripted)`);
    return ledger.receipts.get(key) as T;
  }

  const notaryOf = (noto: string) => ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`);
  /** The RD core hook of a Noto, if it has one; S1 lock tests may use a Noto without a hook. */
  const rdHookOf = (noto: string) => [...ledger.hooks.values()].find((h) => h.kind === 'rd' && h.noto === noto);
  const hookAt = (hook: string) => {
    const found = ledger.hooks.get(hook);
    if (!found) throw new Error(`no hook at ${hook}`);
    return found;
  };
  const refuse = (error: string): never => {
    throw new Error(`reverted: ${error}`);
  };
  /** RestrictedAtom._release: skips a lock the atom is not the spender of; a failing release leaves the lock as it was. */
  const release = (atomAddress: string, index: number) => {
    const { lockId } = ledger.atoms.get(atomAddress)!.releases[index]!;
    const lock = ledger.locks.get(lockId);
    if (!lock?.active || lock.spender !== atomAddress || ledger.failingReleases.has(lockId)) return;
    ledger.unlock(lockId, 'cancel');
  };


  /** One DfabiCoreHook policy change, its version already checked: `args` follow the version. */
  function dfabiPolicy(hook: Hook, method: string, args: unknown[]) {
    if (method === 'approveTranche') {
      const [reference, cap, cumulativeCap] = [args[0] as string, BigInt(args[1] as string), BigInt(args[2] as string)];
      const denomination = BigInt(hook.denomination!);
      if (cap % denomination !== 0n || cumulativeCap % denomination !== 0n) refuse('NotDenominationMultiple');
      const bound = ledger.modules.get(hook.module!)!;
      if (BigInt(reference) === 0n || cap === 0n || cap > cumulativeCap || cumulativeCap < bound.cumulativeCap) refuse('InvalidTranche');
      // Core scope: one Tranche per Series (decisions of 2026-12-18).
      if (bound.tranches.size) refuse('TrancheAlreadyApproved');
      bound.tranches.set(reference, cap);
      bound.cumulativeCap = cumulativeCap;
    } else if (method === 'authorizeMint') {
      const [reference, amount] = [args[0] as string, BigInt(args[1] as string)];
      const bound = ledger.modules.get(hook.module!)!;
      if (!bound.tranches.has(reference)) refuse('InvalidTranche');
      if (bound.authorized.has(reference)) refuse('AlreadyAuthorized');
      if (amount === 0n || amount > bound.tranches.get(reference)! || amount % BigInt(hook.denomination!) !== 0n) refuse('CapExceeded');
      bound.authorized.set(reference, amount);
    } else if (method === 'setEligible') {
      if (args[1]) hook.eligible.add(args[0] as string);
      else hook.eligible.delete(args[0] as string);
    } else if (method === 'setFrozen') {
      if (args[1]) hook.frozen.add(args[0] as string);
      else hook.frozen.delete(args[0] as string);
    } else if (method === 'setPaused') hook.paused = args[0] as boolean;
    else hook.marketOpen = args[0] as boolean;
  }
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
        const ids = [args.deployer, args.notary, args.minter, args.conversionRegistrar, args.policyAdmin, args.redemptionDelegate, args.couponServicer, args.recovery, args.treasury];
        if (new Set(ids).size !== ids.length) refuse('InvalidConfiguration');
        const hook = address(`hook/${key}`);
        ledger.hooks.set(hook, {
          kind: 'rd',
          group,
          deployer: resolve(args.deployer),
          notary: resolve(args.notary),
          policyAdmin: resolve(args.policyAdmin),
          couponServicer: resolve(args.couponServicer),
          recovery: resolve(args.recovery),
          minter: resolve(args.minter),
          conversionRegistrar: resolve(args.conversionRegistrar),
          redemptionDelegate: resolve(args.redemptionDelegate),
          treasury: resolve(args.treasury),
          registry: args.registry,
          instanceId: args.instanceId,
          active: false,
          paused: false,
          marketOpen: false,
          frozen: new Set(),
          eligible: new Set(),
          references: new Map(),
          couponFundings: new Map(),
          redemptionFundings: new Map(),
          authorizations: new Map(),
          paymentKeys: new Map(),
          treasuries: new Set(),
          sweeps: new Map(),
          conversionPaused: false,
          mirror: new Map(),
          delegated: [],
        });
        return { ...receipt, contractAddress: hook };
      }),

    deployModule: (key, group, deployer, artifact) =>
      write('deployModule', key, (receipt) => {
        const version = moduleVersions[artifact] ?? refuse(`no artifact ${artifact}`);
        const { deployedBytecode } = JSON.parse(readFileSync(new URL(`../contracts/${artifact}.json`, import.meta.url), 'utf8')) as { deployedBytecode: string };
        const module = address(`module/${key}`);
        ledger.modules.set(module, {
          group,
          deployer: resolve(deployer),
          version,
          codehash: keccak256(deployedBytecode),
          cumulativeCap: 0n,
          tranches: new Map(),
          authorized: new Map(),
          minted: new Set(),
          couponEvents: new Map(),
          paid: new Set(),
        });
        return { ...receipt, contractAddress: module };
      }),

    deployDfabiHook: (key, group, args) =>
      write('deployDfabiHook', key, (receipt) => {
        const ids = [args.deployer, args.notary, args.minter, args.custodian, args.policyAdmin, args.couponServicer, args.recovery];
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
          couponServicer: resolve(args.couponServicer),
          recovery: resolve(args.recovery),
          registry: args.registry,
          guard: args.guard,
          instanceId: args.instanceId,
          module: args.module,
          denomination: args.denomination,
          status: 'DEPLOYED',
          active: false,
          paused: false,
          marketOpen: true,
          frozen: new Set(),
          eligible: new Set(),
          references: new Map(),
          couponFundings: new Map(),
          redemptionFundings: new Map(),
          authorizations: new Map(),
          paymentKeys: new Map(),
          treasuries: new Set(),
          sweeps: new Map(),
          conversionPaused: false,
          mirror: new Map(),
          delegated: [],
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
        // The proxy's constructor sets the implementation and emits the initialization `Upgraded` event.
        ledger.proxies.set(noto, { implementation: ledger.implementation, upgrades: [{ implementation: ledger.implementation, blockNumber: receipt.blockNumber }] });
        return { ...receipt, contractAddress: noto };
      }),

    async inspectNoto(noto) {
      up();
      const found = ledger.notos.get(noto);
      if (!found) throw new Error(`no Noto at ${noto}`);
      const { name, symbol, notary } = found;
      return { name, symbol, notary };
    },

    async dfabiPolicyChange(key, group, hookAddress, from, method, args) {
      const version = (ledger.hooks.get(hookAddress)?.policyVersion ?? 0) + 1;
      await new Promise((r) => setTimeout(r, 5)); // between the node's answer and the write, another change may land
      return this.sendToHook(key, group, hookAddress, from, method, [version, ...args]);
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
        if (method === 'correctMirror') {
          // Mirror correction (spec §9.7): only the recovery identity, in reconciliation (an unapplied unlock) or paused;
          // it drops delegated locks Noto ended and moves mirrored holdings; it never touches Noto.
          const [locks, adjustments] = args as [string[], { wallet: string; amount: string }[]];
          if (resolve(from) !== hook.recovery) refuse('Unauthorized');
          if (!locks.length && !hook.paused && !hook.conversionPaused) refuse('NotInReconciliationOrPause');
          for (const id of locks) {
            if (!hook.delegated.includes(id)) refuse('NotDelegated');
            if (ledger.locks.get(id)?.active) refuse(`LockStillActive(${id})`);
          }
          const next = new Map(hook.mirror);
          for (const id of locks) {
            const lock = ledger.locks.get(id);
            if (lock) next.set(lock.owner, (next.get(lock.owner) ?? 0n) - lock.amount);
          }
          for (const a of adjustments) next.set(a.wallet, (next.get(a.wallet) ?? 0n) + BigInt(a.amount));
          if ([...next.values()].some((b) => b < 0n)) refuse('arithmetic underflow');
          hook.mirror = next;
          hook.delegated = hook.delegated.filter((id) => !locks.includes(id));
          ledger.hookEvents.set(receipt.transactionId, [{ address: hookAddress, name: 'MirrorCorrected' }]);
        } else if (method === 'bindNoto') {
          if (resolve(from) !== hook.deployer) refuse('Unauthorized');
          if (hook.noto) refuse('AlreadyBound');
          hook.noto = args[0] as string;
        } else if (method === 'initializePolicy') {
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          if (hook.policyVersion) refuse('AlreadyInitialized');
          hook.policyVersion = args[0] as number;
          if (hook.kind === 'rd') {
            hook.limits = { ...(args[1] as RdLimits) };
            hook.marketOpen = true;
          }
        } else if (hook.kind === 'rd' && (method === 'setLimits' || method === 'setPaused' || method === 'setMarketOpen' || method === 'setFrozen' || method === 'setEligible' || method === 'setConversionPaused')) {
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          if (!hook.policyVersion) refuse('PolicyNotInitialized');
          if (args[0] !== hook.policyVersion! + 1) refuse('StalePolicyVersion');
          if (method === 'setLimits') {
            const l = args[1] as RdLimits;
            if (l.minimumBalance !== '0' && l.maximumBalance !== '0' && BigInt(l.minimumBalance) > BigInt(l.maximumBalance)) refuse('InvalidConfiguration');
            hook.limits = { ...l };
          } else if (method === 'setPaused') hook.paused = args[1] as boolean;
          else if (method === 'setConversionPaused') hook.conversionPaused = args[1] as boolean;
          else if (method === 'setMarketOpen') hook.marketOpen = args[1] as boolean;
          else if (method === 'setEligible') {
            if (args[2]) hook.eligible.add(args[1] as string);
            else hook.eligible.delete(args[1] as string);
          } else if (args[2]) hook.frozen.add(args[1] as string);
          else hook.frozen.delete(args[1] as string);
          hook.policyVersion = args[0] as number;
        } else if (hook.kind === 'dfabi' && ['approveTranche', 'authorizeMint', 'setEligible', 'setFrozen', 'setPaused', 'setMarketOpen'].includes(method)) {
          // DfabiCoreHook policy changes (spec §6.2): bi.policy.admin, exactly the next policyVersion.
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          if (!hook.policyVersion) refuse('PolicyNotInitialized');
          if (args[0] !== hook.policyVersion! + 1) refuse('StalePolicyVersion');
          dfabiPolicy(hook, method, args.slice(1));
          hook.policyVersion = args[0] as number;
        } else if (method === 'approveTranche' || method === 'authorizeMint') {
          refuse('no such method');
        } else if (method === 'registerCouponEvent') {
          // The Fixed Coupon Module's rules (#98), batch version 1 only: the module recomputes the commitment.
          if (hook.kind !== 'dfabi') refuse('no such method');
          if (resolve(from) !== hook.couponServicer) refuse('Unauthorized');
          if (!hook.active) refuse('NotActive');
          const bound = ledger.modules.get(hook.module!)!;
          if (bound.version !== 'fixed-coupon-module/1.0.0') refuse('no such method');
          const [ev, list] = args as [{ eventId: string; checkpoint: number; termsReference: string; batchVersion: number; commitment: string; salt: string }, Entitlement[]];
          if (!list.length || list.some((e, i) => i > 0 && BigInt(e.entitlementId) <= BigInt(list[i - 1]!.entitlementId))) refuse('InvalidEntitlements');
          if (entitlementBatchCommitment(1337, { eventId: ev.eventId, entitlements: list, salt: ev.salt }) !== ev.commitment) refuse('InvalidCommitment');
          if (ev.batchVersion !== 1 || bound.couponEvents.has(ev.eventId)) refuse('InvalidBatchVersion');
          bound.couponEvents.set(ev.eventId, { checkpoint: ev.checkpoint, termsReference: ev.termsReference, batchVersion: ev.batchVersion, commitment: ev.commitment, entitlements: list });
        } else if (method === 'registerPaymentAuthorization') {
          // The RD core hook (#101): bi.policy.admin, once per id, a whole-sen payment to a Wallet other than the Treasury.
          if (hook.kind !== 'rd') refuse('no such method');
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          const [authorizationId, paymentType, eventId, beneficiary, amount] = args as [string, number, string, string, string];
          const identities = [hook.notary, hook.minter, hook.conversionRegistrar, hook.policyAdmin, hook.redemptionDelegate, hook.couponServicer, hook.deployer, hook.treasury];
          if (paymentType !== 1 || identities.includes(beneficiary.toLowerCase()) || BigInt(amount) === 0n || BigInt(amount) % 100n !== 0n) refuse('InvalidAuthorization');
          if (hook.authorizations.has(authorizationId)) refuse('AlreadyRegistered');
          hook.authorizations.set(authorizationId, { paymentType, eventId, beneficiary: beneficiary.toLowerCase(), amount: BigInt(amount), status: 'AUTHORIZED', lockId: zero });
        } else if (method === 'setStatus') {
          // The DFABI core hook's lifecycle (spec §5.11): bi.policy.admin, once active, never back to ACTIVE or out of RETIRED.
          if (hook.kind !== 'dfabi') refuse('no such method');
          if (resolve(from) !== hook.policyAdmin) refuse('Unauthorized');
          const to = (['NONE', 'DEPLOYED', 'ACTIVE', 'TRADING_CLOSED', 'MATURED', 'RETIRED', 'COMPROMISED'] as const)[args[0] as number]!;
          const from_ = hook.status!;
          if (from_ === 'DEPLOYED' || !lifecycleAllows(from_, to)) refuse('InvalidStatus');
          if (to === 'RETIRED' && [...hook.mirror.values()].some((b) => b > 0n)) refuse('SupplyOutstanding');
          hook.status = to;
        } else if (method === 'recordEntitlementPayment') {
          if (hook.kind !== 'dfabi') refuse('no such method');
          if (resolve(from) !== hook.couponServicer) refuse('Unauthorized');
          const bound = ledger.modules.get(hook.module!)!;
          const [eventId, entitlementId] = args as [string, string];
          if (!bound.couponEvents.get(eventId)?.entitlements.some((e) => e.entitlementId === entitlementId)) refuse('UnknownEntitlement');
          if (bound.paid.has(`${eventId}/${entitlementId}`)) refuse('EntitlementAlreadyPaid');
          bound.paid.add(`${eventId}/${entitlementId}`);
        } else if (method === 'registerCouponFundingReference') {
          // RdCoreHook (#100): one funding reference per Coupon Event, to its Treasury Wallet.
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.conversionRegistrar) refuse('Unauthorized');
          const [key, eventId, wallet, amount, rtgsConfirmation] = args as [string, string, string, string, string];
          if (BigInt(eventId) === 0n || BigInt(amount) <= 0n || /^0x0*$/.test(rtgsConfirmation)) refuse('InvalidReference');
          if (hook.couponFundings.has(eventId)) refuse('AlreadyFunded');
          if (hook.references.has(key)) refuse('AlreadyRegistered');
          hook.references.set(key, { wallet, amount, rtgsConfirmation, status: 'REGISTERED', eventId });
        } else if (method === 'registerRedemptionFundingReference') {
          // RdCoreHook: one funding reference per Redemption Event, to the Treasury Wallet.
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.conversionRegistrar) refuse('Unauthorized');
          const [key, eventId, amount, rtgsConfirmation] = args as [string, string, string, string];
          if (BigInt(eventId) === 0n || BigInt(amount) <= 0n || /^0x0*$/.test(rtgsConfirmation)) refuse('InvalidReference');
          if (hook.redemptionFundings.has(eventId)) refuse('AlreadyFunded');
          if (hook.references.has(key)) refuse('AlreadyRegistered');
          hook.references.set(key, { wallet: hook.treasury!.toLowerCase(), amount, rtgsConfirmation, status: 'REGISTERED', eventId, redemption: true });
        } else if (method === 'authorizeCouponPayments') {
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.couponServicer) refuse('Unauthorized');
          const [eventId, salt, commitment, list] = args as [string, string, string, Entitlement[]];
          const funding = hook.couponFundings.get(eventId) ?? refuse('NotFunded');
          if (funding.commitment) refuse('AlreadyAuthorized');
          if (!list.length || list.some((e, i) => i > 0 && BigInt(e.entitlementId) <= BigInt(list[i - 1]!.entitlementId))) refuse('InvalidEntitlements');
          if (entitlementBatchCommitment(1337, { eventId, entitlements: list, salt }) !== commitment) refuse('InvalidCommitment');
          if (list.reduce((sum, e) => sum + BigInt(e.amount), 0n) !== funding.amount) refuse('FundingMismatch');
          for (const e of list) {
            if (hook.authorizations.has(e.entitlementId)) refuse('AlreadyAuthorized');
            hook.authorizations.set(e.entitlementId, { paymentType: 0, eventId, beneficiary: e.beneficiary.toLowerCase(), amount: BigInt(e.amount), status: 'AUTHORIZED', lockId: zero });
            hook.paymentKeys.set(couponPaymentKey(e.entitlementId, salt), e.entitlementId);
          }
          funding.commitment = commitment;
        } else if (method === 'registerConversionReference') {
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.conversionRegistrar) refuse('Unauthorized');
          const [key, conversionType, wallet, amount, rtgsConfirmation] = args as [string, number, string, string, string];
          if (conversionType !== 0 || BigInt(amount) <= 0n || /^0x0*$/.test(rtgsConfirmation)) refuse('InvalidReference');
          if (hook.references.has(key)) refuse('AlreadyRegistered');
          hook.references.set(key, { wallet, amount, rtgsConfirmation, status: 'REGISTERED' });
        } else if (method === 'authorizeProceedsSweep' && hook.kind === 'rd') {
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.conversionRegistrar) refuse('Unauthorized');
          const [key, wallet, amount] = args as [string, string, string];
          if (wallet.toLowerCase() !== hook.treasury?.toLowerCase() || BigInt(amount) <= 0n) refuse('InvalidAuthorization');
          if (BigInt(amount) % 100n !== 0n) refuse('NotWholeSen');
          if (hook.sweeps.has(key)) refuse('AlreadyAuthorized');
          hook.sweeps.set(key, { treasury: wallet.toLowerCase(), amount: BigInt(amount), status: 'AUTHORIZED' });
        } else if (method === 'voidConversionReference') {
          if (!hook.active) refuse('NotActive');
          if (resolve(from) !== hook.conversionRegistrar) refuse('Unauthorized');
          const reference = hook.references.get(args[0] as string);
          if (reference?.status !== 'REGISTERED') refuse('InvalidReference');
          reference!.status = 'VOIDED';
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
          if (hook.kind === 'dfabi') hook.status = 'ACTIVE';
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

    async hookLock(_group, hookAddress, lockId) {
      up();
      const hook = hookAt(hookAddress);
      const lock = ledger.locks.get(lockId);
      // The hook keeps a lock until its callback; a delegated lock whose callback failed stays in it.
      if (!lock || (!lock.active && !hook.delegated.includes(lockId))) return null;
      return { owner: lock.owner, amount: String(lock.amount), burn: !!lock.burn, delegate: lock.spender };
    },

    async paymentAuthorization(_group, hook, authorizationId) {
      up();
      const a = hookAt(hook).authorizations?.get(authorizationId);
      return a ? { status: a.status, beneficiary: a.beneficiary, amount: String(a.amount), lockId: a.lockId } : { status: 'NONE', beneficiary: `0x${'0'.repeat(40)}`, amount: '0', lockId: zero };
    },

    async conversionReferenceStatus(_group, hook, key) {
      up();
      return hookAt(hook).references.get(key)?.status ?? 'NONE';
    },

    async couponFunding(_group, hook, eventId) {
      up();
      const f = hookAt(hook).couponFundings.get(eventId);
      return { treasury: f?.treasury ?? `0x${'0'.repeat(40)}`, amount: String(f?.amount ?? 0n), reserved: String(f?.reserved ?? 0n), commitment: f?.commitment || `0x${'0'.repeat(64)}` };
    },

    async transaction(key): Promise<TransactionState | null> {
      up();
      await script.onTransaction?.(key);
      if (ledger.receipts.has(key)) {
        const { transactionId, transactionHash, blockNumber } = ledger.receipts.get(key) as LedgerReceipt;
        return { status: 'success', receipt: { transactionId, transactionHash, blockNumber } };
      }
      if (ledger.failures.has(key)) return { status: 'failed', failure: ledger.failures.get(key)! };
      return ledger.queued.has(key) ? { status: 'pending' } : null;
    },

    registerInstance: (key, registryAddress, registrar, instanceId, registration: Registration) =>
      write('registerInstance', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== registry.registrar) refuse('Unauthorized');
        if (registry.entries.has(instanceId)) refuse('AlreadyRegistered');
        const latest = registry.entries.get(registry.latest.get(registration.seriesCode) ?? '')?.status;
        if (latest && latest !== 'RETIRED' && latest !== 'COMPROMISED') refuse('SeriesHasLiveInstance');
        registry.entries.set(instanceId, { status: 'DEPLOYED', registration: { ...registration }, metadata: { ...noMetadata } });
        registry.latest.set(registration.seriesCode, instanceId);
        registry.registered.push({ instanceId, blockNumber: receipt.blockNumber, registered: true });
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

    setRegistryStatus: (key, registryAddress, registrar, instanceId, to) =>
      write('setRegistryStatus', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== registry.registrar) refuse('Unauthorized');
        const entry = registry.entries.get(instanceId) ?? refuse('NotRegistered');
        if (!lifecycleAllows(entry.status, to)) refuse('InvalidStatus');
        entry.status = to;
        registry.registered.push({ instanceId, blockNumber: receipt.blockNumber, registered: false });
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

    // The RD core hook's onMint (#76, #83): only the minter, while open, within the limits, only against a registered
    // reference bound to `to` and `amount`.
    mintNoto: (key, noto, from, to, amount, data) =>
      write('mintNoto', key, (receipt) => {
        const [hookAddress, hook] = [...ledger.hooks].find(([, h]) => h.noto === noto) ?? refuse('no hook for this Noto');
        if (!hook.active) refuse('NotActive');
        if (resolve(from) !== hook.minter) refuse('Unauthorized');
        if (hook.kind === 'dfabi') {
          // The DFABI core hook's onMint (#90): only to the custodian, the authorized amount of an approved Tranche, once.
          const module = ledger.modules.get(hook.module!)!;
          if (resolve(to) !== hook.custodian) refuse('InvalidRecipient');
          if (!module.tranches.has(data)) refuse('InvalidTranche');
          if (module.minted.has(data)) refuse('AlreadyMinted');
          if (module.authorized.get(data) !== BigInt(amount)) refuse('NotAuthorized');
          module.minted.add(data);
          ledger.fund(noto, resolve(to), BigInt(amount));
          hook.mirror.set(resolve(to), (hook.mirror.get(resolve(to)) ?? 0n) + BigInt(amount));
          ledger.minters.set(hookAddress, [...(ledger.minters.get(hookAddress) ?? []), resolve(from)]);
          ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [], outputs: [hash(`state/${key}`)] });
          return receipt;
        }
        if (hook.paused) refuse('TokenPaused');
        if (!hook.marketOpen) refuse('MarketClosed');
        if (hook.frozen.has(resolve(to))) refuse('WalletFrozen');
        if (hook.conversionPaused) refuse('ConversionPaused');
        if (ledger.ledgerBarrierClosed) refuse(`UnprocessedUnlock(${hash('delegated-lock')})`);
        const reference = hook.references.get(data);
        if (reference?.status !== 'REGISTERED') refuse('InvalidReference');
        if (reference!.wallet !== resolve(to) || reference!.amount !== amount) refuse('ReferenceMismatch');
        const balances = ledger.balances.get(noto) ?? new Map<string, bigint>();
        const exceeds = (value: bigint, limit: string) => limit !== '0' && value > BigInt(limit);
        const supply = [...balances.values()].reduce((a, b) => a + b, 0n);
        if (!reference!.redemption && exceeds(BigInt(amount), hook.limits!.perIssuance)) refuse('IssuanceLimitExceeded');
        if (exceeds(supply + BigInt(amount), hook.limits!.totalCirculation)) refuse('CirculationLimitExceeded');
        if (exceeds((balances.get(resolve(to)) ?? 0n) + BigInt(amount), hook.limits!.maximumBalance)) refuse('MaximumBalanceExceeded');
        if (reference!.redemption) {
          if (hook.redemptionFundings.has(reference!.eventId!)) refuse('AlreadyFunded');
          hook.redemptionFundings.set(reference!.eventId!, BigInt(amount));
        } else if (reference!.eventId) {
          if (hook.couponFundings.has(reference!.eventId)) refuse('AlreadyFunded');
          hook.couponFundings.set(reference!.eventId, { treasury: resolve(to), amount: BigInt(amount), reserved: BigInt(amount), commitment: '' });
          hook.treasuries.add(resolve(to));
        }
        reference!.status = 'USED';
        ledger.balances.set(noto, balances);
        balances.set(resolve(to), (balances.get(resolve(to)) ?? 0n) + BigInt(amount));
        hook.mirror.set(resolve(to), (hook.mirror.get(resolve(to)) ?? 0n) + BigInt(amount));
        ledger.minters.set(hookAddress, [...(ledger.minters.get(hookAddress) ?? []), resolve(from)]);
        ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [], outputs: [hash(`state/${key}`)] });
        return receipt;
      }),

    // The RD core hook's onTransfer (#82, #83): the sender's own RD, in whole sen, while open, between eligible unfrozen
    // Wallets, within BI's limits. A refusal reverts the whole transfer: nothing moves.
    transferNoto: (key, noto, from, to, amount, data) =>
      write('transferNoto', key, (receipt) => {
        const [, hook] = [...ledger.hooks].find(([, h]) => h.noto === noto) ?? refuse('no hook for this Noto');
        const [sender, recipient, value] = [resolve(from), resolve(to), BigInt(amount)];
        if (!hook.active) refuse('NotActive');
        const balances = ledger.balances.get(noto) ?? new Map<string, bigint>();
        const held = balances.get(sender) ?? 0n;
        if (hook.kind === 'dfabi') {
          // The DFABI core hook's onTransfer (#90), then the public settlement guard's checkTransfer on Besu time (§5.7).
          if (hook.paused) refuse('SeriesPaused');
          if (!hook.marketOpen) refuse('MarketClosed');
          if (!hook.eligible.has(sender) || !hook.eligible.has(recipient)) refuse('NotEligible');
          if (hook.frozen.has(sender) || hook.frozen.has(recipient)) refuse('WalletFrozen');
          if (value === 0n || value % BigInt(hook.denomination!) !== 0n) refuse('NotDenominationMultiple');
          if (held < value) refuse('InsufficientBalance');
          const entry = ledger.registries.get(hook.registry)?.entries.get(hook.instanceId);
          if (!entry) refuse('InstanceNotRegistered');
          if (entry!.status === 'COMPROMISED') refuse('InstanceCompromised');
          const besuNow = Math.floor(Date.now() / 1000);
          const { tradingCutoff, freezeWindowStart, freezeWindowEnd } = entry!.metadata;
          if (tradingCutoff !== 0 && besuNow >= tradingCutoff) refuse('TradingCutoffPassed');
          if (besuNow >= freezeWindowStart && besuNow < freezeWindowEnd) refuse('InsideFreezeWindow');
        } else {
          if (value % 100n !== 0n) refuse('NotWholeSen');
          if (hook.paused) refuse('TokenPaused');
          if (!hook.marketOpen) refuse('MarketClosed');
          if (hook.frozen.has(sender) || hook.frozen.has(recipient)) refuse('WalletFrozen');
          if (!hook.eligible.has(sender) || !hook.eligible.has(recipient)) refuse('NotEligible');
          const exceeds = (v: bigint, limit: string) => limit !== '0' && v > BigInt(limit);
          if (exceeds(value, hook.limits!.perTransfer)) refuse('TransferLimitExceeded');
          if (exceeds((balances.get(recipient) ?? 0n) + value, hook.limits!.maximumBalance)) refuse('MaximumBalanceExceeded');
          // #100: a COUPON transfer consumes its Payment Authorization; a Treasury Wallet pays nothing else.
          const entitlementId = hook.paymentKeys.get(data);
          const a = entitlementId ? hook.authorizations.get(entitlementId)! : undefined;
          if (a) {
            if (a.status === 'CONSUMED') refuse('AuthorizationConsumed');
            const funding = hook.couponFundings.get(a.eventId)!;
            if (funding.treasury !== sender || a.beneficiary !== recipient || a.amount !== value) refuse('AuthorizationMismatch');
          } else if (hook.treasuries.has(sender)) refuse('PaymentNotAuthorized');
          const reserved = [...hook.couponFundings.values()].filter((f) => f.treasury === sender).reduce((sum, f) => sum + f.reserved, 0n) - (a ? value : 0n);
          if (held < value + reserved) refuse(held < value ? 'insufficient funds' : 'ReservedFunds');
          if (held < value + reserved + BigInt(hook.limits!.minimumBalance)) refuse(held < value ? 'insufficient funds' : 'BelowMinimumBalance');
          if (a) {
            a.status = 'CONSUMED';
            hook.couponFundings.get(a.eventId)!.reserved -= value;
          }
        }
        balances.set(sender, held - value);
        balances.set(recipient, (balances.get(recipient) ?? 0n) + value);
        hook.mirror.set(sender, (hook.mirror.get(sender) ?? 0n) - value);
        hook.mirror.set(recipient, (hook.mirror.get(recipient) ?? 0n) + value);
        const nodeOf = (name: string) => name.split('@')[1] ?? script.node;
        const [input, output, change] = [hash(`in/${key}`), hash(`out/${key}`), hash(`change/${key}`)];
        ledger.states.set(input, { noto, owner: sender, amount: held, spent: true, holders: [nodeOf(from), 'bi'] });
        const late = ledger.lateNodes.has(nodeOf(to));
        if (late) ledger.withholdState(output, nodeOf(to));
        ledger.states.set(output, { noto, owner: recipient, amount: value, spent: false, holders: late ? ['bi'] : [nodeOf(to), 'bi'] });
        ledger.states.set(change, { noto, owner: sender, amount: held - value, spent: false, holders: [nodeOf(from), 'bi'] });
        ledger.notoData.set(receipt.transactionHash, data);
        ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [input], outputs: [output, change] });
        return receipt;
      }),

    // The DFABI core hook's onBurn (#94): only bi.custodian burns, its own spendable inventory, in Denomination multiples.
    // The RD core hook's (#95): a Wallet burns its own RD only under a matching proceeds sweep authorization keyed by
    // `data`, consumed with the burn, and never RD reserved for a Coupon Event.
    burnNoto: (key, noto, from, amount, data) =>
      write('burnNoto', key, (receipt) => {
        const hook = [...ledger.hooks.values()].find((h) => h.noto === noto) ?? refuse('no hook for this Noto');
        const [sender, value] = [resolve(from), BigInt(amount)];
        if (hook.kind === 'rd') {
          const auth = hook.sweeps.get(data);
          if (auth?.status !== 'AUTHORIZED' || auth.treasury !== sender || auth.amount !== value) refuse('InvalidAuthorization');
          if (hook.conversionPaused) refuse('ConversionPaused');
          if (hook.paused) refuse('TokenPaused');
          if (!hook.marketOpen) refuse('MarketClosed');
          if (hook.frozen.has(sender)) refuse('WalletFrozen');
          const held = ledger.balances.get(noto)?.get(sender) ?? 0n;
          const reserved = [...hook.couponFundings.values()].filter((f) => f.treasury === sender).reduce((sum, f) => sum + f.reserved, 0n);
          if (held < value + reserved) refuse(held < value ? 'insufficient RD' : 'ReservedFunds');
          auth!.status = 'CONSUMED';
        } else {
          if (sender !== hook.custodian) refuse('Unsupported');
          if (!hook.active) refuse('StatusForbids');
          if (value === 0n || value % BigInt(hook.denomination!) !== 0n) refuse('NotDenominationMultiple');
        }
        const balances = ledger.balances.get(noto) ?? new Map<string, bigint>();
        if ((balances.get(sender) ?? 0n) < value) refuse('InsufficientBalance');
        balances.set(sender, balances.get(sender)! - value);
        hook.mirror.set(sender, (hook.mirror.get(sender) ?? 0n) - value);
        ledger.notoData.set(receipt.transactionHash, data);
        ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [hash(`in/${key}`)], outputs: [] });
        return receipt;
      }),

    async notoBalance(noto, owner) {
      up();
      return String(ledger.balances.get(noto)?.get(resolve(owner)) ?? 0n);
    },

    async notoSupply(noto) {
      up();
      // Canonical supply counts locked coins: an active lock is still its owner's.
      const held = new Map(ledger.balances.get(noto) ?? []);
      for (const lock of ledger.locks.values()) if (lock.active && lock.noto === noto) held.set(lock.owner, (held.get(lock.owner) ?? 0n) + lock.amount);
      const balances = [...held].filter(([, b]) => b > 0n);
      return { total: String(balances.reduce((sum, [, b]) => sum + b, 0n)), balances: Object.fromEntries(balances.map(([o, b]) => [o, String(b)])) };
    },

    async hookMirror(_group, hookAddress, owners) {
      up();
      const hook = hookAt(hookAddress);
      return {
        totalSupply: String([...hook.mirror.values()].reduce((sum, b) => sum + b, 0n)),
        balances: Object.fromEntries(owners.map((o) => [o, String(hook.mirror.get(o) ?? 0n)])),
      };
    },

    async rdHoldings(_group, hookAddress, wallet) {
      up();
      const balances = ledger.balances.get(hookAt(hookAddress).noto!) ?? new Map<string, bigint>();
      return { totalSupply: String([...balances.values()].reduce((a, b) => a + b, 0n)), held: String(balances.get(wallet) ?? 0n) };
    },

    async delegatedLocks(_group, hookAddress) {
      up();
      return [...hookAt(hookAddress).delegated];
    },

    async hookEvents(transactionId) {
      up();
      return ledger.hookEvents.get(transactionId) ?? [];
    },

    renewLease: (key, guard, keeper, validForSeconds) =>
      write('renewLease', key, (receipt) => {
        ledger.leases.set(guard, { validUntil: Math.floor(Date.now() / 1000) + validForSeconds, keeper: resolve(keeper) });
        return receipt;
      }),

    async leaseValidUntil(guard) {
      up();
      return ledger.leases.get(guard)?.validUntil ?? 0;
    },

    async notoTransfers(noto, fromBlock) {
      up();
      return ledger.indexing ? ledger.transfers.filter((t) => t.noto === noto && t.blockNumber >= fromBlock) : [];
    },

    async notoHistory(noto, toBlock) {
      up();
      const history = ledger.coinHistory.get(noto) ?? { events: [], states: {} };
      return { events: history.events.filter((e) => e.blockNumber <= toBlock), states: history.states };
    },

    async notoLockEvents(noto, fromBlock) {
      up();
      return ledger.indexing ? ledger.lockEvents.filter((e) => e.noto === noto && e.blockNumber >= fromBlock) : [];
    },

    async receiptOf(key) {
      up();
      const receipt = ledger.receipts.get(key) as LedgerReceipt | undefined;
      return receipt && { status: 'success', receipt };
    },

    // The Noto lock lifecycle (spec §5.0) and RestrictedAtom (§4.5), with the rules the Recovery Engine depends on.
    lockNoto: (key, noto, owner, amount) =>
      write('lockNoto', key, (receipt) => {
        const hook = [...ledger.hooks.values()].find((h) => h.noto === noto);
        // Both core hooks (#87, #93): a lock starts a new settlement, so only an eligible Wallet locks.
        if (hook && !hook.eligible.has(resolve(owner))) refuse('NotEligible');
        // The DFABI core hook (#97): a bank's DvP leg needs the Series' market open; the custodian's Primary Award leg does not.
        if (hook?.kind === 'dfabi' && resolve(owner) !== hook.custodian && !hook.marketOpen) refuse('MarketClosed');
        const balances = ledger.balances.get(noto) ?? new Map<string, bigint>();
        if ((balances.get(resolve(owner)) ?? 0n) < BigInt(amount)) refuse('insufficient funds');
        balances.set(resolve(owner), balances.get(resolve(owner))! - BigInt(amount));
        const lockId = hash(`lock/${key}`);
        ledger.locks.set(lockId, { noto, owner: resolve(owner), amount: BigInt(amount), spender: ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`), active: true });
        return { lockId, receipt };
      }),

    // RD Redemption (#84): the RD core hook's onCreateBurnLock, when the Noto has one: a new conversion, so not while
    // conversions are paused, open, within the per-redemption and minimum balance limits.
    createBurnLock: (key, noto, owner, amount) =>
      write('createBurnLock', key, (receipt) => {
        const balances = ledger.balances.get(noto) ?? new Map<string, bigint>();
        const held = balances.get(resolve(owner)) ?? 0n;
        const dfabi = [...ledger.hooks.values()].find((h) => h.kind === 'dfabi' && h.noto === noto);
        if (dfabi) {
          // The DFABI core hook (#101): the holder's own Redemption burn-lock, once the Series is TRADING_CLOSED or MATURED.
          if (dfabi.status !== 'TRADING_CLOSED' && dfabi.status !== 'MATURED') refuse('StatusForbids');
          if (dfabi.paused) refuse('SeriesPaused');
          if (dfabi.frozen.has(resolve(owner))) refuse('WalletFrozen');
          if (BigInt(amount) === 0n || BigInt(amount) % BigInt(dfabi.denomination!) !== 0n) refuse('NotDenominationMultiple');
        }
        const hook = rdHookOf(noto);
        if (hook) {
          if (!hook.active) refuse('NotActive');
          if (BigInt(amount) % 100n !== 0n) refuse('NotWholeSen');
          if (hook.conversionPaused) refuse('ConversionPaused');
          if (hook.paused) refuse('TokenPaused');
          if (!hook.marketOpen) refuse('MarketClosed');
          if (hook.frozen.has(resolve(owner))) refuse('WalletFrozen');
          if (hook.limits!.perRedemption !== '0' && BigInt(amount) > BigInt(hook.limits!.perRedemption)) refuse('RedemptionLimitExceeded');
          if (hook.limits!.minimumBalance !== '0' && held < BigInt(amount) + BigInt(hook.limits!.minimumBalance)) refuse('BelowMinimumBalance');
        }
        if (held < BigInt(amount)) refuse('insufficient funds');
        balances.set(resolve(owner), held - BigInt(amount));
        const lockId = hash(`lock/${key}`);
        ledger.locks.set(lockId, { noto, owner: resolve(owner), amount: BigInt(amount), spender: notaryOf(noto), recipients: [], active: true, burn: true });
        return { noto, lockId, spendCall: lockCall('spend', lockId), cancelCall: lockCall('cancel', lockId), receipt };
      }),

    prepareUnlock: (key, noto, owner, lockId, recipients, data = '0x') =>
      write('prepareUnlock', key, (receipt) => {
        const lock = ledger.locks.get(lockId);
        if (!lock?.active || lock.noto !== noto) refuse('LockNotActive');
        if (lock!.owner !== resolve(owner)) refuse('NotLockOwner');
        if (lock!.spender !== (ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`))) refuse('LockDelegated');
        if (recipients.reduce((sum, r) => sum + BigInt(r.amount), 0n) !== lock!.amount) refuse('AmountMismatch');
        const hook = [...ledger.hooks.values()].find((h) => h.noto === noto);
        const toOwner = recipients.every((r) => resolve(r.to) === lock!.owner);
        if (lock!.burn && hook && !toOwner) refuse(hook.kind === 'rd' ? 'InvalidDelegate' : 'InvalidRecipient');
        if (hook && !toOwner && [lock!.owner, ...recipients.map((r) => resolve(r.to))].some((a) => !hook.eligible.has(a))) refuse('NotEligible');
        if (hook?.kind === 'rd' && lock!.owner === hook.treasury && !toOwner) {
          // The RD core hook (#101): the Treasury lock pays exactly one beneficiary, reserving the REDEMPTION authorization `data` names.
          const authorization = hook.authorizations!.get(data);
          if (lock!.authorization || !authorization || !['AUTHORIZED', 'RELEASED'].includes(authorization.status) || authorization.paymentType !== 1) refuse('InvalidAuthorization');
          if (recipients.length !== 1 || resolve(recipients[0]!.to) !== authorization!.beneficiary || BigInt(recipients[0]!.amount) !== authorization!.amount) refuse('InvalidAuthorization');
          Object.assign(authorization!, { status: 'RESERVED', lockId });
          lock!.authorization = data;
        }
        lock!.burn = false;
        lock!.recipients = recipients.map((r) => ({ to: resolve(r.to), amount: BigInt(r.amount) }));
        // Each recipient's output is prepared on its own node (and the notary's), unconfirmed until the spend.
        lock!.outputs = recipients.map((r, i) => {
          const id = hash(`out/${key}/${i}`);
          ledger.states.set(id, { noto, owner: resolve(r.to), amount: BigInt(r.amount), spent: false, confirmed: false, holders: [r.to.split('@')[1] ?? script.node, 'bi'] });
          return id;
        });
        return { noto, lockId, spendCall: lockCall('spend', lockId), cancelCall: lockCall('cancel', lockId), spendOutputs: lock!.outputs, receipt };
      }),

    delegateLock: (key, noto, owner, lockId, delegate) =>
      write('delegateLock', key, (receipt) => {
        const lock = ledger.locks.get(lockId);
        if (!lock?.active || lock.noto !== noto) refuse('LockNotActive');
        if (lock!.owner !== resolve(owner)) refuse('NotLockOwner');
        if (!lock!.recipients) refuse('LockNotPrepared');
        if (lock!.spender !== (ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`))) refuse('LockDelegated');
        // The RD core hook (#84): a burn-lock goes to bi.rd.redemption only, and nothing else does; back to the owner is recovery.
        const hook = rdHookOf(noto);
        const to = delegate.toLowerCase();
        if (hook && to !== lock!.owner && !!lock!.burn !== (to === hook.redemptionDelegate)) refuse('InvalidDelegate');
        // Every core hook (checkpoint 2): the owner delegates to itself only a lock prepared back to it (spec §9.4).
        const prepared = lock!.recipients ?? [];
        const returning = prepared.length === 1 && prepared[0]!.to === lock!.owner && prepared[0]!.amount === lock!.amount;
        if (to === lock!.owner && !returning) refuse('NotRecovery');
        lock!.spender = to;
        return receipt;
      }),

    spendLock: (key, delegate, _noto, call) =>
      write('spendLock', key, (receipt) => {
        const [how, lockId] = toUtf8String(call).split(':') as ['spend' | 'cancel', string];
        const lock = ledger.locks.get(lockId);
        if (!lock?.active) refuse('LockNotActive');
        if (lock!.spender !== resolve(delegate)) refuse('NotLockSpender');
        if (lock!.burn && how === 'spend' && ledger.burnsRevert) refuse('burn refused (scripted)');
        ledger.unlock(lockId, how);
        ledger.lockEvents.push({ noto: lock!.noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, lockId, spender: lock!.spender, outcome: how === 'spend' ? 'spent' : 'cancelled' });
        return receipt;
      }),

    async notoLock(_noto, lockId) {
      up();
      const lock = ledger.locks.get(lockId);
      return lock?.active ? { active: true, spender: lock.spender, prepared: !!lock.recipients } : { active: false };
    },

    // Only the transfer states this node holds; a lock test's states stay S3 only.
    async notoStates(noto, ids) {
      up();
      return ids.flatMap((id) => {
        const s = ledger.states.get(id);
        if (!s || s.noto !== noto || !s.holders.includes(script.node)) return [];
        return [{ id, owner: s.owner, amount: String(s.amount), confirmed: s.confirmed ?? true, spent: s.spent }];
      });
    },

    createAtom: (key, factory, _from, settlement, legs, executors, cancellers) =>
      write('createAtom', key, (receipt) => {
        const atom = address(`atom/${key}`);
        ledger.atoms.set(atom, {
          status: 'PENDING',
          legs: legs.map((l) => ({ noto: l.noto, lockId: l.lockId, call: l.spendCall, outputs: l.spendOutputs })),
          releases: legs.map((l) => ({ noto: l.noto, lockId: l.lockId, call: l.cancelCall })),
          executors: executors.map((e) => e.toLowerCase()),
          cancellers: cancellers.map((c) => c.toLowerCase()),
        });
        ledger.atomSettlements.set(atom, { ...settlement, createdAt: receipt.blockNumber });
        ledger.atomDeployments.set(receipt.transactionHash, { factory: factory.toLowerCase(), atom });
        ledger.code.set(atom, restrictedAtomCodeHash(atomView(atom).commitment));
        return { atom, receipt };
      }),

    async atomsDeployed(factory, transactionHash) {
      up();
      const deployed = ledger.atomDeployments.get(transactionHash);
      return deployed && deployed.factory === factory.toLowerCase() ? [deployed.atom] : [];
    },

    async atom(addressOf) {
      up();
      return atomView(addressOf);
    },

    executeAtom: (key, atomAddress, executor) =>
      write('executeAtom', key, (receipt) => {
        const atom = ledger.atoms.get(atomAddress) ?? refuse('no atom');
        if (atom.status !== 'PENDING') refuse('AtomNotPending');
        if (!atom.executors.includes(resolve(executor))) refuse('NotExecutor');
        // The settlement guard, operation 0: no execution at or past the deadline (Besu time).
        const deadline = ledger.atomSettlements.get(atomAddress)?.deadline;
        if (deadline && ledger.now() / 1000 >= deadline) refuse('DeadlinePassed');
        // A Redemption atom's guard (spec §4.6, T23) also needs t_maturity ≤ t_exec, from AssetRegistry.
        const settlement = ledger.atomSettlements.get(atomAddress);
        if (settlement?.kind === 'REDEMPTION') {
          const series = [...ledger.hooks.values()].find((h) => h.instanceId.toLowerCase() === settlement.seriesInstance.toLowerCase());
          const entry = series && ledger.registries.get(series.registry)?.entries.get(series.instanceId);
          if (!entry?.metadata.maturityDate || ledger.now() / 1000 < entry.metadata.maturityDate) refuse('NotMatured');
        }
        if (atom.legs.some((l) => ledger.locks.get(l.lockId)?.spender !== atomAddress || !ledger.locks.get(l.lockId)?.active)) refuse('NotLockSpender');
        // A secondary atom's guard (spec §4.6, #97) also refuses past the Series' trading cutoff and inside a freeze window.
        if (settlement?.kind === 'SECONDARY') {
          const besuNow = ledger.now() / 1000;
          const entry = [...ledger.registries.values()].flatMap((r) => [...r.entries]).find(([id]) => id.toLowerCase() === settlement.seriesInstance.toLowerCase())?.[1];
          if (entry) {
            const { tradingCutoff, freezeWindowStart, freezeWindowEnd } = entry.metadata;
            if (tradingCutoff !== 0 && besuNow >= tradingCutoff) refuse('TradingCutoffPassed');
            if (freezeWindowStart !== 0 && besuNow >= freezeWindowStart && besuNow < freezeWindowEnd) refuse('InsideFreezeWindow');
          }
        }
        for (const l of atom.legs) ledger.unlock(l.lockId, 'spend');
        atom.status = 'EXECUTED';
        return receipt;
      }),

    cancelAtom: (key, atomAddress, canceller) =>
      write('cancelAtom', key, (receipt) => {
        const atom = ledger.atoms.get(atomAddress) ?? refuse('no atom');
        if (atom.status !== 'PENDING') refuse('AtomNotPending');
        if (!atom.cancellers.includes(resolve(canceller))) refuse('NotCanceller');
        atom.status = 'CANCELLED';
        atom.releases.forEach((_r, i) => release(atomAddress, i));
        return receipt;
      }),

    retryRelease: (key, atomAddress, canceller, index) =>
      write('retryRelease', key, (receipt) => {
        const atom = ledger.atoms.get(atomAddress) ?? refuse('no atom');
        if (atom.status !== 'CANCELLED') refuse('AtomNotCancelled');
        if (!atom.cancellers.includes(resolve(canceller))) refuse('NotCanceller');
        release(atomAddress, index);
        return receipt;
      }),
  };
}

/** Deploys an `AssetRegistry` on the scripted ledger, as the S3 helper does on the devnet; returns its address. */
export function deployScriptedRegistry(script: PaladinScript, ledger: ScriptedLedger, registrar: string): string {
  const registry = address(`registry/${ledger.registries.size}`);
  ledger.registries.set(registry, { registrar: ledger.addressOf(script.node, registrar), entries: new Map(), latest: new Map(), registered: [] });
  return registry;
}
