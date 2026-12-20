// The Paladin adapter (spec §3.3, ADR-0015): the only code that imports the Paladin SDK. It speaks to this Organization's own
// node and answers in domain terms, so SDK shapes never leave this file. Tests use test/scripted-paladin.ts in its place.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { Algorithms, notoConstructorABI, SignPayloads, TransactionType, Verifiers } from '@lfdecentralizedtrust/paladin-sdk';
import type { ITransactionInput } from '@lfdecentralizedtrust/paladin-sdk';
import { AbiCoder, dataSlice, encodeBytes32String, ErrorFragment, id as eventTopic, Interface, keccak256, type JsonFragment, Signature, ZeroAddress } from 'ethers';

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

/** What every core hook is configured with (CoreHook.Common): Signing Identity names, resolved by the node, and public contracts. */
export interface CommonHookArguments {
  deployer: string;
  notary: string;
  policyAdmin: string;
  /** The second key: confirms a module, approves an Award, declares an instance COMPROMISED. */
  approver: string;
  /** Agrees on the replacement of a key, nothing else. */
  keyRecovery: string;
  /** The recovery identity: mirror correction only (spec §9.7). */
  recovery: string;
  registry: string;
  /** The lease guard on Besu (spec §9.6), checked before every new operation. */
  leaseGuard: string;
  mandateGuard: string;
  awardPayments: string;
  instanceId: string;
}

export interface CoreHookArguments extends CommonHookArguments {
  minter: string;
  conversionRegistrar: string;
  /** `bi.rd.redemption`: the only delegate of an RD Redemption burn-lock. */
  redemptionDelegate: string;
  /** `bi.coupon.servicer`: the Payment Authorizations, nothing else. */
  couponServicer: string;
  /** Relays the debits a bank signed for. */
  operator: string;
}

export interface DfabiHookArguments extends CommonHookArguments {
  minter: string;
  couponServicer: string;
  /** Burns a holding as its holder is redeemed. */
  redeemer: string;
  guard: string;
  /** The RD Asset Instance that pays for this Series. */
  rdInstance: string;
  /** Raw ledger units. */
  denomination: string;
}

/** The replaceable contracts of a hook group (ADR-0025, ADR-0026), each by the slot its core hook holds it in. */
export const hookModules = {
  RdPolicy: 'RdPolicy',
  RdObligation: 'RdObligation',
  RdServicing: 'RdServicing',
  CashflowModule: 'SeriesModule',
} as const;
export type HookModule = keyof typeof hookModules;
/** The slot's name on the hook. */
export const moduleSlot = (module: HookModule) => encodeBytes32String(hookModules[module]);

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

/** What the ledger says about a deployed Noto's configuration. Its implementation is read from Besu (src/besu.ts). */
export interface NotoInspection {
  name: string;
  symbol: string;
  /** The notary on Besu: in hooks mode, the hook group's address. */
  notary: string;
}

/** A policy change on a Series' hook: versioned, one after the other. */
export type DfabiPolicyMethod = 'setEligible' | 'setFrozen' | 'setPaused' | 'setMarketOpen';

/** What BI's Signing Identities call in a hook group, and the contract that answers: a core hook, or the module it holds. */
const hookMethods = {
  bindNoto: 'DfabiCoreHook',
  activate: 'DfabiCoreHook',
  correctMirror: 'DfabiCoreHook',
  proposeModule: 'RdCoreHook',
  confirmModule: 'RdCoreHook',
  replaceModule: 'RdCoreHook',
  installModules: 'RdCoreHook',
  registerConversionReference: 'RdCoreHook',
  voidConversionReference: 'RdCoreHook',
  initializePolicy: 'RdPolicy',
  setLimit: 'RdPolicy',
  setPaused: 'RdPolicy',
  setConversionPaused: 'RdPolicy',
  setMarketOpen: 'RdPolicy',
  setFrozen: 'RdPolicy',
  setEligible: 'RdPolicy',
  setSuspended: 'RdPolicy',
  authorize: 'RdServicing',
  submitDebit: 'RdObligation',
  reorderDebit: 'RdObligation',
  cancelDebit: 'RdObligation',
  rejectDebits: 'RdObligation',
  withdrawAcceptance: 'RdObligation',
  installModule: 'DfabiCoreHook',
  initializeSeriesPolicy: 'DfabiCoreHook',
  setStatus: 'DfabiCoreHook',
  proposeAward: 'DfabiCoreHook',
  approveAward: 'DfabiCoreHook',
  expireAward: 'DfabiCoreHook',
  approveTranche: 'CashflowModule',
  setPayee: 'CashflowModule',
  setSeriesSuspended: 'CashflowModule',
  registerEvent: 'CashflowModule',
  recordEntitlementPayment: 'CashflowModule',
} as const;
export type HookMethod = keyof typeof hookMethods;
/** Methods the contract calls something else. */
const named: Partial<Record<HookMethod, string>> = {
  initializeSeriesPolicy: 'initializePolicy',
  setSeriesSuspended: 'setSuspended',
  submitDebit: 'submit',
  reorderDebit: 'reorder',
  cancelDebit: 'cancel',
  rejectDebits: 'reject',
};

/** An event's funding in the RD hook (RdServicing.Funding): raw units; `commitment` zero until authorized. */
export interface EventFunding {
  wallet: string;
  amount: string;
  reserved: string;
  commitment: string;
}

/** A Payment Authorization's lifecycle in the RD hook (RdServicing.AuthorizationStatus, spec §5.10). */
export const authorizationStatuses = ['NONE', 'AUTHORIZED', 'RESERVED', 'CONSUMED', 'RELEASED'] as const;
export type AuthorizationStatus = (typeof authorizationStatuses)[number];
/** What an RD movement is for (RdKinds.sol), as the hook takes it. */
export const rdKinds = {
  ISSUANCE: encodeBytes32String('ISSUANCE'),
  PROCEEDS_SWEEP: encodeBytes32String('PROCEEDS_SWEEP'),
  COUPON: encodeBytes32String('COUPON'),
  PRINCIPAL: encodeBytes32String('PRINCIPAL'),
  AWARD_PAYMENT: encodeBytes32String('AWARD_PAYMENT'),
} as const;
/** What a Series' lock is for (ISeriesModule.sol). */
export const lockPurposes = { DVP: encodeBytes32String('DVP') } as const;
/** CashflowModule.Kind. */
export const cashflowKinds = { INTEREST: 1, REDEMPTION: 5 } as const;
/** CashflowModule's 1: the whole principal outstanding, and a price at par. */
export const par = (10n ** 18n).toString();
/** The `data` of the burn of a redeemed holding: the event that lists it, the atom that pays for it and the payment's salt. */
export const redemptionData = (eventId: string, atom: string, salt: string) => AbiCoder.defaultAbiCoder().encode(['bytes32', 'address', 'bytes32'], [eventId, atom, salt]);
/**
 * The `data` of an RD lock that pays for units: an Award's issuance, or the burn of a redeemed holding. Four words, of which
 * the RD hook records a fingerprint on Besu for the Series' hook to ask for (AwardPayments.sol).
 */
export const paymentData = (p: { first: string; seriesNoto: string; reference: string; salt: string }) =>
  AbiCoder.defaultAbiCoder().encode(['bytes32', 'address', 'bytes32', 'bytes32'], [p.first, p.seriesNoto, p.reference, p.salt]);

/** A Conversion Reference in the RD hook's private state (RdCoreHook.ReferenceStatus). */
export const referenceStatuses = ['NONE', 'REGISTERED', 'USED', 'VOIDED'] as const;
export type ReferenceStatus = (typeof referenceStatuses)[number];

/**
 * What this node knows of the transaction submitted under an idempotency key: still pending, reverted, or confirmed with
 * its receipt. A receipt locates the transaction; it is progress, never finality (spec §7.4).
 */
export type TransactionState = { status: 'pending' } | { status: 'failed'; failure: string } | { status: 'success'; receipt: LedgerReceipt };

/** Raw-unit amounts as decimal strings; owners are ledger addresses, lowercase. */
export interface Supply {
  total: string;
  balances: Record<string, string>;
}

/**
 * A Noto lock's end on Besu (`LockSpent` or `LockCancelled`) in a confirmed block this node indexed: canonical evidence that
 * its delegate spent it (for a burn-lock, the burn) or cancelled it back to its owner.
 */
export interface NotoLockEvent {
  noto: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  lockId: string;
  spender: string;
  outcome: 'spent' | 'cancelled';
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

/**
 * A Noto event that moves coin states, in a confirmed block this node indexed: `Transfer` (mint, transfer, burn),
 * `NotoLockCreated` (its locked contents in `lockedOutputs`), `NotoLockSpent` and `NotoLockCancelled` (the lock they end in
 * `endsLock`). Replayed in (block, transaction index, log index) order, they give the state set at any past block.
 */
export interface NotoCoinEvent {
  transactionHash: string;
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  inputs: string[];
  outputs: string[];
  lockedOutputs: string[];
  endsLock?: string;
}

/** A Noto's coin history up to a block, with the owner (lowercase address) and raw amount of each state this node holds. */
export interface NotoHistory {
  events: NotoCoinEvent[];
  states: Record<string, { owner: string; amount: string }>;
}

export const registryStatuses = ['NONE', 'DEPLOYED', 'ACTIVE', 'TRADING_CLOSED', 'MATURED', 'RETIRED', 'COMPROMISED'] as const;
export type RegistryStatus = (typeof registryStatuses)[number];

/** An `AssetRegistry` registration (spec §2.6), immutable once registered. */
export interface Registration {
  seriesCode: string;
  assetType: string;
  isin: string;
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
  /** BI stopped the instance: the settlement guard refuses everything new; lifted again, unlike COMPROMISED. */
  suspended: boolean;
}

export interface RegistryEntry {
  status: RegistryStatus;
  registration: Registration;
  metadata: RegistryMetadata;
}

/** One recipient of a prepared unlock: a Wallet (`name@node`) and an amount in raw units. */
export interface UnlockRecipient {
  to: string;
  amount: string;
}

/**
 * A Noto lock with its unlock prepared (spec §5.0 steps 1 and 2): the calls a delegate may make on Besu, fixed by Noto at
 * preparation. The spend pays the prepared recipients; the cancel returns the whole lock to its owner.
 */
export interface PreparedLock {
  noto: string;
  lockId: string;
  /** Noto `spendLock` calldata: an atom's leg. */
  spendCall: string;
  /** Noto `cancelLock` calldata: an atom's release, or the owner's own recovery (§9.4). */
  cancelCall: string;
  /** The Noto state ids the spend creates: what a receiving party looks up on its own node. */
  spendOutputs: string[];
  receipt: LedgerReceipt;
}

/**
 * A Noto lock as Besu holds it: while active, who may spend, cancel or delegate it (the notary until delegated), and
 * whether its unlock is prepared (its spend and cancel commitments are set).
 */
export type NotoLock = { active: false } | { active: true; spender: string; prepared: boolean };

/** A Noto state as this node holds it: who owns it, how much, and whether it is final and still spendable. */
export interface NotoState {
  id: string;
  /** The owner's ledger address. */
  owner: string;
  amount: string;
  /** Created in a confirmed Besu transaction; a prepared output is not, until its lock is spent. */
  confirmed: boolean;
  spent: boolean;
}

export const atomKinds = ['PRIMARY', 'SECONDARY', 'REDEMPTION'] as const;
/** What the settlement guard, the atom's first operation, checks for one atom (spec §4.6). */
export interface AtomSettlement {
  kind: (typeof atomKinds)[number];
  seriesInstance: string;
  rdInstance: string;
  /** `D_trade` or `D_redemption`, in Besu seconds. */
  deadline: number;
  /** The private Award or trade commitment; the factory binds it to the operations into the atom's `commitment`. */
  tradeCommitment: string;
}

export const atomStatuses = ['PENDING', 'EXECUTED', 'CANCELLED'] as const;
/** A `RestrictedAtom` as Besu holds it (spec §4.5), its legs decoded. */
export interface Atom {
  address: string;
  status: (typeof atomStatuses)[number];
  commitment: string;
  /** Operation 0, the settlement guard call the factory wrote: its target, its calldata and what it checks. */
  guard: Omit<AtomSettlement, 'tradeCommitment'> & { address: string; call: string; createdAt: number };
  /** One Noto `spendLock` per leg, after the guard call. */
  legs: { noto: string; lockId: string; call: string; outputs: string[] }[];
  /** The stored `cancelLock` of each lock. */
  releases: { noto: string; lockId: string; call: string }[];
  executors: string[];
  cancellers: string[];
}

/** What the ledger says about a write submitted under an idempotency key. */
export type WriteOutcome = { status: 'pending' } | { status: 'success'; receipt: LedgerReceipt } | { status: 'failed'; failure: string };

/** What an obligation module keeps of each payer's queue: each waiting entry as one text, in a fixed order. */
export interface RdObligationState {
  /** The latest time Besu confirmed to it. */
  reached: string;
  lastSequence: string;
  waiting: Record<string, string[]>;
}

/** A policy module's values, as its views give them: amounts raw, Wallets by lowercase address. */
export interface RdPolicyState {
  policyVersion: number;
  paused: boolean;
  conversionPaused: boolean;
  marketOpen: boolean;
  /** In `RdPolicy.LimitType` order. */
  limits: { min: string; max: string }[];
  wallets: Record<string, { frozen: boolean; suspended: boolean; eligible: boolean; registered: boolean; biWallet: boolean; limits: { min: string; max: string }[] }>;
}

export interface PaladinAdapter {
  /** Whether the node answers, its transport name and the last base-ledger block it has confirmed. */
  health(): Promise<NodeHealth>;
  /** The ledger (Ethereum) address of a Signing Identity held in the node's key manager; the key never leaves the node. */
  resolveSigningIdentity(signingIdentity: string): Promise<string>;
  /** Signs a digest with a Signing Identity of this node: r, s and v (27 or 28), as `ecrecover` takes them. */
  signDigest(signingIdentity: string, digest: string): Promise<string>;
  /** Creates a Pente group whose only member is the notary, with external calls enabled. */
  createHookGroup(key: string, notary: string): Promise<HookGroup & { receipt: LedgerReceipt }>;
  /** Deploys the RD core hook into a group, inactive. */
  deployCoreHook(key: string, group: HookGroup, args: CoreHookArguments): Promise<LedgerReceipt>;
  /** Deploys a module for a hook into its group; it serves the hook once installed. `treasury`: `bi.rd.treasury`, for a module that takes it; `wallets`: the ones it carries over from the module it replaces. */
  deployModule(key: string, group: HookGroup, args: { deployer: string; module: HookModule; hook: string; treasury: string; chainId: number; wallets?: string[] }): Promise<LedgerReceipt>;
  /** Deploys the DFABI core hook into a group, inactive. */
  deployDfabiHook(key: string, group: HookGroup, args: DfabiHookArguments): Promise<LedgerReceipt>;
  /** The address of the module a core hook holds in a slot now, read in the group. */
  installedModule(group: HookGroup, hook: string, module: HookModule): Promise<string>;
  /** Everything a policy module of RD says: in all, and of each given Wallet. Two modules that say the same are equal here. */
  rdPolicyState(group: HookGroup, module: string, wallets: string[]): Promise<RdPolicyState>;
  /** The payment queue an obligation module of RD holds for the given Wallets. */
  rdObligationState(group: HookGroup, module: string, wallets: string[]): Promise<RdObligationState>;
  /** Whose turn it is in a payer's queue at `time` (seconds), and which of `ids` policy does not let their payee receive now. */
  rdDebitTurn(group: HookGroup, hook: string, payer: string, time: number, ids: string[]): Promise<{ next: string | null; refusedPayee: string[] }>;
  /** What a lock made under an acceptance still keeps on its way to the payee, and whether it was handed to an atom. */
  rdAcceptance(group: HookGroup, hook: string, acceptance: string): Promise<{ openAmount: string; delegated: boolean }>;
  /** Deploys a Noto in hooks mode whose notary authority on Besu is the group. */
  deployNoto(key: string, args: NotoArguments): Promise<LedgerReceipt>;
  inspectNoto(noto: string): Promise<NotoInspection>;
  /** A method of the core hook or of the module it holds now, from a BI Signing Identity. */
  sendToHook(key: string, group: HookGroup, hook: string, from: string, method: HookMethod, args: unknown[]): Promise<LedgerReceipt>;
  /**
   * A DFABI core hook policy change (spec §6.2): sent as the hook's next `policyVersion`, read when the change is first
   * sent; a change made from a version another change already took is refused (`StalePolicyVersion`). `args` follow the
   * version and the instruction commitment, which is the hash of the key: it names the approved record.
   */
  dfabiPolicyChange(key: string, group: HookGroup, hook: string, from: string, method: DfabiPolicyMethod, args: unknown[]): Promise<LedgerReceipt>;
  hookActive(group: HookGroup, hook: string, kind?: HookKind): Promise<boolean>;
  /**
   * The RD core hook's record of a lock (TransferLocks), from the hook group's private state on this node: its owner and
   * amount as the notary validated them, whether its prepared spend is the burn of an RD Redemption burn-lock, and the
   * delegate the hook accepted. Null for a lock the hook does not hold (never made, or already settled).
   */
  hookLock(group: HookGroup, hook: string, lockId: string): Promise<{ owner: string; amount: string; burn: boolean; delegate: string } | null>;
  /** A Payment Authorization in the RD hook, from the hook group's confirmed private state on this node. */
  paymentAuthorization(group: HookGroup, hook: string, id: string): Promise<{ status: AuthorizationStatus; beneficiary: string; amount: string; lockId: string }>;
  /** A Conversion Reference's status in the RD hook, from the hook group's confirmed private state on this node. */
  conversionReferenceStatus(group: HookGroup, hook: string, key: string): Promise<ReferenceStatus>;
  /** An event's funding and authorization in the RD hook, from the hook group's confirmed private state on this node. */
  eventFunding(group: HookGroup, hook: string, eventId: string): Promise<EventFunding>;
  /** The transaction under an idempotency key, without waiting; null when this node never received it. */
  transaction(key: string): Promise<TransactionState | null>;
  registerInstance(key: string, registry: string, registrar: string, instanceId: string, registration: Registration): Promise<LedgerReceipt>;
  updateRegistryMetadata(key: string, registry: string, registrar: string, instanceId: string, metadata: RegistryMetadata): Promise<LedgerReceipt>;
  /** An authorized status change: the registrar's `TRADING_CLOSED` or `MATURED`, the approver's `COMPROMISED` and, from it, `RETIRED`. */
  setRegistryStatus(key: string, registry: string, registrar: string, instanceId: string, to: RegistryStatus): Promise<LedgerReceipt>;
  registryEntry(registry: string, instanceId: string): Promise<RegistryEntry>;
  /**
   * Instance ids from the registry's `InstanceRegistered` and `StatusChanged` events in blocks from `fromBlock` on, oldest
   * first; `registered` marks the registration.
   */
  registeredInstances(registry: string, fromBlock: number): Promise<{ instanceId: string; blockNumber: number; registered: boolean }[]>;
  /** A Noto mint from a Signing Identity to an owner (`name@node`), with 32 bytes of `data` for the hook. The receipt is progress only. */
  mintNoto(key: string, noto: string, from: string, to: string, amount: string, data: string): Promise<LedgerReceipt>;
  /** A Noto transfer from a local Signing Identity to an owner (`name@node`), with 32 bytes of `data` for the hook. The receipt is progress only. */
  transferNoto(key: string, noto: string, from: string, to: string, amount: string, data: string): Promise<LedgerReceipt>;
  /** `operator` pays from a Wallet that is not its own: the RD hook allows it only for what the Wallet's owner signed for. */
  transferNotoFrom(key: string, noto: string, operator: string, from: string, to: string, amount: string, data: string): Promise<LedgerReceipt>;
  /**
   * BI burns `amount` of a holder's balance (`name@node`), with `data` for the hook, which allows it only as the redemption
   * of a listed holding in the transaction that pays the holder. The receipt is progress only.
   */
  burnNotoFrom(key: string, noto: string, from: string, holder: string, amount: string, data: string): Promise<LedgerReceipt>;
  /** A Noto burn of `amount` of a local Signing Identity's own balance, with 32 bytes of `data` for the hook. The receipt is progress only. */
  burnNoto(key: string, noto: string, from: string, amount: string, data: string): Promise<LedgerReceipt>;
  /** The owner's Noto balance in raw units, from the states this node holds. */
  notoBalance(noto: string, owner: string): Promise<string>;
  /** The Noto's `Transfer` events in confirmed blocks from `fromBlock` on, oldest first. */
  notoTransfers(noto: string, fromBlock: number): Promise<NotoTransfer[]>;
  /**
   * Every coin-moving event of the Noto in confirmed blocks up to `toBlock`, oldest first, with the states they name that
   * this node holds, spent or not, locked or not. On BI's node, which holds the notary, that is every state of the token.
   */
  notoHistory(noto: string, toBlock: number): Promise<NotoHistory>;
  /** The Noto's `LockSpent` and `LockCancelled` events in confirmed blocks from `fromBlock` on, oldest first. */
  notoLockEvents(noto: string, fromBlock: number): Promise<NotoLockEvent[]>;
  /** The outcome of the write submitted under `key`, or undefined if this node holds none. Never submits. */
  receiptOf(key: string): Promise<WriteOutcome | undefined>;

  // The lock lifecycle of a DvP leg (spec §5.0): a lock with its spend prepared → delegateLock, then the delegate's spendLock.
  /**
   * The owner locks `amount` of its balance in one transaction, its spend prepared to `recipients` (for exactly that amount)
   * and its cancel back to itself. `data` tells the hook what the lock is for.
   */
  createTransferLock(key: string, noto: string, owner: string, recipients: UnlockRecipient[], data: string): Promise<PreparedLock>;
  /** `bi.dfabi.minter` prepares the issuance of one Award, named by `data`: its spend mints to `recipients`, its cancel gives nobody anything. */
  createMintLock(key: string, noto: string, minter: string, recipients: UnlockRecipient[], data: string): Promise<PreparedLock>;
  /**
   * RD Redemption (spec §5.4): the owner burn-locks `amount` of its own balance in one transaction, its spend prepared as
   * the burn (no outputs) and its cancel back to itself.
   */
  createBurnLock(key: string, noto: string, owner: string, amount: string): Promise<Omit<PreparedLock, 'spendOutputs'>>;
  /** The owner prepares its lock back to itself (§9.4), the only spend a hook lets it prepare again. */
  prepareUnlock(key: string, noto: string, owner: string, lockId: string, recipients: UnlockRecipient[]): Promise<PreparedLock>;
  /** The owner hands a prepared lock to `delegate` (an address): an atom, or the owner's own Wallet to recover it. */
  delegateLock(key: string, noto: string, owner: string, lockId: string, delegate: string): Promise<LedgerReceipt>;
  /** The lock's delegate submits its prepared `spendLock` or `cancelLock` call on Besu. */
  spendLock(key: string, delegate: string, noto: string, call: string): Promise<LedgerReceipt>;
  notoLock(noto: string, lockId: string): Promise<NotoLock>;
  /** The named Noto states this node holds; a state it does not hold is left out. */
  notoStates(noto: string, ids: string[]): Promise<NotoState[]>;

  // RestrictedAtom (spec §4.5); executors and cancellers are per-atom Signing Identities (§8.6).
  createAtom(
    key: string,
    factory: string,
    from: string,
    settlement: AtomSettlement,
    legs: Omit<PreparedLock, 'receipt'>[],
    executors: string[],
    cancellers: string[],
  ): Promise<{ atom: string; receipt: LedgerReceipt }>;
  /** The atoms `factory`'s `AtomDeployed` events in one transaction name: how a party proves the factory deployed an atom. */
  atomsDeployed(factory: string, transactionHash: string): Promise<string[]>;
  atom(address: string): Promise<Atom>;
  executeAtom(key: string, atom: string, executor: string): Promise<LedgerReceipt>;
  cancelAtom(key: string, atom: string, canceller: string): Promise<LedgerReceipt>;
  /** A canceller runs a cancelled atom's release `index` again (spec §9.3, "release failed"). */
  retryRelease(key: string, atom: string, canceller: string, index: number): Promise<LedgerReceipt>;
  /**
   * Canonical Noto supply, including locked, from the confirmed unspent states this node holds (status `confirmed` excludes spent ones). On BI's node, which holds
   * the notary, that is every state of the token.
   */
  notoSupply(noto: string): Promise<Supply>;
  /** A core hook's mirror (#76): its `totalSupply` and each given owner's holding, whatever it may do with it. Derived, never canonical. */
  hookMirror(group: HookGroup, hook: string, owners: string[]): Promise<{ totalSupply: string; balances: Record<string, string> }>;
  /** What the RD hook counts against its limits: all RD, and what it `held` for a Wallet, its locked and incoming RD included. */
  rdHoldings(group: HookGroup, hook: string, wallet: string): Promise<{ totalSupply: string; held: string }>;
  /** The locks a core hook's mirror holds as delegated (spec §9.6), from the group's confirmed private state on this node. */
  delegatedLocks(group: HookGroup, hook: string): Promise<string[]>;
  /**
   * The events a private transaction in a hook group emitted, each with the contract that emitted it (spec §7.4, T34-B),
   * decoded by the hook group's ABI; `name` is null for an event no group contract declares.
   */
  hookEvents(transactionId: string): Promise<{ address: string; name: string | null }[]>;

  // The lease guard (spec §9.6).
  /** BI's lease Signing Identity renews the lease for `validForSeconds` from Besu time now. */
  renewLease(key: string, guard: string, keeper: string, validForSeconds: number): Promise<LedgerReceipt>;
  /** The Besu time, in seconds, until which the lease holds; 0 before its first renewal. */
  leaseValidUntil(guard: string): Promise<number>;
}

/** ABI and creation bytecode exported from contracts/ (contracts/export-artifacts.sh). */
const artifact = (name: string) =>
  JSON.parse(readFileSync(new URL(`../contracts/${name}.json`, import.meta.url), 'utf8')) as { abi: JsonFragment[]; bytecode: string };
const coreHook = artifact('RdCoreHook');
const dfabiHook = artifact('DfabiCoreHook');
const assetRegistry = artifact('AssetRegistry');
const leaseGuard = artifact('LeaseGuard');
const modules = Object.fromEntries((Object.keys(hookModules) as HookModule[]).map((name) => [name, artifact(name)])) as Record<HookModule, ReturnType<typeof artifact>>;
const groupContracts = { RdCoreHook: coreHook, DfabiCoreHook: dfabiHook, ...modules };
/** Every contract a hook group holds. */
const groupAbi = Object.values(groupContracts).flatMap((c) => c.abi);
/** Every event a hook group's contracts declare, once per signature. */
const groupEvents = new Interface([...new Map(groupAbi.filter((e) => e.type === 'event').map((e) => [`${e.name}(${(e.inputs ?? []).map((i) => i.type).join(',')})`, e])).values()]);
const atomFactory = artifact('RestrictedAtomFactory');
const restrictedAtom = artifact('RestrictedAtom');
/** SettlementDeadlineGuard.checkAtom, the operation the factory writes first into every atom. */
const guardCheck = new Interface(['function checkAtom(uint8 kind, bytes32 seriesInstance, bytes32 rdInstance, uint64 deadline, uint64 createdAt)']);
const fragment = (abi: JsonFragment[], name: string) => {
  const found = abi.find((e) => e.name === name || (name === 'constructor' && e.type === 'constructor'));
  if (!found) throw new Error(`no ${name} in ABI`);
  return found;
};

/** SettlementDeadlineGuard's errors (spec §4.6): not in an exported artifact, the guard is deployed by the S3 fixture and CI. */
const guardErrors = ['InstanceNotRegistered(bytes32)', 'InstanceCompromised(bytes32)', 'InstanceSuspended(bytes32)', 'NotReached()', 'DeadlinePassed()', 'TradingCutoffPassed()', 'InsideFreezeWindow()', 'NotMatured()'];
/** Error by selector, for every error of our contracts a settlement can revert with. */
const errorsBySelector = new Map(
  [...guardErrors, ...[...Object.values(groupContracts), atomFactory, restrictedAtom, leaseGuard, artifact('AwardPayments'), artifact('MandateGuard')].flatMap((a) => new Interface(a.abi).fragments.filter((f) => f.type === 'error').map((f) => f.format('sighash')))].map(
    (signature) => [eventTopic(signature).slice(0, 10), ErrorFragment.from(`error ${signature}`)],
  ),
);

/**
 * A failure text with each raw error selector named: Paladin reports a revert it has no ABI for as
 * `PD012221: No error ABI available to decode 0x33d29c8c`, which becomes `… 0x33d29c8c (TradingCutoffPassed)`. An error with
 * arguments comes with them behind its selector, and becomes `0x… (BelowMinimum(3))`.
 */
/**
 * Whether a write failed because the ledger refused it: the adapter's submit throws "<key>: reverted: …" for a failed
 * receipt, and the node's PD012216 or PD012221 for a public transaction whose gas estimate reverts, which it never sends.
 * Anything else (node down, no receipt yet) is not a refusal and is tried again.
 */
export const isLedgerRevert = (err: unknown): boolean => err instanceof Error && (/(^|: )(reverted: |PD012216|PD012221)/.test(err.message) || isLedgerRevert(err.cause));

export const namedReverts = (failure: string) =>
  failure.replace(/(0x[0-9a-fA-F]{8})((?:[0-9a-fA-F]{64})*)\b(?! \()/g, (data: string, selector: string, args: string) => {
    const error = errorsBySelector.get(selector.toLowerCase());
    if (!error || (error.inputs.length > 0) !== (args !== '')) return data;
    return `${selector} (${error.name}${args && `(${AbiCoder.defaultAbiCoder().decode(error.inputs, `0x${args}`).join(', ')})`})`;
  });

// Upstream v1.0.1-rc.2 public ABI the adapter reads: Noto's configuration.
const notoBuildConfig = { type: 'function', name: 'buildConfig', stateMutability: 'view', inputs: [{ name: 'data', type: 'bytes' }], outputs: [{ name: '', type: 'bytes' }] };
const instanceRegisteredTopic = eventTopic('InstanceRegistered(bytes32,string,address,address,address)');
const statusChangedTopic = eventTopic('StatusChanged(bytes32,uint8,uint8)');
const notoPrivateAbi = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk/build/domains/abis/INotoPrivate.json').abi as JsonFragment[];
const notoPublic = new Interface(createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk/build/domains/abis/INoto.json').abi as JsonFragment[]);
/** The outputs of a Noto spend or cancel: `NotoSpendLockArgs` (txId, inputs, outputs, data, proof). */
const spendOutputs = (args: string) => (AbiCoder.defaultAbiCoder().decode(['(bytes32,bytes32[],bytes32[],bytes,bytes)'], args)[0][2] as string[]).map(String);
/** A Noto `spendLock` or `cancelLock` call: its lock and its encoded arguments. */
function lockCall(call: string) {
  const parsed = notoPublic.parseTransaction({ data: call });
  if (parsed?.name !== 'spendLock' && parsed?.name !== 'cancelLock') throw new Error('not a Noto spendLock or cancelLock call');
  const [lockId, args, data] = parsed.args.map(String) as [string, string, string];
  return { name: parsed.name, lockId, args, data };
}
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
// ILockableCapability's end of a lock, which Noto emits on its delegate's spendLock or cancelLock.
const lockEndEvent = (name: 'LockSpent' | 'LockCancelled') => ({
  type: 'event',
  name,
  anonymous: false,
  inputs: [
    { name: 'lockId', type: 'bytes32', indexed: true },
    { name: 'spender', type: 'address', indexed: true },
    { name: 'data', type: 'bytes', indexed: false },
  ],
});
const lockEndEvents = [lockEndEvent('LockSpent'), lockEndEvent('LockCancelled')];
/** Every Noto event that consumes or creates coin states (v1.0.0): what a replay of the state set needs. */
const coinEventAbi = [notoTransferEvent, ...['NotoLockCreated', 'NotoLockSpent', 'NotoLockCancelled'].map((name) => JSON.parse(notoPublic.getEvent(name)!.format('json')) as JsonFragment)];
const coinEventTopics = [notoTransferTopic, ...['NotoLockCreated', 'NotoLockSpent', 'NotoLockCancelled'].map((name) => notoPublic.getEvent(name)!.topicHash)];
const historyPage = 1000;
/** The RD core hook's recorded spend of a burn-lock: the hash of no recipients (RdCoreHook.onCreateBurnLock). */
const burnSpend = keccak256(AbiCoder.defaultAbiCoder().encode(['tuple(address to,uint256 amount)[]'], [[]]));

/** The SDK's ABI type, from its CommonJS copy of ethers. */
type SdkAbi = NonNullable<ITransactionInput['abi']>;

/** The obligation module's first version asked for no time. */
const firstQueueAbi = [{ type: 'function', name: 'next', stateMutability: 'view', inputs: [{ name: 'payer', type: 'address' }], outputs: [{ name: '', type: 'bytes32' }] }];

/** Calls never sign; they still name a sender, which the node resolves like any other. */
const caller = 'rd-v2.query';
const receiptWaitMs = 120_000;
/** Noto coin and locked coin schemas: their states hold an owner and an amount. */
const coinSchema = /^type=Noto(Locked)?Coin\(/;
// ponytail: one query per schema; a token with more unspent states than this fails the read rather than undercount.
const stateLimit = 10_000;

type Receipt = {
  success: boolean;
  transactionHash: string;
  blockNumber: number | string;
  contractAddress?: string;
  failureMessage?: string;
  domainReceipt?: { receipt?: { contractAddress?: string; logs?: { address: string; topics: string[]; data: string }[] }; lockInfo?: { lockId: string; unlockCall?: string; cancelCall?: string } };
};

/** Call outputs carry bytes and addresses as hex without the 0x prefix. */
const hex = (value: unknown) => {
  const text = String(value);
  return text.startsWith('0x') ? text : `0x${text}`;
};
/** Addresses and hashes compare as lowercase hex. */
const lower = (value: unknown) => hex(value).toLowerCase();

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
      if (!receipt.success) throw new Error(`reverted: ${namedReverts(receipt.failureMessage ?? '')}`);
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
  const atomsDeployed = async (factory: string, transactionHash: string) => {
    const events = (await client.bidx.decodeTransactionEvents(transactionHash, [fragment(atomFactory.abi, 'AtomDeployed')] as SdkAbi, '')) as {
      address: string;
      data?: { addr?: string };
    }[];
    return events.filter((e) => e.address.toLowerCase() === factory.toLowerCase() && e.data?.addr).map((e) => lower(e.data!.addr!));
  };
  const sendPublic = (key: string, from: string, to: string, abi: JsonFragment, data: Record<string, unknown>) =>
    submit(key, () => client.ptx.sendTransaction({ idempotencyKey: key, type: TransactionType.PUBLIC, abi: [abi] as SdkAbi, function: abi.name, from, to, data }));
  const sendNoto = (key: string, noto: string, from: string, fn: string, data: Record<string, unknown>) =>
    submit(key, () => client.ptx.sendTransaction({ idempotencyKey: key, type: TransactionType.PRIVATE, abi: notoPrivateAbi as SdkAbi, function: fn, to: noto, from, data }));
  /** Reads a contract of a hook group on this node. */
  const callGroup = async (group: HookGroup, to: string, abi: JsonFragment[], name: string, input: unknown[] = []) =>
    firstOutput(await client.pgroup.call({ domain: 'pente', group: group.id, from: caller, to, function: fragment(abi, name), input }));
  const moduleAddress = async (group: HookGroup, hook: string, module: HookModule) => lower(await callGroup(group, hook, coreHook.abi, 'moduleOf', [moduleSlot(module)]));
  /** Reads the module the hook holds now: one may have replaced another. */
  const callModule = async (group: HookGroup, hook: string, module: HookModule, name: string, input: unknown[]) =>
    callGroup(group, await moduleAddress(group, hook, module), modules[module].abi, name, input);
  const deployInGroup = async (key: string, group: HookGroup, from: string, contract: ReturnType<typeof artifact>, input: Record<string, unknown>) => {
    const { id, receipt } = await submit(key, () =>
      client.pgroup.sendTransaction({ idempotencyKey: key, domain: 'pente', group: group.id, from, bytecode: contract.bytecode, function: fragment(contract.abi, 'constructor'), input }),
    );
    return ledgerReceipt(id, receipt, receipt.domainReceipt?.receipt?.contractAddress);
  };
  const commonConfiguration = async ({ registry, leaseGuard, mandateGuard, awardPayments, instanceId, ...args }: CommonHookArguments) => {
    const [notary, policyAdmin, approver, keyRecovery, recovery] = await Promise.all([args.notary, args.policyAdmin, args.approver, args.keyRecovery, args.recovery].map(resolve));
    return { notary, policyAdmin, approver, keyRecovery, recovery, registry, leaseGuard, mandateGuard, awardPayments, instanceId };
  };
  /** A lock made with its spend, from the receipt that names both its calls. */
  const preparedLock = (key: string, noto: string, { id, receipt }: { id: string; receipt: Receipt }): PreparedLock => {
    const { lockId, unlockCall, cancelCall } = receipt.domainReceipt?.lockInfo ?? {};
    if (!lockId || !unlockCall || !cancelCall) throw new Error(`${key}: the receipt names no prepared lock`);
    return { noto, lockId: lower(lockId), spendCall: unlockCall, cancelCall, spendOutputs: spendOutputs(lockCall(unlockCall).args), receipt: ledgerReceipt(id, receipt) };
  };
  let coinSchemaId: Promise<string> | undefined;
  const notoCoinSchema = async () => {
    const schemas = (await client.pstate.listSchemas('noto')) as { id: string; signature: string }[];
    const coin = schemas.find((s) => s.signature.startsWith('type=NotoCoin('));
    if (!coin) throw new Error('the node has no NotoCoin schema');
    return coin.id;
  };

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

    async signDigest(signingIdentity, digest) {
      const signature = await client.keymgr.sign(signingIdentity, Algorithms.ECDSA_SECP256K1, Verifiers.ETH_ADDRESS, SignPayloads.OPAQUE_TO_RSV, digest).catch((err: unknown) => {
        throw new Error(`${signingIdentity} could not sign: ${problemOf(err)}`);
      });
      return Signature.from(hex(signature)).serialized;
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
      const [common, minter, conversionRegistrar, redemptionDelegate, servicer, operator] = await Promise.all([
        commonConfiguration(args),
        ...[args.minter, args.conversionRegistrar, args.redemptionDelegate, args.couponServicer, args.operator].map(resolve),
      ]);
      return deployInGroup(key, group, args.deployer, coreHook, { c: { common, minter, conversionRegistrar, redemptionDelegate, servicer, operator } });
    },

    async deployModule(key, group, { deployer, module, hook, treasury, chainId, wallets = [] }) {
      const given: Record<string, unknown> = { core_: hook, treasury_: await resolve(treasury), chainId, chainId_: chainId, wallets_: wallets };
      const inputs = fragment(modules[module].abi, 'constructor').inputs ?? [];
      return deployInGroup(key, group, deployer, modules[module], Object.fromEntries(inputs.map(({ name }) => [name!, given[name!]])));
    },

    async deployDfabiHook(key, group, args) {
      const [common, minter, servicer, redeemer] = await Promise.all([commonConfiguration(args), ...[args.minter, args.couponServicer, args.redeemer].map(resolve)]);
      const { guard, rdInstance, denomination } = args;
      return deployInGroup(key, group, args.deployer, dfabiHook, { c: { common, minter, servicer, redeemer, guard, rdInstance, denomination } });
    },

    installedModule: moduleAddress,

    async rdPolicyState(group, module, wallets) {
      const read = (name: string, input: unknown[] = []) => callGroup(group, module, modules.RdPolicy.abi, name, input);
      const flag = async (name: string, input: unknown[] = []) => String(await read(name, input)) === 'true';
      const limits = (wallet: string) =>
        Promise.all(
          [0, 1, 2, 3, 4].map(async (type) => {
            const { min, max } = (await read('limitOf', [wallet, type])) as { min: string | number; max: string | number };
            return { min: BigInt(min).toString(), max: BigInt(max).toString() };
          }),
        );
      const [policyVersion, paused, conversionPaused, marketOpen, common] = await Promise.all([read('policyVersion'), flag('paused'), flag('conversionPaused'), flag('marketOpen'), limits(ZeroAddress)]);
      const state: RdPolicyState = { policyVersion: Number(policyVersion), paused, conversionPaused, marketOpen, limits: common, wallets: {} };
      for (const wallet of wallets) {
        const [frozen, suspended, eligible, registered, biWallet] = await Promise.all(['frozen', 'suspended', 'eligible', 'registered', 'biWallet'].map((name) => flag(name, [wallet])));
        state.wallets[lower(wallet)] = { frozen: frozen!, suspended: suspended!, eligible: eligible!, registered: registered!, biWallet: biWallet!, limits: await limits(wallet) };
      }
      return state;
    },

    async rdObligationState(group, module, wallets) {
      const read = (name: string, input: unknown[] = []) => callGroup(group, module, modules.RdObligation.abi, name, input);
      const known = await read('knowsAcceptances').catch(() => false);
      const state: RdObligationState = { reached: '0', lastSequence: '0', waiting: {} };
      if (String(known) !== 'true') {
        // The first version, which is replaced only while nothing waits in it.
        for (const wallet of wallets) {
          const first = hex(await callGroup(group, module, firstQueueAbi, 'next', [wallet]));
          if (BigInt(first) !== 0n) state.waiting[lower(wallet)] = [first];
        }
        return state;
      }
      state.reached = String(BigInt(String(await read('reached'))));
      state.lastSequence = String(BigInt(String(await read('lastSequence'))));
      for (const wallet of wallets) {
        const ids = ((await read('waitingOf', [wallet])) as string[]).map(lower);
        if (!ids.length) continue;
        const entries = await Promise.all(ids.map(async (id) => JSON.stringify([id, await read('obligation', [id]), String(await read('orderChanges', [id]))])));
        state.waiting[lower(wallet)] = entries.sort();
      }
      return state;
    },

    async rdDebitTurn(group, hook, payer, time, ids) {
      const queue = await moduleAddress(group, hook, 'RdObligation');
      const read = (name: string, input: unknown[]) => callGroup(group, queue, modules.RdObligation.abi, name, input);
      const [next, takes] = await Promise.all([read('next', [payer, time]), Promise.all(ids.map((id) => read('payeeTakes', [id])))]);
      return { next: BigInt(hex(next)) ? lower(next) : null, refusedPayee: ids.filter((_, i) => String(takes[i]) !== 'true') };
    },

    async rdAcceptance(group, hook, acceptance) {
      const openAmount = BigInt(String(await callModule(group, hook, 'RdObligation', 'openAmount', [acceptance]))).toString();
      if (openAmount === '0') return { openAmount, delegated: false };
      const { lockId } = (await callModule(group, hook, 'RdObligation', 'acceptanceOf', [acceptance])) as { lockId: string };
      const { delegate } = (await callGroup(group, hook, coreHook.abi, 'lockOf', [hex(lockId)])) as { delegate: string };
      return { openAmount, delegated: BigInt(hex(delegate)) !== 0n };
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

    async inspectNoto(noto) {
      const config = hex(await callPublic(noto, notoBuildConfig, { data: '0x' }));
      // NotoConfig_V1 behind its 4-byte config id: name, symbol, decimals, notary, variant, data.
      const [name, symbol, , notary] = AbiCoder.defaultAbiCoder().decode(['string', 'string', 'uint8', 'address', 'uint64', 'bytes'], dataSlice(config, 4));
      return { name, symbol, notary };
    },

    async sendToHook(key, group, hook, from, method, args) {
      const contract = hookMethods[method];
      const fn = fragment(groupContracts[contract].abi, named[method] ?? method);
      const { id, receipt } = await submit(key, async () => {
        const to = contract in modules ? await moduleAddress(group, hook, contract as HookModule) : hook;
        return client.pgroup.sendTransaction({ idempotencyKey: key, domain: 'pente', group: group.id, from, to, function: fn, input: args });
      });
      return ledgerReceipt(id, receipt);
    },

    async dfabiPolicyChange(key, group, hook, from, method, args) {
      const { id, receipt } = await submit(key, async () => {
        const version = BigInt(String(await callGroup(group, hook, dfabiHook.abi, 'policyVersion')));
        return client.pgroup.sendTransaction({
          idempotencyKey: key,
          domain: 'pente',
          group: group.id,
          from,
          to: hook,
          function: fragment(dfabiHook.abi, method),
          input: [(version + 1n).toString(), eventTopic(key), ...args],
        });
      });
      return ledgerReceipt(id, receipt);
    },

    async hookMirror(group, hook, owners) {
      const read = async (name: string, input: unknown[]) => BigInt(String(await callGroup(group, hook, coreHook.abi, name, input))).toString();
      const balances: Record<string, string> = {};
      for (const owner of owners) balances[owner] = await read('holdingOf', [owner]);
      return { totalSupply: await read('totalSupply', []), balances };
    },

    async rdHoldings(group, hook, wallet) {
      const read = async (name: string, input: unknown[]) => BigInt(String(await callGroup(group, hook, coreHook.abi, name, input)));
      const held = (await read('holdingOf', [wallet])) + (await read('incomingOf', [wallet]));
      return { totalSupply: String(await read('totalSupply', [])), held: String(held) };
    },

    async delegatedLocks(group, hook) {
      return ((await callGroup(group, hook, coreHook.abi, 'delegatedLocks')) as string[]).map(hex);
    },

    async hookEvents(transactionId) {
      const receipt = (await client.pollForReceipt(transactionId, receiptWaitMs, true)) as Receipt | undefined;
      return (receipt?.domainReceipt?.receipt?.logs ?? []).map((log) => {
        let name: string | null = null;
        try {
          name = groupEvents.parseLog({ topics: log.topics, data: log.data })?.name ?? null;
        } catch {
          // an event no group contract declares
        }
        return { address: lower(log.address), name };
      });
    },

    async renewLease(key, guard, keeper, validForSeconds) {
      const { id, receipt } = await sendPublic(key, keeper, guard, fragment(leaseGuard.abi, 'renew'), { validFor: validForSeconds });
      return ledgerReceipt(id, receipt);
    },

    async leaseValidUntil(guard) {
      return Number(await callPublic(guard, fragment(leaseGuard.abi, 'validUntil'), {}));
    },

    async hookActive(group, hook, kind = 'rd') {
      const result = await (kind === 'rd' ? callGroup(group, hook, coreHook.abi, 'active') : callGroup(group, hook, dfabiHook.abi, 'status'));
      // A DFABI hook leaves DEPLOYED only by its activation.
      return kind === 'rd' ? String(result) === 'true' : registryStatuses[Number(result)] !== 'DEPLOYED';
    },

    async hookLock(group, hook, lockId) {
      const lock = (await callGroup(group, hook, coreHook.abi, 'lockOf', [lockId])) as { owner: string; amount: string | number; spend: string; delegate: string };
      if (/^(0x)?0*$/.test(String(lock.owner))) return null;
      return { owner: lower(lock.owner), amount: BigInt(lock.amount).toString(), burn: lower(lock.spend) === burnSpend, delegate: lower(lock.delegate) };
    },

    async paymentAuthorization(group, hook, id) {
      const a = (await callModule(group, hook, 'RdServicing', 'paymentAuthorization', [id])) as { status: string | number; beneficiary: string; amount: string | number; lockId: string };
      return { status: authorizationStatuses[Number(a.status)]!, beneficiary: lower(a.beneficiary), amount: BigInt(a.amount).toString(), lockId: lower(a.lockId) };
    },

    async conversionReferenceStatus(group, hook, key) {
      const reference = (await callGroup(group, hook, coreHook.abi, 'conversionReference', [key])) as { status: string | number };
      return referenceStatuses[Number(reference.status)]!;
    },

    async eventFunding(group, hook, eventId) {
      const f = (await callModule(group, hook, 'RdServicing', 'funding', [eventId])) as { wallet: string; amount: string | number; reserved: string | number; commitment: string };
      return { wallet: lower(f.wallet), amount: BigInt(f.amount).toString(), reserved: BigInt(f.reserved).toString(), commitment: hex(f.commitment) };
    },

    async transaction(key) {
      try {
        const existing = (await client.ptx.getTransactionByIdempotencyKey(key)) as { id: string } | null;
        if (!existing) return null;
        const receipt = (await client.ptx.getTransactionReceipt(existing.id)) as Receipt | null;
        if (!receipt) return { status: 'pending' };
        return receipt.success ? { status: 'success', receipt: ledgerReceipt(existing.id, receipt) } : { status: 'failed', failure: namedReverts(receipt.failureMessage ?? 'reverted') };
      } catch (err) {
        // eslint-disable-next-line preserve-caught-error -- the cause is an SDK error, a shape that stays inside the adapter
        throw new Error(`${key}: ${problemOf(err)}`);
      }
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
          suspended: String(m.suspended) === 'true',
        },
      };
    },

    async registeredInstances(registry, fromBlock) {
      // ponytail: up to 1000 events per poll; the checkpoint moves past them and the next poll takes the rest.
      const query = (topic: string) =>
        client.bidx.queryIndexedEvents({ eq: [{ field: 'signature', value: topic }], gte: [{ field: 'blockNumber', value: fromBlock }], sort: ['blockNumber', 'logIndex'], limit: 1000 }) as Promise<
          { transactionHash: string; blockNumber: number }[]
        >;
      // A status change (spec §5.11) is discovered like a registration, so every backend reflects it at its next poll.
      const events = [...(await query(instanceRegisteredTopic)), ...(await query(statusChangedTopic))].sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));
      const found: { instanceId: string; blockNumber: number; registered: boolean }[] = [];
      for (const hash of new Set(events.map((e) => e.transactionHash))) {
        const decoded = (await client.bidx.decodeTransactionEvents(hash, assetRegistry.abi as SdkAbi, '')) as {
          address: string;
          blockNumber: number;
          soliditySignature?: string;
          data?: { instanceId?: string };
        }[];
        for (const e of decoded) {
          const registered = e.soliditySignature?.startsWith('event InstanceRegistered') ?? false;
          if (e.address.toLowerCase() === registry.toLowerCase() && (registered || e.soliditySignature?.startsWith('event StatusChanged')) && e.data?.instanceId) {
            found.push({ instanceId: hex(e.data.instanceId), blockNumber: Number(e.blockNumber), registered });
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

    async transferNoto(key, noto, from, to, amount, data) {
      const { id, receipt } = await sendNoto(key, noto, from, 'transfer', { to, amount, data });
      return ledgerReceipt(id, receipt);
    },

    async transferNotoFrom(key, noto, operator, from, to, amount, data) {
      const { id, receipt } = await sendNoto(key, noto, operator, 'transferFrom', { from, to, amount, data });
      return ledgerReceipt(id, receipt);
    },

    async burnNoto(key, noto, from, amount, data) {
      const { id, receipt } = await sendNoto(key, noto, from, 'burn', { amount, data });
      return ledgerReceipt(id, receipt);
    },

    async burnNotoFrom(key, noto, from, holder, amount, data) {
      const { id, receipt } = await sendNoto(key, noto, from, 'burnFrom', { from: holder, amount, data });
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

    async notoHistory(noto, toBlock) {
      // Every transaction with one of the coin-moving events, any Noto: the index filters by signature, not by address.
      const hashes = new Set<string>();
      for (const signature of coinEventTopics) {
        for (let from = 0; ; ) {
          const page = (await client.bidx.queryIndexedEvents({
            eq: [{ field: 'signature', value: signature }],
            gte: [{ field: 'blockNumber', value: from }],
            lte: [{ field: 'blockNumber', value: toBlock }],
            sort: ['blockNumber', 'transactionIndex', 'logIndex'],
            limit: historyPage,
          })) as { transactionHash: string; blockNumber: number }[];
          for (const e of page) hashes.add(e.transactionHash);
          if (page.length < historyPage) break;
          // The last block is read again (the set keeps each transaction once): a page may cut it off.
          const last = Number(page.at(-1)!.blockNumber);
          if (last === from) throw new Error(`more than ${historyPage} Noto events in block ${from}: history not read`);
          from = last;
        }
      }
      const events: NotoCoinEvent[] = [];
      for (const hash of hashes) {
        const decoded = (await client.bidx.decodeTransactionEvents(hash, coinEventAbi as SdkAbi, '')) as {
          address: string;
          blockNumber: number;
          transactionIndex: number;
          logIndex: number;
          transactionHash: string;
          soliditySignature?: string;
          data?: { inputs?: string[]; outputs?: string[]; contents?: string[]; lockId?: string };
        }[];
        for (const e of decoded) {
          if (e.address.toLowerCase() !== noto.toLowerCase() || !e.data) continue;
          const name = ['NotoLockCreated', 'NotoLockSpent', 'NotoLockCancelled'].find((n) => e.soliditySignature?.includes(`${n}(`)) ?? 'Transfer';
          events.push({
            transactionHash: lower(e.transactionHash ?? hash),
            blockNumber: Number(e.blockNumber),
            transactionIndex: Number(e.transactionIndex),
            logIndex: Number(e.logIndex),
            inputs: (e.data.inputs ?? []).map(lower),
            outputs: (e.data.outputs ?? []).map(lower),
            lockedOutputs: (name === 'NotoLockCreated' ? (e.data.contents ?? []) : []).map(lower),
            ...(name === 'NotoLockSpent' || name === 'NotoLockCancelled' ? { endsLock: lower(e.data.lockId) } : {}),
          });
        }
      }
      events.sort((a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex);
      // The data of every state the events name, coin or locked coin, spent or not.
      const ids = [...new Set(events.flatMap((e) => [...e.outputs, ...e.lockedOutputs]))];
      const schemas = ((await client.pstate.listSchemas('noto')) as { id: string; signature: string }[]).filter((s) => coinSchema.test(s.signature));
      const states: NotoHistory['states'] = {};
      for (let i = 0; i < ids.length; i += historyPage) {
        const batch = ids.slice(i, i + historyPage);
        for (const schema of schemas) {
          const found = (await client.pstate.queryContractStates('noto', noto, schema.id, { limit: batch.length, in: [{ field: '.id', values: batch }] }, 'all')) as {
            id: string;
            data: { owner: string; amount: string | number };
          }[];
          for (const st of found) states[lower(st.id)] = { owner: lower(st.data.owner), amount: BigInt(st.data.amount).toString() };
        }
      }
      return { events, states };
    },

    async notoLockEvents(noto, fromBlock) {
      // ponytail: up to 1000 events of each kind per poll, as notoTransfers; the caller's checkpoint re-reads from the last block.
      const events = (
        await Promise.all(
          ['LockSpent(bytes32,address,bytes)', 'LockCancelled(bytes32,address,bytes)'].map((signature) =>
            client.bidx.queryIndexedEvents({ eq: [{ field: 'signature', value: eventTopic(signature) }], gte: [{ field: 'blockNumber', value: fromBlock }], limit: 1000 }),
          ),
        )
      ).flat() as { transactionHash: string }[];
      const found: NotoLockEvent[] = [];
      for (const hash of new Set(events.map((e) => e.transactionHash))) {
        const decoded = (await client.bidx.decodeTransactionEvents(hash, lockEndEvents as SdkAbi, '')) as {
          address: string;
          blockNumber: number;
          logIndex: number;
          transactionHash: string;
          soliditySignature?: string;
          data?: { lockId?: string; spender?: string };
        }[];
        for (const e of decoded) {
          if (e.address.toLowerCase() !== noto.toLowerCase() || !e.data?.lockId) continue;
          found.push({
            noto,
            transactionHash: hex(e.transactionHash ?? hash),
            blockNumber: Number(e.blockNumber),
            logIndex: Number(e.logIndex),
            lockId: lower(e.data.lockId),
            spender: lower(e.data.spender),
            outcome: e.soliditySignature?.includes('LockCancelled') ? 'cancelled' : 'spent',
          });
        }
      }
      return found.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    },

    async receiptOf(key) {
      const existing = (await client.ptx.getTransactionByIdempotencyKey(key)) as { id: string } | null;
      if (!existing) return undefined;
      const receipt = (await client.ptx.getTransactionReceipt(existing.id)) as Receipt | null;
      if (!receipt) return { status: 'pending' };
      return receipt.success ? { status: 'success', receipt: ledgerReceipt(existing.id, receipt) } : { status: 'failed', failure: namedReverts(receipt.failureMessage ?? 'reverted') };
    },

    async createTransferLock(key, noto, owner, recipients, data) {
      return preparedLock(key, noto, await sendNoto(key, noto, owner, 'createTransferLock', { from: owner, recipients, unlockData: '0x', data }));
    },

    async createMintLock(key, noto, minter, recipients, data) {
      return preparedLock(key, noto, await sendNoto(key, noto, minter, 'createMintLock', { recipients, unlockData: '0x', data }));
    },

    async createBurnLock(key, noto, owner, amount) {
      const { id, receipt } = await sendNoto(key, noto, owner, 'createBurnLock', { from: owner, amount, unlockData: '0x', data: '0x' });
      const { lockId, unlockCall, cancelCall } = receipt.domainReceipt?.lockInfo ?? {};
      if (!lockId || !unlockCall || !cancelCall) throw new Error(`${key}: the receipt names no burn-lock`);
      return { noto, lockId: lower(lockId), spendCall: unlockCall, cancelCall, receipt: ledgerReceipt(id, receipt) };
    },

    async prepareUnlock(key, noto, owner, lockId, recipients) {
      const { id, receipt } = await sendNoto(key, noto, owner, 'prepareUnlock', { lockId, from: owner, recipients, unlockData: '0x', data: '0x' });
      const { unlockCall, cancelCall } = receipt.domainReceipt?.lockInfo ?? {};
      if (!unlockCall || !cancelCall) throw new Error(`${key}: the receipt names no prepared calls`);
      return { noto, lockId, spendCall: unlockCall, cancelCall, spendOutputs: spendOutputs(lockCall(unlockCall).args), receipt: ledgerReceipt(id, receipt) };
    },

    async delegateLock(key, noto, owner, lockId, delegate) {
      const { id, receipt } = await sendNoto(key, noto, owner, 'delegateLock', { lockId, delegate, data: '0x' });
      return ledgerReceipt(id, receipt);
    },

    async spendLock(key, delegate, noto, call) {
      const { name, lockId, args, data } = lockCall(call);
      const fn = notoPublic.getFunction(name)!.format('json');
      const { id, receipt } = await sendPublic(key, delegate, noto, JSON.parse(fn) as JsonFragment, {
        lockId,
        [name === 'spendLock' ? 'spendArgs' : 'cancelArgs']: args,
        data,
      });
      return ledgerReceipt(id, receipt);
    },

    async notoLock(noto, lockId) {
      const fn = (name: string) => JSON.parse(notoPublic.getFunction(name)!.format('json')) as JsonFragment;
      if (String(await callPublic(noto, fn('isLockActive'), { lockId })) !== 'true') return { active: false };
      // Besu answers the commitment without 0x; zero until the unlock is prepared.
      const info = (await callPublic(noto, fn('getLock'), { lockId })) as { spender: string; spendCommitment: string };
      return { active: true, spender: lower(info.spender), prepared: !/^(0x)?0*$/.test(String(info.spendCommitment)) };
    },

    async notoStates(noto, ids) {
      if (!ids.length) return [];
      const schema = await (coinSchemaId ??= notoCoinSchema());
      const query = (status: 'all' | 'confirmed' | 'spent') =>
        client.pstate.queryContractStates('noto', noto, schema, { limit: ids.length, in: [{ field: '.id', values: ids }] }, status) as Promise<
          { id: string; data: { owner: string; amount: string | number } }[]
        >;
      const [all, confirmed, spent] = await Promise.all([query('all'), query('confirmed'), query('spent')]);
      const has = (list: { id: string }[], id: string) => list.some((s) => s.id === id);
      return all.map((s) => ({
        id: s.id,
        owner: lower(s.data.owner),
        amount: BigInt(s.data.amount).toString(),
        confirmed: has(confirmed, s.id) || has(spent, s.id),
        spent: has(spent, s.id),
      }));
    },

    async createAtom(key, factory, from, settlement, legs, executors, cancellers) {
      const { id, receipt } = await sendPublic(key, from, factory, fragment(atomFactory.abi, 'create'), {
        settlement: { ...settlement, kind: atomKinds.indexOf(settlement.kind) },
        legs: legs.map((l) => ({ contractAddress: l.noto, callData: l.spendCall })),
        releases: legs.map((l) => ({ contractAddress: l.noto, lockId: l.lockId, callData: l.cancelCall })),
        executors,
        cancellers,
      });
      const [deployed] = await atomsDeployed(factory, receipt.transactionHash);
      if (!deployed) throw new Error(`${key}: no AtomDeployed event`);
      return { atom: deployed, receipt: ledgerReceipt(id, receipt) };
    },

    atomsDeployed,

    async atom(address) {
      const read = (name: string) => callPublic(address, fragment(restrictedAtom.abi, name), {});
      const [status, commitment, operations, cancelOperations, executors, cancellers] = await Promise.all(
        ['status', 'commitment', 'getOperations', 'getCancelOperations', 'getExecutors', 'getCancellers'].map(read),
      );
      // Operation 0 is the settlement guard call the factory wrote; every later one is a leg's spendLock.
      const [guardOp, ...legOps] = operations as { contractAddress: string; callData: string }[];
      const [kind, seriesInstance, rdInstance, deadline, createdAt] = guardCheck.decodeFunctionData('checkAtom', hex(guardOp!.callData)).map(String) as string[];
      const legs = legOps.map((op) => {
        const call = hex(op.callData);
        const decoded = lockCall(call);
        return { noto: lower(op.contractAddress), lockId: decoded.lockId, call, outputs: spendOutputs(decoded.args) };
      });
      return {
        address: lower(address),
        status: atomStatuses[Number(status)]!,
        commitment: hex(commitment),
        guard: {
          address: lower(guardOp!.contractAddress),
          call: hex(guardOp!.callData),
          kind: atomKinds[Number(kind)]!,
          seriesInstance: seriesInstance!.toLowerCase(),
          rdInstance: rdInstance!.toLowerCase(),
          deadline: Number(deadline),
          createdAt: Number(createdAt),
        },
        legs,
        releases: (cancelOperations as { contractAddress: string; lockId: string; callData: string }[]).map((op) => ({
          noto: lower(op.contractAddress),
          lockId: hex(op.lockId),
          call: hex(op.callData),
        })),
        executors: (executors as string[]).map(lower),
        cancellers: (cancellers as string[]).map(lower),
      };
    },

    async executeAtom(key, atom, executor) {
      const { id, receipt } = await sendPublic(key, executor, atom, fragment(restrictedAtom.abi, 'execute'), {});
      return ledgerReceipt(id, receipt);
    },

    async cancelAtom(key, atom, canceller) {
      const { id, receipt } = await sendPublic(key, canceller, atom, fragment(restrictedAtom.abi, 'cancel'), {});
      return ledgerReceipt(id, receipt);
    },

    async retryRelease(key, atom, canceller, index) {
      const { id, receipt } = await sendPublic(key, canceller, atom, fragment(restrictedAtom.abi, 'retryRelease'), { index });
      return ledgerReceipt(id, receipt);
    },
  };
}

/** The node's JSON-RPC error message, or the transport failure; never the SDK's error object, which carries request details. */
function problemOf(err: unknown): string {
  const rpc = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message;
  // A write the node refuses at submission (v1.0.1-rc.2 estimates first) names its revert here, not in a receipt.
  return namedReverts(rpc ?? (err instanceof Error ? err.message : String(err)));
}
