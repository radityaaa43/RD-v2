import { createHash } from 'node:crypto';
import { AbiCoder, dataSlice, hexlify, Interface, keccak256, toUtf8Bytes, toUtf8String } from 'ethers';
import { atomCommitment, restrictedAtomCodeHash } from '../src/atoms.ts';
import { entitlementBatchCommitment, paymentKey, type Entitlement } from '../src/commitments.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { debitRank, rdDigests, type AcceptanceTerms, type DebitTerms } from '../src/rd-terms.ts';
import { limitTypes, type RdLimits } from '../src/rd-policy.ts';
import {
  cashflowKinds,
  hookModules,
  lockPurposes,
  par,
  rdKinds,
  type Atom,
  type AtomSettlement,
  type AuthorizationStatus,
  type HookGroup,
  type HookModule,
  type LedgerReceipt,
  type NodeHealth,
  type NotoHistory,
  type NotoLockEvent,
  type NotoTransfer,
  type PaladinAdapter,
  type Registration,
  type RegistryEntry,
  type RegistryMetadata,
  type RegistryStatus,
  type TransactionState,
} from '../src/paladin.ts';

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

interface Award {
  terms: { trancheReference: string; winner: string; payer: string; nominal: string; cash: string; salt: string; deadline: number };
  state: 'PROPOSED' | 'APPROVED' | 'LOCKED' | 'ISSUED' | 'DEAD';
}

interface Hook {
  kind: 'rd' | 'dfabi';
  group: HookGroup;
  /** The address behind each role, by the argument that named it; none of them ever holds the asset. */
  keys: Record<string, string>;
  registry: string;
  instanceId: string;
  noto?: string;
  policyVersion?: number;
  /** The address of the module installed in each slot (`ledger.modules`). */
  installed: Map<HookModule, string>;
  /** RD policy (#83): BI's limits, raw units, '0' not active; the flags; frozen Wallet addresses. `paused`, `marketOpen`,
   *  `frozen`, `suspended` and `eligible` are also the Series' (its hook's and its module's). */
  limits?: RdLimits;
  paused: boolean;
  marketOpen: boolean;
  conversionPaused: boolean;
  frozen: Set<string>;
  /** Wallet addresses that start nothing new. */
  suspended: Set<string>;
  /** Wallet addresses eligible to send, lock and receive. */
  eligible: Set<string>;
  /** RD: every Wallet that was ever eligible, the only ones an event may pay. */
  registered: Set<string>;
  /** RD: the Wallets of BI no holding limit counts for. */
  biWallets: Set<string>;
  /** The module proposed for each slot, one at a time. */
  proposals: Map<string, { module: string; notBefore: number; confirmed: boolean }>;
  active: boolean;
  /** Conversion References by the commitment a mint or a sweep burn carries as its data. */
  references: Map<string, { kind: string; wallet: string; amount: string; rtgsConfirmation: string; eventId: string; status: 'REGISTERED' | 'USED' | 'VOIDED' }>;
  /** The hook's mirror, moved only by its own callbacks; Noto balances on the ledger stay canonical. */
  mirror: Map<string, bigint>;
  /** Lock ids the mirror holds as delegated (spec §9.6); tests script them. */
  delegated: string[];
  /** DFABI only: the configuration fixed at deployment, the raw Denomination as a decimal string. */
  rdInstance?: string;
  denomination?: string;
  /** DFABI only: the lifecycle status in the hook's private state (spec §5.11). */
  status?: RegistryStatus;
  /** DFABI only: the Awards by id, the one reason a unit comes into being (ADR-0026). */
  awards: Map<string, Award>;
  /** DFABI only: units of a Wallet set aside for a redemption: still its own, but it moves none of them. */
  setAside: Map<string, bigint>;
}

/** A module of a hook group: the RD modules' state and the Cashflow Module's side by side, each used by its own kind. */
interface Module {
  name: HookModule;
  /** RD policy: the Wallets it was deployed with, and what it said when another took over from it. */
  wallets: string[];
  replaced?: PolicyState;
  group: HookGroup;
  hook: string;
  treasury: string;
  /** Cashflow Module: what each Tranche may issue, what its Awards took of it and what was issued. */
  tranches: Map<string, { cap: bigint; used: bigint; issued: bigint }>;
  /** Cashflow Module: the RD Wallet each holder is paid in. */
  payees: Map<string, string>;
  /** Cashflow Module: each registered event with its Entitlements, and for a redemption the holdings it redeems. */
  events: Map<string, { kind: number; checkpoint: number; termsReference: string; batchVersion: number; commitment: string; entitlements: Entitlement[]; holdings: Map<string, { entitlementId: string; nominal: bigint }>; paid: Set<string> }>;
  /** RD servicing: each event's funding, reserved in the Treasury Wallet until paid; its authorizations' commitment. */
  fundings: Map<string, { kind: string; wallet: string; amount: bigint; reserved: bigint; commitment: string }>;
  /** RD servicing: single-use Payment Authorizations by Entitlement id; a lock reserves one while it lasts. */
  authorizations: Map<string, { eventId: string; beneficiary: string; amount: bigint; status: AuthorizationStatus; lockId: string }>;
  /** RD servicing: the Entitlement each payment key stands for. */
  paymentKeys: Map<string, string>;
  /** RD obligations: the payment queue, and what each payee agreed to have on its way to it. */
  queue: Queue;
}

interface Queue {
  reached: number;
  sequence: number;
  entries: Map<string, { terms: DebitTerms; state: 'WAITING' | 'SETTLED' | 'CANCELLED' | 'REJECTED'; sequence: number; orderChanges: number }>;
  acceptances: Map<string, { terms: AcceptanceTerms; lockId: string; withdrawn: boolean }>;
}
/** The scripted signature: by this address, over this digest; its s in the lower half of the curve, as a real one's. */
export const scriptedSignature = (signer: string, digest: string) => `${hash(`r/${signer.toLowerCase()}/${digest}`)}0${hash(`s/${digest}`).slice(3)}1b`;

/** What a policy module of RD keeps; the scripted hook holds it for the module in use. */
const policyState = ['policyVersion', 'paused', 'conversionPaused', 'marketOpen', 'limits', 'frozen', 'suspended', 'eligible', 'registered', 'biWallets'] as const;
type PolicyState = Pick<Hook, (typeof policyState)[number]>;

interface Registry {
  registrar: string;
  /** The second key: declares an instance COMPROMISED, and retires it. */
  approver: string;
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
      /** RD: what the lock is for, and the fingerprint of the units it pays for (AwardPayments). */
      kind?: string;
      fingerprint?: string;
      /** DFABI: the Award a mint-lock issues; its units exist only once it is spent. */
      award?: string;
    }
  >();
  /** AwardPayments on Besu: the RD lock recorded for each payment fingerprint, by RD instance and fingerprint. */
  readonly payments = new Map<string, string>();
  /** Each lock's end on Besu (LockSpent, LockCancelled). While `indexing` is false, none is in a confirmed block a node indexed. */
  readonly lockEvents: NotoLockEvent[] = [];
  /** While set, the `handleDelegateUnlock` callback of a burn fails (T13-B): the burn is final, the hook's mirror keeps it. */
  callbacksFail = false;
  /** While set, a delegate's burn of a burn-lock reverts: the burn cannot land, the lock stays. */
  burnsRevert = false;
  /** Modules that refuse to take over from the one in use. */
  readonly refusedModules = new Set<string>();
  /** Queue modules that take over nothing. */
  readonly lostQueues = new Set<string>();
  /** Modules that take over with another policy version than the one in use has. */
  readonly misversionedModules = new Set<string>();
  /** The next this many reads of a policy module's state are wrong. */
  misreads = 0;
  /** While set, the lease guard reverts an RD mint (spec §9.6): BI's backend did not renew the lease. */
  leaseLapsed = false;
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

  /** Makes a bank a holder that is paid: its RD Settlement Wallet is known to the RD module and to the Series'. */
  payable(rdHook: string, seriesHook: string, organizationId: string) {
    const wallet = this.addressOf(organizationId, `${organizationId}.rd.settlement`);
    this.hooks.get(rdHook)!.registered.add(wallet);
    this.moduleOf(this.hooks.get(seriesHook)!, 'CashflowModule')!.payees.set(this.addressOf(organizationId, `${organizationId}.dfabi.holding`), wallet);
  }

  /** The module a hook holds in a slot now. */
  moduleOf(hook: Hook, name: HookModule) {
    return this.modules.get(hook.installed.get(name) ?? '') ?? undefined;
  }

  /** What an owner holds on a Noto, locked or not; a mint-lock holds nothing yet. */
  held(noto: string, owner: string) {
    let held = this.balances.get(noto)?.get(owner) ?? 0n;
    for (const lock of this.locks.values()) if (lock.active && !lock.award && lock.noto === noto && lock.owner === owner) held += lock.amount;
    return held;
  }

  /** Spends (pays the prepared recipients) or cancels (returns to the owner) an active lock. */
  unlock(lockId: string, how: 'spend' | 'cancel') {
    const lock = this.locks.get(lockId)!;
    lock.active = false;
    // A spend confirms the outputs prepared for its recipients.
    if (how === 'spend') for (const id of lock.outputs ?? []) this.states.get(id)!.confirmed = true;
    const back = lock.award ? [] : [{ to: lock.owner, amount: lock.amount }]; // a cancelled mint-lock gives nobody anything
    for (const { to, amount } of how === 'spend' ? lock.recipients! : back) this.fund(lock.noto, to, amount);
    // The hook's handleDelegateUnlock, unless the callback fails: a burn drops the mirror by what nobody received, and a
    // Treasury lock's Payment Authorization is consumed by the payment or released by the return.
    const hook = [...this.hooks.values()].find((h) => h.noto === lock.noto);
    if (!hook || this.callbacksFail) return;
    if (how === 'spend') {
      if (!lock.award) hook.mirror.set(lock.owner, (hook.mirror.get(lock.owner) ?? 0n) - lock.amount);
      for (const { to, amount } of lock.recipients!) hook.mirror.set(to, (hook.mirror.get(to) ?? 0n) + amount);
    }
    if (lock.award) {
      const award = hook.awards.get(lock.award)!;
      award.state = how === 'spend' ? 'ISSUED' : 'APPROVED';
      const tranche = this.moduleOf(hook, 'CashflowModule')!.tranches.get(award.terms.trancheReference)!;
      if (how === 'spend') tranche.issued += lock.amount;
      else tranche.used -= lock.amount;
    }
    const servicing = lock.authorization ? this.moduleOf(hook, 'RdServicing')! : undefined;
    if (servicing) {
      const authorization = servicing.authorizations.get(lock.authorization!)!;
      const paid = how === 'spend' && lock.recipients!.some((r) => r.to !== lock.owner);
      Object.assign(authorization, { status: paid ? 'CONSUMED' : 'RELEASED', lockId: zero });
      if (!paid) servicing.fundings.get(authorization.eventId)!.reserved += authorization.amount;
    }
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
const noMetadata: RegistryMetadata = { tradingCutoff: 0, maturityDate: 0, freezeWindowStart: 0, freezeWindowEnd: 0, suspended: false };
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
const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** AwardPayments.awardFingerprint: one payment, for one thing. */
const fingerprint = (payer: string, payee: string, amount: bigint, noto: string, id: string, salt: string) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint256', 'address', 'bytes32', 'bytes32'], [payer, payee, amount, noto, id, salt]));
const awardTerms = (t: Award['terms']) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'address', 'address', 'uint256', 'uint256', 'bytes32', 'uint64'], [t.trancheReference, t.winner, t.payer, t.nominal, t.cash, t.salt, t.deadline]));
/** BI's limits back from RdPolicy's five, in its order. */
const limitsOf = ([circulation, issuance, redemption, holding, transfer]: { min: string; max: string }[]): RdLimits => ({
  totalCirculation: circulation!.max,
  perIssuance: issuance!.max,
  perRedemption: redemption!.max,
  perTransfer: transfer!.max,
  maximumBalance: holding!.max,
  minimumBalance: holding!.min,
});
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


  /** The core hook of a Noto, if it has one; S1 lock tests may use a Noto without a hook. */
  const hookOf = (noto: string) => [...ledger.hooks.values()].find((h) => h.noto === noto);
  const moduleOf = (hook: Hook, name: HookModule) => ledger.moduleOf(hook, name) ?? refuse('no module');
  const only = (hook: Hook, from: string, role: string) => {
    if (resolve(from) !== hook.keys[role]) refuse('Unauthorized');
  };
  const besuNow = () => ledger.now() / 1000;
  const balance = (noto: string, owner: string) => ledger.balances.get(noto)?.get(owner) ?? 0n;

  /** SettlementDeadlineGuard: an instance that is live in its registry and, for anything new, not suspended. */
  function inService(instanceId: string, live = false) {
    const entry = [...ledger.registries.values()].flatMap((r) => [...r.entries]).find(([id]) => sameHex(id, instanceId))?.[1] ?? refuse('InstanceNotRegistered');
    if (entry.status === 'COMPROMISED') refuse('InstanceCompromised');
    if (entry.status === 'RETIRED') refuse('InstanceRetired');
    if (!live && entry.metadata.suspended) refuse('InstanceSuspended');
    return entry.metadata;
  }
  function beforeCutoff({ tradingCutoff }: RegistryMetadata) {
    if (tradingCutoff !== 0 && besuNow() >= tradingCutoff) refuse('TradingCutoffPassed');
  }
  function checkMint(hook: Hook, deadline: number) {
    beforeCutoff(inService(hook.instanceId));
    if (besuNow() >= deadline) refuse('DeadlinePassed');
  }

  /** RdPolicy.check: the flags, eligibility and limits of one RD movement, after it. */
  function rdPolicy(hook: Hook, kind: string, m: { from?: string; to?: string; total: bigint; supplyAfter?: bigint; fromAfter?: bigint; toAfter?: bigint }) {
    const [issuance, transfer, dvp, coupon] = [kind === rdKinds.ISSUANCE, kind === 'TRANSFER', kind === 'DVP_CASH' || kind === rdKinds.AWARD_PAYMENT, kind === rdKinds.COUPON];
    const redemption = kind === 'REDEMPTION';
    if (hook.paused) refuse('TokenPaused');
    if ((issuance || redemption || transfer || dvp) && !hook.marketOpen) refuse('MarketClosed');
    for (const wallet of [m.from, m.to]) if (wallet && !hook.registered.has(wallet)) refuse(`NotRegistered(${wallet})`);
    for (const wallet of [m.from, m.to]) if (wallet && hook.frozen.has(wallet)) refuse(`WalletFrozen(${wallet})`);
    if ((transfer || dvp) && !hook.eligible.has(m.from!)) refuse(`NotEligible(${m.from})`);
    if ((issuance || transfer || dvp || coupon) && !hook.eligible.has(m.to!)) refuse(`NotEligible(${m.to})`);
    if ((issuance || redemption || transfer || dvp) && hook.suspended.has(m.from ?? m.to!)) refuse('WalletSuspended');
    const l = hook.limits!;
    const types = ['CIRCULATION', 'ISSUANCE', 'REDEMPTION', 'HOLDING', 'TRANSFER'];
    const max = (type: string, limit: string, value: bigint) => limit !== '0' && value > BigInt(limit) && refuse(`AboveMaximum(${types.indexOf(type)})`);
    const min = (type: string, limit: string, value: bigint) => limit !== '0' && value < BigInt(limit) && refuse(`BelowMinimum(${types.indexOf(type)})`);
    if ((!m.from || !m.to) && hook.conversionPaused) refuse('ConversionPaused');
    if (!m.from) max('CIRCULATION', l.totalCirculation, m.supplyAfter!);
    if (transfer && (hook.biWallets.has(m.from!) || hook.biWallets.has(m.to!))) return;
    if (issuance) max('ISSUANCE', l.perIssuance, m.total);
    if (redemption) max('REDEMPTION', l.perRedemption, m.total);
    if (transfer) max('TRANSFER', l.perTransfer, m.total);
    if ((redemption || transfer || dvp) && !hook.biWallets.has(m.from!)) min('HOLDING', l.minimumBalance, m.fromAfter!);
    if ((issuance || transfer || dvp) && !hook.biWallets.has(m.to!)) max('HOLDING', l.maximumBalance, m.toAfter!);
  }
  const reservedOf = (hook: Hook, wallet: string) => [...moduleOf(hook, 'RdServicing').fundings.values()].filter((f) => f.wallet === wallet).reduce((sum, f) => sum + f.reserved, 0n);
  /** What an RD Wallet may still move once `amount` is gone, `released` of it reserved until now. */
  function spendable(hook: Hook, wallet: string, amount: bigint, released = 0n) {
    const held = balance(hook.noto!, wallet);
    if (held < amount) refuse('insufficient funds');
    const left = held - amount - (reservedOf(hook, wallet) - released);
    if (left < 0n) refuse('ReservedFunds');
    return left;
  }
  /** RdServicing.authorizePayment: the Payment Authorization a debit names, or none; the Treasury Wallet pays nothing without one. */
  function payment(hook: Hook, from: string, to: string[], amount: bigint, data: string) {
    const servicing = moduleOf(hook, 'RdServicing');
    const length = (data.length - 2) / 2;
    const id = length === 32 || length === 128 ? servicing.paymentKeys.get(dataSlice(data, 0, 32)) : undefined;
    if (!id) return from === servicing.treasury ? refuse('PaymentNotAuthorized') : undefined;
    const authorization = servicing.authorizations.get(id)!;
    if (authorization.status !== 'AUTHORIZED' && authorization.status !== 'RELEASED') refuse('PaymentNotAuthorized');
    const funding = servicing.fundings.get(authorization.eventId)!;
    if (funding.wallet !== from || to.length !== 1 || to[0] !== authorization.beneficiary || amount !== authorization.amount) refuse('AuthorizationMismatch');
    return { id, authorization, funding };
  }
  /** RdObligation: the entries of a payer that go before `rank` and hold it up at `time`. */
  const queueOf = (hook: Hook) => moduleOf(hook, 'RdObligation').queue;
  const digestsOf = (hook: Hook) => rdDigests(hook.noto!, 1337);
  const payeeTakes = (hook: Hook, t: DebitTerms) => {
    const max = hook.limits!.maximumBalance;
    if (hook.frozen.has(t.payee) || !hook.eligible.has(t.payee)) return false;
    return max === '0' || ledger.held(hook.noto!, t.payee) + BigInt(t.amount) <= BigInt(max);
  };
  const ahead = (hook: Hook, payer: string, rank: number, sequence: number, time: number, ofOwn?: string) =>
    [...queueOf(hook).entries].filter(([id, e]) => {
      const own = debitRank(e.terms.urgent, e.terms.priority);
      return e.state === 'WAITING' && e.terms.payer === payer && id !== ofOwn && e.terms.expiry > time && (own < rank || (own === rank && e.sequence < sequence)) && payeeTakes(hook, e.terms);
    });
  const signedBy = (signer: string, digest: string, signature: string) => {
    if (signature !== scriptedSignature(signer, digest)) refuse('InvalidSignature');
  };
  const reach = (queue: Queue, time: number) => {
    if (time <= queue.reached) return;
    if (besuNow() < time) refuse('NotYetValid');
    queue.reached = time;
  };
  /** The BI operator's writes to the payment queue. */
  function queueWrite(hook: Hook, method: string, args: unknown[]) {
    const queue = queueOf(hook);
    const entry = (id: string) => {
      const e = queue.entries.get(id);
      return e?.state === 'WAITING' ? e : refuse('NotWaiting');
    };
    if (method === 'submitDebit') {
      const [terms, signature] = args as [DebitTerms, string];
      const id = digestsOf(hook).debit(terms);
      if (!hook.registered.has(terms.payer) || !hook.registered.has(terms.payee) || terms.payer === terms.payee) refuse('InvalidTerms');
      signedBy(terms.payer, id, signature);
      if (queue.entries.has(id)) refuse('AlreadySubmitted');
      if (hook.limits!.perTransfer !== '0' && BigInt(terms.amount) > BigInt(hook.limits!.perTransfer)) refuse('OutsideTransferLimit');
      queue.entries.set(id, { terms: { ...terms }, state: 'WAITING', sequence: ++queue.sequence, orderChanges: 0 });
    } else if (method === 'reorderDebit') {
      const [id, urgent, priority, signature] = args as [string, boolean, number, string];
      const e = entry(id);
      if (e.terms.urgent && !urgent) refuse('InvalidTerms');
      signedBy(e.terms.payer, digestsOf(hook).order(id, urgent, priority, e.orderChanges + 1), signature);
      e.orderChanges++;
      Object.assign(e.terms, { urgent, priority });
    } else if (method === 'cancelDebit') {
      const [id, signature] = args as [string, string];
      const e = entry(id);
      signedBy(e.terms.payer, digestsOf(hook).cancellation(id), signature);
      e.state = 'CANCELLED';
    } else if (method === 'rejectDebits') {
      const [time, ids] = args as [number, string[]];
      reach(queue, time);
      for (const id of ids) {
        const e = entry(id);
        if (e.terms.expiry > queue.reached) refuse('NotEnded');
        e.state = 'REJECTED';
      }
    } else {
      const [id, signature] = args as [string, string];
      const a = queue.acceptances.get(id) ?? refuse('InvalidSignature');
      signedBy(a.terms.payee.toLowerCase(), digestsOf(hook).withdrawal(id), signature);
      const lock = ledger.locks.get(a.lockId);
      if (a.withdrawn || !lock?.active || lock.spender !== notaryOf(lock.noto)) refuse('NotWaiting');
      reach(queue, a.terms.deadline);
      a.withdrawn = true;
    }
  }
  /** A DvP lock's data: the payee's acceptance, used once, before its deadline. */
  function accept(hook: Hook, payer: string, payee: string, amount: bigint, data: string) {
    if (data === '0x') refuse('NotAccepted');
    const [deadline, nonce, r_, s_, v] = AbiCoder.defaultAbiCoder().decode(['uint64', 'bytes32', 'bytes32', 'bytes32', 'uint8'], data) as unknown as [bigint, string, string, string, bigint];
    const terms: AcceptanceTerms = { payer, payee, amount: String(amount), deadline: Number(deadline), nonce };
    const id = digestsOf(hook).acceptance(terms);
    signedBy(payee, id, `${r_}${s_.slice(2)}${v.toString(16)}`);
    if (queueOf(hook).acceptances.has(id)) refuse('AlreadyUsed');
    if (besuNow() >= terms.deadline) refuse('Expired');
    return (lockId: string) => queueOf(hook).acceptances.set(id, { terms, lockId, withdrawn: false });
  }
  const isIdentity = (hook: Hook, account: string) => Object.values(hook.keys).includes(account);
  function rdRecipients(hook: Hook, from: string, recipients: { to: string; amount: bigint }[]) {
    if (!recipients.length) refuse('InvalidRecipient');
    for (const r of recipients) {
      if (r.to === from || isIdentity(hook, r.to)) refuse('InvalidRecipient');
      if (r.amount === 0n || r.amount % 100n !== 0n) refuse('NotWholeSen');
    }
  }
  /** DfabiCoreHook._checkTrade: what a holder may do with its own units, then the balance it has free. */
  function dfabiTrade(hook: Hook, from: string, recipients: { to: string; amount: bigint }[], data: string) {
    if (hook.status !== 'ACTIVE') refuse('StatusForbids');
    if (hook.paused) refuse('SeriesPaused');
    if (!hook.marketOpen) refuse('MarketClosed');
    for (const wallet of [from, ...recipients.map((r) => r.to)]) {
      if (!hook.eligible.has(wallet)) refuse('NotEligible');
      if (hook.frozen.has(wallet)) refuse('WalletFrozen');
    }
    for (const r of recipients) {
      if (r.to === from || isIdentity(hook, r.to)) refuse('InvalidRecipient');
      if (r.amount === 0n || r.amount % BigInt(hook.denomination!) !== 0n) refuse('NotDenominationMultiple');
    }
    if (data !== undefined && data.length < 66) refuse('UnknownPurpose');
    if (hook.suspended.has(from)) refuse('WalletSuspended');
    if (balance(hook.noto!, from) - (hook.setAside.get(from) ?? 0n) < recipients.reduce((sum, r) => sum + r.amount, 0n)) refuse('InsufficientBalance');
  }
  /** AwardPayments.requirePaid: the atom holds, and spends, the RD lock recorded for this payment. */
  function requirePaid(hook: Hook, atom: string, payer: string, payee: string, amount: bigint, id: string, salt: string) {
    const lockId = ledger.payments.get(`${hook.rdInstance!.toLowerCase()}/${fingerprint(payer, payee, amount, hook.noto!, id, salt)}`);
    const lock = lockId && ledger.locks.get(lockId);
    if (!lock || !lock.active || lock.spender !== atom || !ledger.atoms.get(atom)?.legs.some((l) => l.lockId === lockId)) refuse('NotPaid');
  }

  /** RestrictedAtom.execute: its checks, then every leg at once. */
  function runAtom(atomAddress: string, executor: string) {
    const atom = ledger.atoms.get(atomAddress) ?? refuse('no atom');
    if (atom.status !== 'PENDING') refuse('AtomNotPending');
    if (!atom.executors.includes(executor)) refuse('NotExecutor');
    // The settlement guard, operation 0 (Besu time). A test's atom may name instances no registry holds.
    const settlement = ledger.atomSettlements.get(atomAddress);
    if (settlement?.deadline && besuNow() >= settlement.deadline) refuse('DeadlinePassed');
    const known = (id?: string) => id && [...ledger.registries.values()].some((r) => [...r.entries.keys()].some((e) => sameHex(e, id)));
    if (settlement && known(settlement.seriesInstance)) {
      const series = inService(settlement.seriesInstance, settlement.kind === 'REDEMPTION');
      inService(settlement.rdInstance);
      // A secondary atom's guard (spec §4.6, #97) also refuses past the Series' trading cutoff and inside a freeze window.
      if (settlement.kind === 'SECONDARY') {
        beforeCutoff(series);
        if (series.freezeWindowStart !== 0 && besuNow() >= series.freezeWindowStart && besuNow() < series.freezeWindowEnd) refuse('InsideFreezeWindow');
      }
    }
    if (atom.legs.some((l) => ledger.locks.get(l.lockId)?.spender !== atomAddress || !ledger.locks.get(l.lockId)?.active)) refuse('NotLockSpender');
    for (const l of atom.legs) ledger.unlock(l.lockId, 'spend');
    atom.status = 'EXECUTED';
  }

  /** Each recipient's output is prepared on its own node (and the notary's), unconfirmed until the spend. */
  const prepareOutputs = (key: string, noto: string, recipients: { to: string; amount: string }[]) =>
    recipients.map((r, i) => {
      const id = hash(`out/${key}/${i}`);
      ledger.states.set(id, { noto, owner: resolve(r.to), amount: BigInt(r.amount), spent: false, confirmed: false, holders: [r.to.split('@')[1] ?? script.node, 'bi'] });
      return id;
    });
  const newLock = (key: string, noto: string, owner: string, recipients: { to: string; amount: string }[], more: object) => {
    const lockId = hash(`lock/${key}`);
    const outputs = prepareOutputs(key, noto, recipients);
    const paid = recipients.map((r) => ({ to: resolve(r.to), amount: BigInt(r.amount) }));
    ledger.locks.set(lockId, { noto, owner, amount: paid.reduce((sum, r) => sum + r.amount, 0n), spender: notaryOf(noto), recipients: paid, outputs, active: true, ...more });
    return { noto, lockId, spendCall: lockCall('spend', lockId), cancelCall: lockCall('cancel', lockId), spendOutputs: outputs };
  };

  function moveNoto(receipt: LedgerReceipt, key: string, noto: string, by: string, from: string, to: string, amount: string, data: string) {
    const hook = hookOf(noto) ?? refuse('no hook for this Noto');
    const [sender, recipient, value] = [resolve(from), resolve(to), BigInt(amount)];
    if (!hook.active) refuse('NotActive');
    const held = balance(noto, sender);
    if (hook.kind === 'dfabi') {
      if (by !== from) refuse('Unauthorized');
      // Then the public settlement guard's checkTransfer on Besu time (§5.7).
      dfabiTrade(hook, sender, [{ to: recipient, amount: value }], data);
      const metadata = inService(hook.instanceId);
      beforeCutoff(metadata);
      if (besuNow() >= metadata.freezeWindowStart && besuNow() < metadata.freezeWindowEnd) refuse('InsideFreezeWindow');
    } else {
      rdRecipients(hook, sender, [{ to: recipient, amount: value }]);
      // #100: a payment of an event consumes its Payment Authorization.
      const pays = by === from ? payment(hook, sender, [recipient], value, data) : undefined;
      const { entries, reached } = queueOf(hook);
      let entry: ReturnType<typeof entries.get>;
      if (by !== from) {
        only(hook, by, 'operator');
        entry = entries.get(data);
        if (entry?.state !== 'WAITING' || entry.terms.payer !== sender) refuse('NotWaiting');
        if (ahead(hook, sender, debitRank(entry!.terms.urgent, entry!.terms.priority), entry!.sequence, reached, data).length) refuse('NotNext');
        if (entry!.terms.payee !== recipient || entry!.terms.amount !== amount) refuse('NotAsAgreed');
        if (besuNow() >= entry!.terms.expiry) refuse('Expired');
      } else if (!pays) {
        const rank = data.length === 2 + 2 * 64 ? Number(AbiCoder.defaultAbiCoder().decode(['bytes32', 'uint256'], data)[1]) : 511;
        if (ahead(hook, sender, rank, Infinity, reached).length) refuse('NotNext');
      }
      const fromAfter = spendable(hook, sender, value, pays && value);
      rdPolicy(hook, pays?.funding.kind ?? 'TRANSFER', { from: sender, to: recipient, total: value, fromAfter, toAfter: ledger.held(noto, recipient) + value });
      if (entry) entry.state = 'SETTLED';
      if (pays) {
        pays.authorization.status = 'CONSUMED';
        pays.funding.reserved -= value;
      }
    }
    ledger.fund(noto, sender, -value);
    ledger.fund(noto, recipient, value);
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
  }

  const sortedEntitlements = (list: Entitlement[]) => list.length && list.every((e, i) => i === 0 || BigInt(e.entitlementId) > BigInt(list[i - 1]!.entitlementId));
  /** Both hooks' versioned policy changes: `args` is the version, the commitment, then the change. */
  function policyChange(hook: Hook, method: string, [version, , ...change]: unknown[]) {
    if (!hook.policyVersion) refuse('PolicyNotInitialized');
    if (Number(version) !== hook.policyVersion! + 1) refuse('StalePolicyVersion');
    if (method === 'setLimit') {
      const [type, { min, max }] = change as [number, { min: string; max: string }];
      if (min !== '0' && max !== '0' && BigInt(min) > BigInt(max)) refuse('InvalidConfiguration');
      hook.limits = limitsOf(limitTypes.map((t, i) => (i === type ? { min, max } : t.limit(hook.limits!))));
    } else if (method === 'setPaused') hook.paused = change[0] as boolean;
    else if (method === 'setConversionPaused') hook.conversionPaused = change[0] as boolean;
    else if (method === 'setMarketOpen') hook.marketOpen = change[0] as boolean;
    else {
      const wallets = method === 'setEligible' ? hook.eligible : method === 'setSuspended' ? hook.suspended : hook.frozen;
      if (method === 'setEligible' && change[1]) hook.registered.add((change[0] as string).toLowerCase());
      if (change[1]) wallets.add((change[0] as string).toLowerCase());
      else wallets.delete((change[0] as string).toLowerCase());
    }
    hook.policyVersion = Number(version);
  }
  function newHook(key: string, kind: Hook['kind'], group: HookGroup, names: Record<string, string>, fixed: Pick<Hook, 'registry' | 'instanceId'> & Partial<Hook>) {
    if (new Set(Object.values(names)).size !== Object.values(names).length) refuse('InvalidConfiguration');
    const hook = address(`hook/${key}`);
    ledger.hooks.set(hook, {
      kind,
      group,
      keys: Object.fromEntries(Object.entries(names).map(([role, name]) => [role, resolve(name)])),
      installed: new Map(),
      active: false,
      paused: false,
      marketOpen: false,
      conversionPaused: false,
      frozen: new Set(),
      suspended: new Set(),
      eligible: new Set(),
      registered: new Set(),
      biWallets: new Set(),
      proposals: new Map(),
      references: new Map(),
      mirror: new Map(),
      delegated: [],
      awards: new Map(),
      setAside: new Map(),
      ...fixed,
    });
    return hook;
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

    deployCoreHook: (key, group, { registry, instanceId, leaseGuard: _, mandateGuard: _m, awardPayments: _a, ...names }) =>
      write('deployCoreHook', key, (receipt) => ({ ...receipt, contractAddress: newHook(key, 'rd', group, names, { registry, instanceId }) })),

    deployDfabiHook: (key, group, { registry, instanceId, leaseGuard: _, mandateGuard: _m, awardPayments: _a, guard: _g, rdInstance, denomination, ...names }) =>
      write('deployDfabiHook', key, (receipt) => {
        if (BigInt(denomination) === 0n) refuse('InvalidConfiguration');
        return { ...receipt, contractAddress: newHook(key, 'dfabi', group, names, { registry, instanceId, rdInstance, denomination, status: 'DEPLOYED' }) };
      }),

    deployModule: (key, group, { module: name, hook, treasury, wallets = [] }) =>
      write('deployModule', key, (receipt) => {
        if (hookAt(hook).group.id !== group.id) refuse('not in this group');
        if (isIdentity(hookAt(hook), resolve(treasury))) refuse('InvalidTreasury');
        const module = address(`module/${key}`);
        ledger.modules.set(module, { name, wallets: wallets.map((w) => w.toLowerCase()), group, hook, treasury: resolve(treasury), tranches: new Map(), payees: new Map(), events: new Map(), fundings: new Map(), authorizations: new Map(), paymentKeys: new Map(), queue: { reached: 0, sequence: 0, entries: new Map(), acceptances: new Map() } });
        return { ...receipt, contractAddress: module };
      }),

    async installedModule(_group, hook, name) {
      up();
      return hookAt(hook).installed.get(name) ?? `0x${'0'.repeat(40)}`;
    },

    async signDigest(signingIdentity, digest) {
      up();
      return scriptedSignature(resolve(signingIdentity), digest);
    },

    async rdObligationState(_group, address, wallets) {
      up();
      const { reached, sequence, entries } = ledger.modules.get(address)!.queue;
      const waiting = (w: string) => [...entries].filter(([, e]) => e.state === 'WAITING' && e.terms.payer === w).map((e) => JSON.stringify(e)).sort();
      return { reached: String(reached), lastSequence: String(sequence), waiting: Object.fromEntries(wallets.map((w) => [w, waiting(w)] as const).filter(([, ids]) => ids.length)) };
    },

    async rdDebitTurn(_group, hookAddress, payer, time, ids) {
      up();
      const hook = hookAt(hookAddress);
      const [first] = ahead(hook, payer, Infinity, Infinity, time).sort(([, a], [, b]) => debitRank(a.terms.urgent, a.terms.priority) - debitRank(b.terms.urgent, b.terms.priority) || a.sequence - b.sequence);
      return { next: first?.[0] ?? null, refusedPayee: ids.filter((id) => !payeeTakes(hook, queueOf(hook).entries.get(id)!.terms)) };
    },

    async rdAcceptance(_group, hookAddress, acceptance) {
      up();
      const a = queueOf(hookAt(hookAddress)).acceptances.get(acceptance);
      const lock = a && ledger.locks.get(a.lockId);
      return lock?.active ? { openAmount: a!.terms.amount, delegated: lock.spender !== notaryOf(lock.noto) } : { openAmount: '0', delegated: false };
    },

    async rdPolicyState(_group, address, wallets) {
      up();
      const module = ledger.modules.get(address)!;
      const said = module.replaced ?? hookAt(module.hook);
      const limits = limitTypes.map((t) => t.limit(said.limits!));
      return {
        policyVersion: (said.policyVersion ?? 0) + (ledger.misreads > 0 && ledger.misreads-- ? 1 : 0),
        paused: said.paused,
        conversionPaused: said.conversionPaused,
        marketOpen: said.marketOpen,
        limits,
        wallets: Object.fromEntries(
          wallets.map((w) => [w, { frozen: said.frozen.has(w), suspended: said.suspended.has(w), eligible: said.eligible.has(w), registered: said.registered.has(w), biWallet: said.biWallets.has(w), limits }]),
        ),
      };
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
      return this.sendToHook(key, group, hookAddress, from, method, [version, keccak256(toUtf8Bytes(key)), ...args]);
    },

    sendToHook: (key, group, hookAddress, from, method, args) =>
      write('sendToHook', key, (receipt) => {
        const hook = hookAt(hookAddress);
        if (hook.group.id !== group.id) refuse('not in this group');
        if (method === 'correctMirror') {
          // Mirror correction (spec §9.7): only the recovery identity, in reconciliation (an unapplied unlock) or paused;
          // it drops delegated locks Noto ended and moves mirrored holdings; it never touches Noto.
          const [locks, adjustments] = args as [string[], { wallet: string; amount: string }[]];
          only(hook, from, 'recovery');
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
          only(hook, from, 'deployer');
          if (hook.noto) refuse('AlreadyBound');
          hook.noto = args[0] as string;
        } else if (method === 'installModules' || method === 'installModule') {
          only(hook, from, 'deployer');
          if (hook.installed.size) refuse('AlreadyBound');
          const slots = (Object.keys(hookModules) as HookModule[]).filter((name) => (name === 'CashflowModule') === (hook.kind === 'dfabi'));
          for (const [i, name] of slots.entries()) {
            const module = ledger.modules.get((args[i] as string).toLowerCase());
            if (module?.name !== name || module.hook !== hookAddress) refuse('InvalidModule');
            hook.installed.set(name, (args[i] as string).toLowerCase());
          }
        } else if (method === 'proposeModule') {
          only(hook, from, 'policyAdmin');
          const [slot, module, notBefore] = args as [string, string, number];
          hook.proposals.set(slot, { module: module.toLowerCase(), notBefore: Number(notBefore), confirmed: false });
        } else if (method === 'confirmModule') {
          only(hook, from, 'approver');
          const proposal = hook.proposals.get(args[0] as string);
          if (proposal?.module !== (args[1] as string).toLowerCase() || proposal.notBefore !== Number(args[2])) refuse('InvalidModule');
          proposal!.confirmed = true;
        } else if (method === 'replaceModule') {
          // The module of one slot takes over: every other one, and the hook's mirror, stay.
          only(hook, from, 'policyAdmin');
          const proposal = hook.proposals.get(args[0] as string);
          if (!proposal?.confirmed) refuse('InvalidModule');
          if (besuNow() < proposal!.notBefore) refuse('NotYetValid');
          const module = ledger.modules.get(proposal!.module)!;
          if (ledger.refusedModules.has(proposal!.module)) refuse('NotCarriedOver');
          if (module.name === 'RdPolicy') {
            moduleOf(hook, module.name).replaced = structuredClone(Object.fromEntries(policyState.map((k) => [k, hook[k]]))) as PolicyState;
            // It knows only the Wallets it was deployed with.
            for (const list of [hook.frozen, hook.suspended, hook.eligible, hook.registered, hook.biWallets]) for (const w of list) if (!module.wallets.includes(w)) list.delete(w);
          } else {
            module.queue = structuredClone(moduleOf(hook, module.name).queue);
            if (ledger.lostQueues.has(proposal!.module)) module.queue.entries.clear();
          }
          if (ledger.misversionedModules.has(proposal!.module)) hook.policyVersion! += 1;
          hook.installed.set(module.name, proposal!.module);
          hook.proposals.delete(args[0] as string);
        } else if (method === 'initializePolicy' || method === 'initializeSeriesPolicy') {
          only(hook, from, 'policyAdmin');
          if ((method === 'initializePolicy') !== (hook.kind === 'rd')) refuse('no such method');
          if (hook.policyVersion) refuse('AlreadyInitialized');
          if (hook.kind === 'rd') {
            if (!hook.installed.size) refuse('no module');
            hook.limits = limitsOf(args[1] as { min: string; max: string }[]);
            for (const wallet of args[2] as string[]) {
              hook.biWallets.add(wallet.toLowerCase());
              hook.eligible.add(wallet.toLowerCase());
              hook.registered.add(wallet.toLowerCase());
            }
            hook.marketOpen = true;
          }
          hook.policyVersion = args[0] as number;
        } else if (['setPaused', 'setMarketOpen', 'setFrozen', 'setEligible'].includes(method) || (hook.kind === 'rd' && ['setLimit', 'setConversionPaused', 'setSuspended'].includes(method))) {
          only(hook, from, 'policyAdmin');
          policyChange(hook, method, args);
        } else if (hook.kind === 'dfabi' && method === 'setStatus') {
          // The DFABI core hook's lifecycle (spec §5.11): once active, never back to ACTIVE or out of RETIRED; COMPROMISED by
          // the second key, after a pause.
          if (!hook.active) refuse('NotActive');
          const to = (['NONE', 'DEPLOYED', 'ACTIVE', 'TRADING_CLOSED', 'MATURED', 'RETIRED', 'COMPROMISED'] as const)[args[0] as number]!;
          const wasCompromised = hook.status === 'COMPROMISED';
          only(hook, from, to === 'COMPROMISED' || wasCompromised ? 'approver' : 'policyAdmin');
          if (!lifecycleAllows(hook.status!, to) || (to === 'COMPROMISED' && !hook.paused)) refuse('InvalidStatus');
          if (to === 'RETIRED' && !wasCompromised) {
            if ([...hook.mirror.values()].some((b) => b > 0n) || hook.delegated.length) refuse('SupplyOutstanding');
            // The PenteExternalCall to AssetRegistry.retire, in the same transition.
            const registry = ledger.registries.get(hook.registry)!;
            const entry = registry.entries.get(hook.instanceId)!;
            if (entry.status !== 'MATURED') refuse('InvalidStatus (registry)');
            entry.status = 'RETIRED';
            registry.registered.push({ instanceId: hook.instanceId, blockNumber: receipt.blockNumber, registered: false });
          }
          hook.status = to;
        } else if (hook.kind === 'dfabi' && method === 'approveTranche') {
          only(hook, from, 'policyAdmin');
          const [reference, cap] = [args[0] as string, BigInt(args[1] as string)];
          const { tranches } = moduleOf(hook, 'CashflowModule');
          if (BigInt(reference) === 0n || cap === 0n || cap % BigInt(hook.denomination!) !== 0n || tranches.has(reference)) refuse('InvalidTranche');
          tranches.set(reference, { cap, used: 0n, issued: 0n });
        } else if (hook.kind === 'dfabi' && method === 'setPayee') {
          only(hook, from, 'policyAdmin');
          const [holder, wallet] = (args as [string, string]).map((a) => a.toLowerCase()) as [string, string];
          const module = moduleOf(hook, 'CashflowModule');
          if (BigInt(holder) === 0n || wallet === module.treasury || isIdentity(hook, wallet)) refuse('InvalidPayee');
          module.payees.set(holder, wallet);
        } else if (hook.kind === 'dfabi' && method === 'setSeriesSuspended') {
          only(hook, from, 'policyAdmin');
          const wallet = (args[0] as string).toLowerCase();
          if (args[1]) hook.suspended.add(wallet);
          else hook.suspended.delete(wallet);
        } else if (hook.kind === 'dfabi' && method === 'proposeAward') {
          if (!hook.active) refuse('NotActive');
          only(hook, from, 'policyAdmin');
          const [id, terms] = args as [string, Award['terms']];
          if (hook.awards.has(id)) refuse('InvalidAwardState');
          if (BigInt(terms.cash) === 0n || !terms.deadline || isIdentity(hook, terms.winner)) refuse('InvalidAward');
          if (BigInt(terms.nominal) === 0n || BigInt(terms.nominal) % BigInt(hook.denomination!) !== 0n) refuse('NotDenominationMultiple');
          hook.awards.set(id, { terms: { ...terms }, state: 'PROPOSED' });
        } else if (hook.kind === 'dfabi' && method === 'approveAward') {
          only(hook, from, 'approver');
          const award = hook.awards.get(args[0] as string);
          if (award?.state !== 'PROPOSED') refuse('InvalidAwardState');
          if (awardTerms(award!.terms) !== args[1]) refuse('InvalidAward');
          award!.state = 'APPROVED';
        } else if (hook.kind === 'dfabi' && method === 'expireAward') {
          // After its deadline on Besu, one key ends an Award whose mint-lock was never handed over.
          only(hook, from, 'minter');
          const lock = ledger.locks.get(args[0] as string);
          if (!lock?.active || !lock.award || lock.spender !== notaryOf(lock.noto) || args[1] !== lockCall('cancel', args[0] as string)) refuse('InvalidDelegate');
          const award = hook.awards.get(lock!.award!)!;
          if (besuNow() < award.terms.deadline) refuse('NotYetValid');
          ledger.unlock(args[0] as string, 'cancel');
          award.state = 'DEAD';
        } else if (hook.kind === 'dfabi' && method === 'registerEvent') {
          // The Cashflow Module's rules for a coupon and a redemption at Maturity, batch version 1 only.
          only(hook, from, 'couponServicer');
          if (['DEPLOYED', 'RETIRED', 'COMPROMISED'].includes(hook.status!)) refuse('StatusForbids');
          const { events, payees } = moduleOf(hook, 'CashflowModule');
          type Event = { eventId: string; kind: number; batchVersion: number; checkpoint: number; due: number; termsReference: string; factorAfter: string; price: string; commitment: string; salt: string };
          const [ev, list, holdings] = args as [Event, Entitlement[], { holder: string; nominal: string }[]];
          if (ev.batchVersion !== 1 || events.has(ev.eventId)) refuse('StaleBatchVersion');
          if (ev.factorAfter !== par) refuse('InvalidFactor');
          if (ev.due !== 0) refuse('InvalidDate');
          if (!sortedEntitlements(list) || list.some((e) => ![...payees.values()].includes(e.beneficiary.toLowerCase()))) refuse('InvalidEntitlements');
          if (entitlementBatchCommitment(1337, { eventId: ev.eventId, entitlements: list, salt: ev.salt }) !== ev.commitment) refuse('InvalidCommitment');
          if (ev.kind === cashflowKinds.REDEMPTION && hook.status === 'ACTIVE') refuse('StatusForbids');
          if (holdings.length !== (ev.kind === cashflowKinds.REDEMPTION ? list.length : 0)) refuse('InvalidHoldings');
          for (const [i, h] of holdings.entries()) {
            const nominal = BigInt(h.nominal);
            if (nominal === 0n || nominal % BigInt(hook.denomination!) !== 0n || BigInt(list[i]!.amount) !== nominal) refuse('InvalidHoldings');
            if (payees.get(h.holder.toLowerCase()) !== list[i]!.beneficiary.toLowerCase()) refuse('InvalidPayee');
            if (balance(hook.noto!, h.holder) - (hook.setAside.get(h.holder) ?? 0n) < nominal) refuse('InvalidHoldings');
          }
          for (const h of holdings) hook.setAside.set(h.holder, (hook.setAside.get(h.holder) ?? 0n) + BigInt(h.nominal));
          const { eventId, kind, checkpoint, termsReference, batchVersion, commitment } = ev;
          events.set(eventId, { kind, checkpoint, termsReference, batchVersion, commitment, entitlements: list, paid: new Set(), holdings: new Map(holdings.map((h, i) => [h.holder, { entitlementId: list[i]!.entitlementId, nominal: BigInt(h.nominal) }])) });
        } else if (hook.kind === 'dfabi' && method === 'recordEntitlementPayment') {
          only(hook, from, 'couponServicer');
          const [eventId, entitlementId] = args as [string, string];
          const event = moduleOf(hook, 'CashflowModule').events.get(eventId);
          if (event?.kind !== cashflowKinds.INTEREST || !event.entitlements.some((e) => e.entitlementId === entitlementId)) refuse('UnknownEntitlement');
          if (event!.paid.has(entitlementId)) refuse('EntitlementAlreadyPaid');
          event!.paid.add(entitlementId);
        } else if (hook.kind === 'rd' && ['submitDebit', 'reorderDebit', 'cancelDebit', 'rejectDebits', 'withdrawAcceptance'].includes(method)) {
          only(hook, from, 'operator');
          queueWrite(hook, method, args);
        } else if (hook.kind === 'rd' && method === 'authorize') {
          only(hook, from, 'couponServicer');
          const { fundings, authorizations, paymentKeys } = moduleOf(hook, 'RdServicing');
          const [eventId, salt, commitment, list] = args as [string, string, string, Entitlement[]];
          const funding = fundings.get(eventId) ?? refuse('NotFunded');
          if (funding.commitment) refuse('AlreadyAuthorized');
          if (entitlementBatchCommitment(1337, { eventId, entitlements: list, salt }) !== commitment) refuse('InvalidCommitment');
          if (!sortedEntitlements(list) || list.some((e) => BigInt(e.amount) === 0n || BigInt(e.amount) % 100n !== 0n || !hook.registered.has(e.beneficiary.toLowerCase()) || e.beneficiary.toLowerCase() === funding.wallet)) refuse('InvalidEntitlements');
          if (list.reduce((sum, e) => sum + BigInt(e.amount), 0n) !== funding.amount) refuse('FundingMismatch');
          if (list.some((e) => authorizations.has(e.entitlementId))) refuse('AlreadyAuthorized');
          for (const e of list) {
            authorizations.set(e.entitlementId, { eventId, beneficiary: e.beneficiary.toLowerCase(), amount: BigInt(e.amount), status: 'AUTHORIZED', lockId: zero });
            paymentKeys.set(paymentKey(e.entitlementId, salt), e.entitlementId);
          }
          funding.commitment = commitment;
        } else if (hook.kind === 'rd' && method === 'registerConversionReference') {
          if (!hook.active) refuse('NotActive');
          only(hook, from, 'conversionRegistrar');
          if (hook.paused) refuse('TokenPaused');
          const [key_, kind, wallet, amount, rtgsConfirmation, eventId] = args as [string, string, string, string, string, string];
          const none = (word: string) => /^0x0*$/.test(word);
          const sweep = kind === rdKinds.PROCEEDS_SWEEP;
          if (BigInt(amount) <= 0n || none(rtgsConfirmation) !== sweep || none(eventId) !== (sweep || kind === rdKinds.ISSUANCE) || isIdentity(hook, wallet.toLowerCase())) refuse('InvalidReference');
          if (BigInt(amount) % 100n !== 0n) refuse('NotWholeSen');
          if (hook.references.has(key_)) refuse('AlreadyRegistered');
          // One debit of a Giro Account is one mint, unless its earlier reference was voided.
          if (!none(rtgsConfirmation) && [...hook.references.values()].some((r) => r.rtgsConfirmation === rtgsConfirmation && r.status !== 'VOIDED')) refuse('AlreadyRegistered');
          hook.references.set(key_, { kind, wallet: wallet.toLowerCase(), amount, rtgsConfirmation, eventId, status: 'REGISTERED' });
        } else if (hook.kind === 'rd' && method === 'voidConversionReference') {
          if (!hook.active) refuse('NotActive');
          only(hook, from, 'conversionRegistrar');
          const reference = hook.references.get(args[0] as string);
          if (reference && reference.status !== 'REGISTERED') refuse('InvalidReference');
          if (reference) reference.status = 'VOIDED';
          else hook.references.set(args[0] as string, { kind: zero, wallet: '', amount: '0', rtgsConfirmation: zero, eventId: zero, status: 'VOIDED' });
        } else if (method === 'activate') {
          only(hook, from, 'deployer');
          if (!hook.noto || !hook.installed.size) refuse('NotReady');
          if (hook.active) refuse('AlreadyActive');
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
      const a = moduleOf(hookAt(hook), 'RdServicing').authorizations.get(authorizationId);
      return a ? { status: a.status, beneficiary: a.beneficiary, amount: String(a.amount), lockId: a.lockId } : { status: 'NONE', beneficiary: `0x${'0'.repeat(40)}`, amount: '0', lockId: zero };
    },

    async conversionReferenceStatus(_group, hook, key) {
      up();
      return hookAt(hook).references.get(key)?.status ?? 'NONE';
    },

    async eventFunding(_group, hook, eventId) {
      up();
      const f = moduleOf(hookAt(hook), 'RdServicing').fundings.get(eventId);
      return { wallet: f?.wallet ?? `0x${'0'.repeat(40)}`, amount: String(f?.amount ?? 0n), reserved: String(f?.reserved ?? 0n), commitment: f?.commitment || zero };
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
        const { tradingCutoff, maturityDate, freezeWindowStart, freezeWindowEnd, suspended } = metadata;
        entry.metadata = { tradingCutoff, maturityDate, freezeWindowStart, freezeWindowEnd, suspended };
        return receipt;
      }),

    setRegistryStatus: (key, registryAddress, registrar, instanceId, to) =>
      write('setRegistryStatus', key, (receipt) => {
        const registry = ledger.registries.get(registryAddress) ?? refuse('no registry');
        if (resolve(registrar) !== (to === 'COMPROMISED' || to === 'RETIRED' ? registry.approver : registry.registrar)) refuse('Unauthorized');
        const entry = registry.entries.get(instanceId) ?? refuse('NotRegistered');
        if (!lifecycleAllows(entry.status, to) || (to === 'COMPROMISED' && !entry.metadata.suspended) || (to === 'RETIRED' && entry.status !== 'COMPROMISED')) refuse('InvalidStatus');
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
            registration: { seriesCode: '', assetType: '', isin: '', termsVersion: '', termsManifestCid: '', moduleVersion: '', noto: '', group: '', hook: '' },
            metadata: { ...noMetadata },
          };
    },

    async registeredInstances(registry, fromBlock) {
      up();
      return (ledger.registries.get(registry)?.registered ?? []).filter((e) => e.blockNumber >= fromBlock);
    },

    // The RD core hook's onMint (#76, #83): only the minter, only against a registered reference bound to `to` and `amount`,
    // within the policy; the funding of an event is reserved in the Wallet it is minted to. A Series mints by an Award only.
    mintNoto: (key, noto, from, to, amount, data) =>
      write('mintNoto', key, (receipt) => {
        const [hookAddress, hook] = [...ledger.hooks].find(([, h]) => h.noto === noto) ?? refuse('no hook for this Noto');
        if (hook.kind === 'dfabi') refuse('Unsupported');
        if (!hook.active) refuse('NotActive');
        only(hook, from, 'minter');
        if (ledger.leaseLapsed) refuse('LeaseLapsed');
        const [recipient, value] = [resolve(to), BigInt(amount)];
        const reference = hook.references.get(data);
        if (reference?.status !== 'REGISTERED') refuse('InvalidReference');
        if (reference!.kind === rdKinds.PROCEEDS_SWEEP || reference!.wallet !== recipient || reference!.amount !== amount) refuse('ReferenceMismatch');
        const { fundings } = moduleOf(hook, 'RdServicing');
        const event = BigInt(reference!.eventId) !== 0n ? reference!.eventId : undefined;
        if (event && fundings.has(event)) refuse('AlreadyFunded');
        const supply = [...(ledger.balances.get(noto)?.values() ?? [])].reduce((a, b) => a + b, 0n);
        rdPolicy(hook, reference!.kind, { to: recipient, total: value, supplyAfter: supply + value, toAfter: ledger.held(noto, recipient) + value });
        if (event) fundings.set(event, { kind: reference!.kind, wallet: recipient, amount: value, reserved: value, commitment: '' });
        reference!.status = 'USED';
        ledger.fund(noto, recipient, value);
        hook.mirror.set(recipient, (hook.mirror.get(recipient) ?? 0n) + value);
        ledger.minters.set(hookAddress, [...(ledger.minters.get(hookAddress) ?? []), resolve(from)]);
        ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [], outputs: [hash(`state/${key}`)] });
        return receipt;
      }),

    // Each core hook's onTransfer: the sender's own units, within what the hook allows. A refusal reverts the whole transfer.
    transferNoto: (key, noto, from, to, amount, data) => write('transferNoto', key, (receipt) => moveNoto(receipt, key, noto, from, from, to, amount, data)),

    // RdObligation.authorizeDebit: BI's operator pays the entry named in `data`, whose turn it is, exactly as signed.
    transferNotoFrom: (key, noto, operator, from, to, amount, data) => write('transferNotoFrom', key, (receipt) => moveNoto(receipt, key, noto, operator, from, to, amount, data)),

    // The RD core hook's onBurn (#95): a Wallet burns its own RD only against a matching proceeds sweep reference keyed by
    // `data`, used up with the burn, and never RD reserved for an event.
    burnNoto: (key, noto, from, amount, data) =>
      write('burnNoto', key, (receipt) => {
        const hook = hookOf(noto) ?? refuse('no hook for this Noto');
        if (hook.kind === 'dfabi') refuse('Unauthorized');
        const [sender, value] = [resolve(from), BigInt(amount)];
        const reference = hook.references.get(data);
        if (reference?.status !== 'REGISTERED') refuse('InvalidReference');
        if (reference!.kind !== rdKinds.PROCEEDS_SWEEP || reference!.wallet !== sender || reference!.amount !== amount) refuse('ReferenceMismatch');
        rdPolicy(hook, reference!.kind, { from: sender, total: value, fromAfter: spendable(hook, sender, value) });
        reference!.status = 'USED';
        ledger.fund(noto, sender, -value);
        hook.mirror.set(sender, (hook.mirror.get(sender) ?? 0n) - value);
        ledger.notoData.set(receipt.transactionHash, data);
        ledger.transfers.push({ noto, transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber, logIndex: 0, inputs: [hash(`in/${key}`)], outputs: [] });
        return receipt;
      }),

    // The DFABI core hook's onBurn (ADR-0026): the redemption of a listed holding, which executes the atom that pays for it.
    burnNotoFrom: (key, noto, from, holder, amount, data) =>
      write('burnNotoFrom', key, (receipt) => {
        const hook = hookOf(noto) ?? refuse('no hook for this Noto');
        if (hook.kind !== 'dfabi') refuse('Unauthorized');
        only(hook, from, 'redeemer');
        const [owner, value] = [resolve(holder), BigInt(amount)];
        if (hook.status === 'COMPROMISED' || hook.status === 'RETIRED') refuse('StatusForbids');
        if (hook.frozen.has(owner)) refuse('WalletFrozen');
        const [eventId, atom, salt] = AbiCoder.defaultAbiCoder().decode(['bytes32', 'address', 'bytes32'], data).map((v) => String(v).toLowerCase()) as [string, string, string];
        const module = moduleOf(hook, 'CashflowModule');
        const event = module.events.get(eventId);
        const redemption = event?.holdings.get(owner);
        if (!redemption || redemption.nominal !== value) refuse('InvalidHoldings');
        const { entitlementId, beneficiary, amount: principal } = event!.entitlements.find((e) => e.entitlementId === redemption!.entitlementId)!;
        if (event!.paid.has(entitlementId)) refuse('EntitlementAlreadyPaid');
        const { maturityDate } = inService(hook.instanceId, true);
        if (!maturityDate || besuNow() < maturityDate) refuse('NotMatured');
        requirePaid(hook, atom, module.treasury, beneficiary.toLowerCase(), BigInt(principal), entitlementId, salt);
        runAtom(atom, hook.group.address);
        event!.paid.add(entitlementId);
        hook.setAside.set(owner, hook.setAside.get(owner)! - value);
        ledger.fund(noto, owner, -value);
        hook.mirror.set(owner, (hook.mirror.get(owner) ?? 0n) - value);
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
      for (const lock of ledger.locks.values()) if (lock.active && !lock.award && lock.noto === noto) held.set(lock.owner, (held.get(lock.owner) ?? 0n) + lock.amount);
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
    createTransferLock: (key, noto, owner, recipients, data) =>
      write('createTransferLock', key, (receipt) => {
        const [from, amount] = [resolve(owner), recipients.reduce((sum, r) => sum + BigInt(r.amount), 0n)];
        const to = recipients.map((r) => ({ to: resolve(r.to), amount: BigInt(r.amount) }));
        const hook = hookOf(noto);
        if (hook && !hook.active) refuse('NotActive');
        let more: { kind?: string; authorization?: string; fingerprint?: string } = {};
        let pays: ReturnType<typeof payment>;
        let accepted: ReturnType<typeof accept> | undefined;
        if (hook?.kind === 'dfabi') {
          dfabiTrade(hook, from, to, data);
          if (dataSlice(data, 0, 32) !== lockPurposes.DVP) refuse('UnknownPurpose');
        } else if (hook) {
          rdRecipients(hook, from, to);
          pays = payment(hook, from, to.map((r) => r.to), amount, data);
          const four = data.length === 2 + 4 * 64;
          const award = four && dataSlice(data, 0, 32) === rdKinds.AWARD_PAYMENT;
          // An Award is paid to BI; any other payee signs that it expects the RD.
          if (!pays && award && !hook.biWallets.has(to[0]!.to)) refuse('NotAccepted');
          if (!pays && !award) accepted = accept(hook, from, to[0]!.to, amount, data);
          const kind = pays?.funding.kind ?? (award ? rdKinds.AWARD_PAYMENT : 'DVP_CASH');
          const fromAfter = spendable(hook, from, amount, pays && amount);
          for (const r of to) rdPolicy(hook, kind, { from, to: r.to, total: amount, fromAfter, toAfter: ledger.held(noto, r.to) + r.amount });
          more = { kind, authorization: pays?.id };
          if (four) {
            const [, units, id, salt] = AbiCoder.defaultAbiCoder().decode(['bytes32', 'address', 'bytes32', 'bytes32'], data).map(String) as [string, string, string, string];
            more.fingerprint = fingerprint(from, to[0]!.to, amount, units, id, salt);
          }
        }
        if (balance(noto, from) < amount) refuse('insufficient funds');
        ledger.fund(noto, from, -amount);
        const lock = newLock(key, noto, from, recipients, more);
        accepted?.(lock.lockId);
        if (pays) {
          Object.assign(pays.authorization, { status: 'RESERVED', lockId: lock.lockId });
          pays.funding.reserved -= amount;
        }
        return { ...lock, receipt };
      }),

    // The DFABI core hook's onCreateMintLock: the issuance of one approved Award, exactly as approved, before its deadline.
    createMintLock: (key, noto, minter, recipients, data) =>
      write('createMintLock', key, (receipt) => {
        const hook = hookOf(noto) ?? refuse('no hook for this Noto');
        if (hook.kind !== 'dfabi') refuse('Unsupported');
        only(hook, minter, 'minter');
        const award = hook.awards.get(data);
        if (award?.state !== 'APPROVED') refuse('InvalidAwardState');
        const { winner, nominal, trancheReference, deadline } = award!.terms;
        if (recipients.length !== 1 || resolve(recipients[0]!.to) !== winner.toLowerCase() || recipients[0]!.amount !== nominal) refuse('NotAsAwarded');
        if (hook.status !== 'ACTIVE') refuse('StatusForbids');
        if (hook.paused) refuse('SeriesPaused');
        if (!hook.eligible.has(winner.toLowerCase())) refuse('NotEligible');
        if (hook.frozen.has(winner.toLowerCase())) refuse('WalletFrozen');
        const tranche = moduleOf(hook, 'CashflowModule').tranches.get(trancheReference) ?? refuse('InvalidTranche');
        if (BigInt(nominal) > tranche.cap - tranche.used) refuse('CapExceeded');
        checkMint(hook, deadline);
        tranche.used += BigInt(nominal);
        award!.state = 'LOCKED';
        return { ...newLock(key, noto, resolve(minter), recipients, { award: data }), receipt };
      }),

    // RD Redemption (#84): the RD core hook's onCreateBurnLock, when the Noto has one: a new conversion, so not while
    // conversions are paused, open, within the per-redemption and minimum balance limits.
    createBurnLock: (key, noto, owner, amount) =>
      write('createBurnLock', key, (receipt) => {
        const [from, value] = [resolve(owner), BigInt(amount)];
        const hook = hookOf(noto);
        if (hook) {
          if (hook.kind === 'dfabi') refuse('Unsupported');
          if (!hook.active) refuse('NotActive');
          if (value === 0n || value % 100n !== 0n) refuse('NotWholeSen');
          rdPolicy(hook, 'REDEMPTION', { from, total: value, fromAfter: spendable(hook, from, value) });
        }
        if (balance(noto, from) < value) refuse('insufficient funds');
        ledger.fund(noto, from, -value);
        const lockId = hash(`lock/${key}`);
        ledger.locks.set(lockId, { noto, owner: resolve(owner), amount: BigInt(amount), spender: notaryOf(noto), recipients: [], active: true, burn: true });
        return { noto, lockId, spendCall: lockCall('spend', lockId), cancelCall: lockCall('cancel', lockId), receipt };
      }),

    prepareUnlock: (key, noto, owner, lockId, recipients) =>
      write('prepareUnlock', key, (receipt) => {
        const lock = ledger.locks.get(lockId);
        if (!lock?.active || lock.noto !== noto) refuse('LockNotActive');
        if (lock!.owner !== resolve(owner)) refuse('NotLockOwner');
        if (lock!.spender !== (ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`))) refuse('LockDelegated');
        if (recipients.reduce((sum, r) => sum + BigInt(r.amount), 0n) !== lock!.amount) refuse('AmountMismatch');
        // Both core hooks: a lock is prepared again only back to its owner, in one part; a mint-lock never.
        if (hookOf(noto) && (lock!.award || recipients.length !== 1 || resolve(recipients[0]!.to) !== lock!.owner)) refuse('Unsupported');
        lock!.burn = false;
        lock!.fingerprint = undefined;
        lock!.recipients = recipients.map((r) => ({ to: resolve(r.to), amount: BigInt(r.amount) }));
        lock!.outputs = prepareOutputs(key, noto, recipients);
        return { noto, lockId, spendCall: lockCall('spend', lockId), cancelCall: lockCall('cancel', lockId), spendOutputs: lock!.outputs, receipt };
      }),

    delegateLock: (key, noto, owner, lockId, delegate) =>
      write('delegateLock', key, (receipt) => {
        const lock = ledger.locks.get(lockId);
        if (!lock?.active || lock.noto !== noto) refuse('LockNotActive');
        if (lock!.owner !== resolve(owner)) refuse('NotLockOwner');
        if (!lock!.recipients) refuse('LockNotPrepared');
        if (lock!.spender !== (ledger.notos.get(noto)?.notary ?? address(`notary/${noto}`))) refuse('LockDelegated');
        const hook = hookOf(noto);
        const to = delegate.toLowerCase();
        // Every core hook (checkpoint 2): the owner delegates to itself only a lock prepared back to it (spec §9.4).
        const prepared = lock!.recipients ?? [];
        const returning = prepared.length === 1 && prepared[0]!.to === lock!.owner && prepared[0]!.amount === lock!.amount;
        if (to === lock!.owner && !returning) refuse('NotRecovery');
        if (hook && to !== lock!.owner) {
          // The RD core hook (#84): a burn-lock goes to bi.rd.redemption only, and nothing else does. Every other lock goes
          // to an atom of an admitted factory; one that pays for units leaves its fingerprint, and a mint-lock needs it.
          if (hook.kind === 'rd' && !!lock!.burn !== (to === hook.keys.redemptionDelegate)) refuse('InvalidDelegate');
          if (hook.paused) refuse(hook.kind === 'rd' ? 'TokenPaused' : 'SeriesPaused');
          if (hook.kind === 'dfabi' && hook.status !== 'ACTIVE') refuse('StatusForbids');
          if (hook.frozen.has(lock!.owner)) refuse('WalletFrozen');
          if (!lock!.burn && !ledger.atoms.has(to)) refuse('UnknownSettlementContract');
          // A bank's units go only to an atom that settles a trade of this very Series.
          const settles = ledger.atomSettlements.get(to);
          if (hook.kind === 'dfabi' && !lock!.award && !(settles?.kind === 'SECONDARY' && sameHex(settles.seriesInstance, hook.instanceId))) refuse('NotATradeContract');
          if (lock!.fingerprint) ledger.payments.set(`${hook.instanceId.toLowerCase()}/${lock!.fingerprint}`, lockId);
          if (lock!.award) {
            const { payer, cash, salt, deadline } = hook.awards.get(lock!.award)!.terms;
            checkMint(hook, deadline);
            requirePaid(hook, to, payer.toLowerCase(), moduleOf(hook, 'CashflowModule').treasury, BigInt(cash), lock!.award, salt);
          }
        }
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
        // Each leg is on the token of one of the two instances; a test's settlement may name instances no registry holds.
        const instances = [...ledger.registries.values()].flatMap((r) => [...r.entries]).filter(([id]) => sameHex(id, settlement.seriesInstance) || sameHex(id, settlement.rdInstance));
        if (instances.length === 2 && legs.some((l) => !instances.some(([, e]) => sameHex(e.registration.noto, l.noto)))) refuse('InvalidOperation');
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
        runAtom(atomAddress, resolve(executor));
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
  ledger.registries.set(registry, { registrar: ledger.addressOf(script.node, registrar), approver: ledger.addressOf(script.node, rdSigningIdentities.approver), entries: new Map(), latest: new Map(), registered: [] });
  return registry;
}
