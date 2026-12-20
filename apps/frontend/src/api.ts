import { useEffect, useRef, useState } from 'react';

// The frontend talks only to its own backend, by relative /v1 URLs and polling (spec §7.8).
const pollMs = 5000;

export interface Organization {
  id: string;
  name: string;
  role: 'bi' | 'bank';
  modules: string[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Product {
  id: string;
  name: string;
  preset: 'SRBI' | 'SBN';
  contractModuleName: string;
  configuration: { issuer: 'BI' | 'GOVERNMENT'; interestType: 'ZERO_COUPON' | 'FIXED'; defaultDenomination: string };
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  makerId: string;
  rejectionReason: string | null;
  createdAt: string;
}

/** The terms a BI Operator enters for one terms version; Denomination in rupiah, dates as business dates. */
export interface SeriesTermsInput {
  name: string;
  tokenSymbol: string;
  issueDate: string;
  maturityDate: string;
  denomination?: string;
  couponRate?: string;
  firstCouponDate?: string;
}

/** A Series with its latest terms version and the approved version in force (spec §2.5). */
export interface Series {
  id: string;
  productId: string;
  productName: string;
  seriesCode: string;
  status: string;
  termsVersion: number;
  terms: SeriesTermsInput & { denomination: string };
  inForce: { termsVersion: number; bdtCid: string; termsManifestCid: string } | null;
  createdAt: string;
  /** One Series only: every terms version, oldest first. */
  versions?: {
    termsVersion: number;
    status: string;
    makerId: string;
    checkerId: string | null;
    issuerRepresentativeId: string | null;
    bdtCid: string | null;
    termsManifestCid: string | null;
    createdAt: string;
    decidedAt: string | null;
  }[];
}

/** The Tranche of a deployed Series; cap is Nominal in rupiah. */
export interface Tranche {
  id: string;
  assetInstanceId: string;
  trancheReference: string;
  cap: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  makerId: string;
  checkerId: string | null;
  createdAt: string;
}

/** An Auction in Mock D-ETP (BI), or as BI announced it to a bank (no status, supply cap or participants there). */
export interface Auction {
  id: string;
  seriesCode: string;
  trancheReference: string;
  /** The settlement date of its Awards (GLOSSARY.md: Settlement Date). */
  settlementDate: string;
  targetNominal: string;
  denomination: string;
  windowStart: string;
  windowEnd: string;
  method: 'MULTIPLE_PRICE' | 'UNIFORM_PRICE';
  quote: 'PRICE' | 'YIELD';
  supplyCap?: string;
  participants?: string[];
  status?: 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'AWARDS_PROPOSED' | 'AWARDED';
  createdAt?: string;
}

/** A bid as BI sees it in Mock D-ETP, ranked best first. */
export interface RankedBid {
  id: string;
  bidder: string;
  nominal: string;
  price: string | null;
  yield: string | null;
  receivedAt: string;
  rank: number;
}

export interface Awards {
  status: 'PROPOSED' | 'APPROVED' | null;
  makerId: string | null;
  checkerId: string | null;
  awards: { awardReference: string; bidId: string; bidder: string; nominal: string; price: string; yield: string | null; settlementAmount: string; settlementDate: string }[];
}

/** A transaction's ledger evidence on Besu. */
export interface LedgerEvidence {
  transactionHash: string;
  blockNumber: number;
}

/** A Tranche's mint authorization (spec §5.6); amount is Nominal in rupiah, the total of the Tranche's approved Awards. */
export interface MintAuthorization {
  id: string;
  trancheId: string;
  trancheReference: string;
  amount: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  makerId: string;
  checkerId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

/** One Entitlement of a Coupon Event (spec §5.9); nominal is DFABI and amount RD, raw ledger units. */
export interface Entitlement {
  entitlementId: string;
  organizationId: string;
  beneficiary: string;
  nominal: string;
  amount: string;
  status: 'CALCULATED' | 'APPROVED' | 'AUTHORIZED' | 'PAYMENT_PENDING' | 'PAID' | 'PAYMENT_BLOCKED' | 'RETRY_PENDING';
  failure: string | null;
  /** The COUPON transfer in a confirmed block. */
  payment: LedgerEvidence | null;
}

/** A Coupon Event (spec §5.9): BI holds every Entitlement and the snapshot; a bank holds only its own Entitlements. */
export interface CouponEvent {
  id: string;
  eventId: string;
  instanceId: string;
  seriesCode: string;
  couponDate: string;
  recordDate: string;
  calendarVersion: number;
  status: 'SNAPSHOT_FAILED' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  checkpoint: { blockNumber: number; blockHash: string; timestamp: number } | null;
  holdings: { organizationId: string; owner: string; unlocked: string; locked: string }[] | null;
  termsReference: string | null;
  batchVersion: number;
  commitment: string | null;
  total: string | null;
  failure: { code: string; message: string } | null;
  makerId: string | null;
  checkerId: string | null;
  registration: LedgerEvidence | null;
  /** How the Entitlements were calculated: the annual rate in percent and the coupon period. */
  calculation: { couponRate: string; periodStart: string; periodEnd: string } | null;
  /** BI: funding, authorization and payment of an APPROVED Coupon Event; CLOSED once every Entitlement is paid. */
  paymentStatus: 'FUNDING_PENDING' | 'FUNDED' | 'MINT_PENDING' | 'AUTHORIZATION_PENDING' | 'SCHEDULED' | 'PAYING' | 'CLOSED' | null;
  paymentFailure: string | null;
  funding: { conversionReference: string; rtgsConfirmation: { confirmationId: string; account: string; amount: string } | null; mint: LedgerEvidence | null } | null;
  authorization: (LedgerEvidence & { commitment: string }) | null;
  /** BI: whether something of the event is held until a coupon-event.retry override releases it. */
  held: boolean;
  createdAt: string;
  decidedAt: string | null;
  entitlements: Entitlement[];
}

/** A Redemption Event (spec §5.10): BI's snapshot at the trading cutoff, its approvals and its one funding. BI only. */
/** One condition of a Series' Retirement (spec §5.11), as the backend checked it. */
export interface RetirementCondition {
  condition: 'redemptions-settled' | 'supply-zero' | 'no-open-lock' | 'final-coupon-complete' | 'funding-reconciled' | 'reconciled';
  met: boolean;
  /** Why it is not met. */
  detail: string | null;
}

export interface RetirementCheck {
  seriesCode: string;
  /** The lifecycle status in AssetRegistry. */
  status: string;
  conditions: RetirementCondition[];
}

export interface Retirement {
  id: string;
  assetInstanceId: string;
  instanceId: string;
  seriesCode: string;
  status: 'PENDING_APPROVAL' | 'PENDING_ISSUER_APPROVAL' | 'APPROVED' | 'RETIRED' | 'REJECTED';
  /** As checked when the request was made. */
  conditions: RetirementCondition[];
  makerId: string;
  checkerId: string | null;
  issuerRepresentativeId: string | null;
  reconciliationRunId: string | null;
  hook: LedgerEvidence | null;
  registry: LedgerEvidence | null;
  failure: string | null;
  createdAt: string;
  decidedAt: string | null;
  retiredAt: string | null;
}

export interface RedemptionEvent {
  id: string;
  eventId: string;
  instanceId: string;
  seriesCode: string;
  status: 'SNAPSHOT_FAILED' | 'PENDING_APPROVAL' | 'PENDING_ISSUER_APPROVAL' | 'APPROVED' | 'FUNDED' | 'SETTLED' | 'REJECTED';
  /** The Issuer's Mock RTGS account that funds it. */
  issuerAccount: string;
  tradingCutoff: string;
  maturityDate: string;
  checkpoint: { blockNumber: number; blockHash: string; timestamp: number } | null;
  holdings: { organizationId: string; owner: string; unlocked: string; locked: string }[] | null;
  /** RD, raw units. */
  total: string | null;
  conversionReference: string | null;
  funding: { mint?: LedgerEvidence } | null;
  failure: { code: string; message: string } | null;
  makerId: string | null;
  checkerId: string | null;
  issuerRepresentativeId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

/** One holder bank's Redemption: BI sees every holder's, a bank only its own. */
export interface Redemption {
  entitlementId: string;
  eventId: string;
  reference: string;
  seriesCode: string;
  organizationId: string;
  /** DFABI burned, raw units. */
  nominal: string;
  /** RD principal paid, raw units. */
  amount: string;
  maturityDate: string;
  status: string;
  /** BI: the Payment Authorization in the RD hook. */
  authorizationStatus: 'AUTHORIZED' | 'RESERVED' | 'CONSUMED' | 'RELEASED' | null;
  history: { status: string; at: string }[];
  attemptNumber: number;
  /** D_redemption of the current attempt. */
  deadline: string | null;
  atom: string | null;
  failure: string | null;
  finality: (LedgerEvidence & { atom: string }) | null;
}

/** One coupon date of an active fixed coupon Series, from BI's schedule. */
export interface CouponScheduleEntry {
  assetInstanceId: string;
  seriesCode: string;
  couponDate: string;
  recordDate: string | null;
  checkpointAt: string | null;
  couponEvent: { id: string; status: string } | null;
}

/** A Primary Award as this Organization settles it (spec §5.6): BI delivers the DFABI leg, the winning bank pays the RD leg. */
export interface PrimaryAward {
  awardReference: string;
  /** The winning bank. */
  organizationId: string;
  auctionId: string;
  seriesCode: string;
  trancheReference: string;
  /** Whole rupiah. */
  nominal: string;
  /** Percent of face. */
  price: string;
  /** Raw ledger units. */
  settlementAmount: string;
  settlementDate: string;
  /** The instant the atom must execute by (D_trade). */
  deadline: string;
  status: string;
  history: { status: string; at: string }[];
  dfabiLockId: string | null;
  rdLockId: string | null;
  /** The RestrictedAtom's address. */
  atom: string | null;
  failure: string | null;
  finality: (LedgerEvidence & { atom: string }) | null;
  attempt: {
    attemptNumber: number;
    status: string;
    deadline: string;
    escalatedAt: string | null;
    locks: { noto: string; lockId: string; amount: string }[];
    transactions: Record<string, LedgerEvidence>;
  } | null;
}

/**
 * A Tranche's Primary Award proceeds sweep (spec §5.11): the RD its settled Awards paid into the Treasury Wallet, burned
 * under ISSUANCE_PROCEEDS_SWEEP and then credited to the issuer's account in Mock RTGS.
 */
export interface ProceedsSweep {
  id: string;
  trancheId: string;
  trancheReference: string;
  seriesCode: string;
  conversionReference: string;
  /** Raw ledger units. */
  amount: string;
  issuerAccount: 'bi.monetary-operations' | 'government.rkun';
  status: 'PENDING_APPROVAL' | 'REJECTED' | 'APPROVED' | 'CREDIT_PENDING' | 'SWEPT';
  makerId: string;
  checkerId: string | null;
  createdAt: string;
  decidedAt: string | null;
  authorization: LedgerEvidence | null;
  /** The burn from the Treasury Wallet, once final. */
  burned: LedgerEvidence | null;
  credit: { confirmationId: string; confirmedAt: string } | null;
  failure: string | null;
}

/** DFABI of one Series from canonical Noto state, raw ledger units: a bank's holding, or BI's circulating supply. */
export interface DfabiBalance {
  seriesCode: string;
  noto: string;
  wallet?: string;
  balance?: string;
  circulatingSupply?: string;
}

/** A secondary trade of a bank, as seller or buyer (spec §5.7, §5.8): its current Trade Proposal version and settlement. */
export interface SecondaryTrade {
  tradeId: string;
  version: number;
  side: 'SELL' | 'BUY';
  seller: string;
  buyer: string;
  seriesCode: string;
  settlementMode: 'FOP' | 'DVP';
  /** Whole rupiah. */
  nominal: string;
  /** DvP: percent of Nominal, five decimals; accrued interest and Settlement Amount in raw ledger units (spec §5.8). */
  cleanPrice: string | null;
  accruedInterest: string | null;
  settlementAmount: string | null;
  settlementDate: string;
  calendarVersion: number;
  /** The trade deadline: FoP's, or DvP's D_trade. */
  deadline: string;
  commitment: string;
  status: string;
  history: { status: string; version: number; at: string }[];
  acceptance: { version: number; commitment: string } | null;
  failure: string | null;
  ledger: LedgerEvidence | null;
  /** DvP: the two locks and the RestrictedAtom that spends both. */
  dfabiLockId: string | null;
  rdLockId: string | null;
  atom: string | null;
  attempt: { status: string } | null;
}

/** A bank's own bid, with BI's answer from Mock D-ETP. */
export interface OwnBid {
  id: string;
  auctionId: string;
  nominal: string;
  price: string | null;
  yield: string | null;
  status: 'SUBMITTED' | 'ACCEPTED' | 'REFUSED';
  reason: string | null;
  createdAt: string;
}

/** A Mock RTGS account, read through BI's backend; amounts are raw ledger units as decimal strings. */
export interface RtgsAccount {
  id: string;
  name: string;
  kind: 'giro' | 'rd-technical' | 'government' | 'monetary-operations';
  balance: string;
}

export interface RtgsEntry {
  id: string;
  at: string;
  reference: string;
  type: 'debit' | 'credit' | 'reversal';
  account: string;
  /** Negative when the account is debited. */
  amount: string;
  balanceAfter: string;
}

/** The RD attribute schema of the Terms Manifest (spec §2.5), as a BI Operator enters it. */
export interface RdTerms {
  tokenName: string;
  symbol: string;
  currency: 'IDR';
  ledgerScale: number;
  mockRtgsConversionAccount: string;
  businessCalendar: string;
}

/** An Asset Instance as BI's deployment saga holds it. */
export interface AssetInstance {
  id: string;
  instanceId: string;
  seriesCode: string;
  /** The Series it represents, with its bound terms version; null for RD. */
  seriesId: string | null;
  termsVersion: number | null;
  terms: RdTerms;
  createdAt: string;
  status: string;
  makerId: string;
  termsManifestCid: string | null;
  noto: string | null;
  failure: string | null;
  /** The name of the step the last deployment run stopped at. */
  stoppedAt: string | null;
  steps?: { position: number; step: string; name: string; transactionId: string | null; contractAddress: string | null; completedAt: string }[];
}

/** An Asset Instance this Organization's backend discovered from AssetRegistry. */
export interface RegistryInstance {
  instanceId: string;
  seriesCode: string;
  status: string;
  termsManifestCid: string;
  noto: string;
  /** Bond Series only, as an instant. */
  tradingCutoff: string | null;
  maturityDate: string | null;
  integrityStatus: 'UNVERIFIED' | 'CLEAN' | 'COMPROMISED';
  /** BI only: `hookPause` is what the hook answered to the suspension BI sends; `declared` once two persons declared it. */
  compromise: { reasons: ('upgraded' | 'implementation-changed' | 'bytecode-changed')[]; hookPause?: 'paused' | 'failed'; declared?: string; cleared?: object } | null;
  compromisedAt: string | null;
  discoveredAt: string;
}

/** A Series' terms in force, as this backend fetched them by the registry CID and checked them (spec §2.5). */
export interface SeriesTerms {
  seriesCode: string;
  termsVersion: string;
  termsManifestCid: string;
  manifest: { extensionTerms?: { tokenSymbol?: string } };
  bdtCid: string | null;
  verified: boolean;
  problems: string[];
}

/** The RD Terms Manifest, as fetched by CID and verified by the backend. */
export interface TermsManifest {
  termsVersion: string;
  rdAttributes: { tokenName: string; symbol: string; currency: string; ledgerScale: number; mockRtgsConversionAccount: string };
  businessCalendar: string;
}

/** An RD conversion: BI's saga state, or a bank's own request with BI's outcome (spec §5.2). */
export interface Conversion {
  id: string;
  organizationId: string;
  requestId: string;
  conversionType: 'ISSUANCE' | 'REDEMPTION';
  wallet: string;
  /** Raw ledger units, decimal string. */
  amount: string;
  conversionReference: string | null;
  status: string;
  failure: string | null;
  /** When it passed the conversion settlement time limit and escalated. */
  overdueAt: string | null;
  /** The Settlement Attempt the conversion runs as in this Organization. */
  attempt: { status: string; attemptNumber: number } | null;
  /** What this Organization may start now: a void or reversal under maker-checker (BI), a redemption cancel (bank). */
  actions: ('request-void' | 'request-reversal' | 'cancel')[];
  createdAt: string;
}

/** A business instruction under maker-checker. */
export interface Instruction {
  id: string;
  operation: string;
  payload: {
    amount?: string;
    reason?: string;
    activateAt?: string;
    conversionId?: string;
    couponEventId?: string;
    recipient?: string;
    transferId?: string;
    urgent?: boolean;
    priority?: number;
    purposeCode?: string;
    settleOrReject?: boolean;
    auctionId?: string;
    nominal?: string;
    price?: string;
    yield?: string;
    tradeId?: string;
    version?: number;
    buyer?: string;
    seriesCode?: string;
    attemptId?: string;
    instanceId?: string;
    incidentId?: string;
    status?: string;
    note?: string;
  };
  status: 'pending' | 'approved' | 'rejected';
  makerId: string;
  createdAt: string;
}

/** An RD transfer of a bank (spec §5.3): paid to another bank, or received from canonical state. Amounts are raw ledger units. */
export interface RdTransfer {
  id: string;
  direction: 'OUTGOING' | 'INCOMING';
  /** The payee bank of an outgoing transfer; null on an incoming one: the ledger does not show the payer. */
  counterparty: string | null;
  wallet: string;
  amount: string;
  status: string;
  /** Why it waits in the payment queue, or why it was not paid. */
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
  urgent: boolean;
  /** 1 goes first. */
  priority: number;
  purposeCode: string;
  settleOrReject: boolean;
  /** Of a queued transfer: rejected when not paid by then. */
  expiresAt: string | null;
  /** BI has not answered the last change yet; `changeRefusal` is why it refused one. */
  changePending: boolean;
  changeRefusal: string | null;
  createdAt: string;
}

/** A bank's own RD transfer limits and what it paid against them today; a limit of '0' means none of its own. */
export interface RdTransferLimits {
  daily: { limit: string; used: string } | null;
  counterparties: { organizationId: string; limit: string; used: string }[];
}

/** BI's six Garuda limits for RD, raw ledger units; '0' is not active (spec §6.3). */
export interface RdLimits {
  totalCirculation: string;
  perIssuance: string;
  perRedemption: string;
  perTransfer: string;
  maximumBalance: string;
  minimumBalance: string;
}

export interface RdPolicyState {
  limits: RdLimits;
  paused: boolean;
  marketOpen: boolean;
  frozenWallets: { organizationId: string; wallet: string }[];
  /** They start nothing new, but are paid and pay what they owe. */
  suspendedWallets: { organizationId: string; wallet: string }[];
  eligibleWallets: { organizationId: string; wallet: string }[];
}

/** The RD policy in force on the hook (spec §6.2). */
export interface RdPolicy extends RdPolicyState {
  policyVersion: number;
  pending: boolean;
}

/** One applied policy version: the private audit trail. */
export interface RdPolicyVersion {
  version: number;
  change: { change: string; paused?: boolean; open?: boolean; frozen?: boolean; suspended?: boolean; eligible?: boolean; organizationId?: string; wallet?: string };
  policy: RdPolicyState;
  changedByName: string | null;
  createdAt: string;
}

/** One reconciliation run at a Besu checkpoint, with its findings (spec §9.5). Amounts are raw ledger units. */
export interface ReconciliationRun {
  id: string;
  trigger: 'RESTART' | 'INTERVAL' | 'CHECKPOINT' | 'CORRECTION';
  checkpointBlock: number | null;
  t: string | null;
  s: string | null;
  iP: string | null;
  rP: string | null;
  failure: string | null;
  startedAt: string;
  findings: {
    organizationId: string;
    scope: 'RD_SUPPLY' | 'RD_MIRROR' | 'DFABI_DISTRIBUTION' | 'DFABI_MIRROR' | 'DFABI_SERIES' | 'PAYMENT_AUTHORIZATION' | 'SETTLEMENT_ATTEMPT' | 'TRADE';
    subject: string | null;
    class: 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
    incidentId: string | null;
  }[];
}

/** A pause in force; a Series, or the RD conversions, open once every pause of it is lifted. */
export interface PauseInForce {
  id: string;
  seriesCode: string;
  reason: string;
  incidentId: string | null;
  changedAt: string;
  appliedOnLedger: boolean;
  failure: string | null;
}

/** The newest RD conversion pause in force, or the latest lift when none is. */
export interface ConversionPause {
  paused: boolean;
  reason: string | null;
  incidentId: string | null;
  changedAt: string | null;
  appliedOnLedger: boolean;
  failure: string | null;
  inForce: PauseInForce[];
}

export interface Session {
  user: { id: string; username: string; displayName: string; roles: string[]; roleNames: string[] };
  /** Sent as x-csrf-token on every write. */
  csrfToken: string;
}

/** RFC 9457 Problem Details as the backend returns them. */
export interface Problem {
  title: string;
  status: number;
  detail?: string;
  correlationId?: string;
}

type State<T> = { data?: T; problem?: Problem };

async function toState<T>(res: Response): Promise<State<T>> {
  if (res.status === 204) return {};
  return res.ok ? { data: (await res.json()) as T } : { problem: (await res.json()) as Problem };
}

const unreachable: State<never> = { problem: { title: 'Backend unreachable', status: 0 } };

/** A read for a loader that makes several: the body, or the Problem thrown. */
export async function getJson<T>(path: string): Promise<T> {
  const state = await fetch(path, { headers: { accept: 'application/json' } }).then(toState<T>, () => unreachable);
  if (state.problem) throw state.problem;
  return state.data as T;
}

/** Like usePoll, for a loader that makes several reads (it throws a Problem); `key` names what it loads, null loads nothing. */
export function usePollTask<T>(key: string | null, task: () => Promise<T>): State<T> & { reload: () => void } {
  const [state, setState] = useState<State<T>>({});
  const [reloads, setReloads] = useState(0);
  const latest = useRef(task);
  useEffect(() => {
    latest.current = task;
  });

  useEffect(() => {
    if (key === null) return;
    let active = true;
    const load = async () => {
      const next: State<T> = await latest.current().then(
        (data) => ({ data }),
        (problem: Problem) => ({ problem }),
      );
      if (active) setState(next);
    };
    void load();
    const timer = setInterval(load, pollMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [key, reloads]);

  return { ...state, reload: () => setReloads((n) => n + 1) };
}

/** A write to this Organization's backend; the session cookie travels on its own, the CSRF token as a header. */
export async function send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: object, csrfToken?: string): Promise<State<T>> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body) headers['content-type'] = 'application/json';
  if (csrfToken) headers['x-csrf-token'] = csrfToken;
  try {
    return await toState<T>(await fetch(path, { method, headers, body: body && JSON.stringify(body) }));
  } catch {
    return unreachable;
  }
}

/** Approve or reject an Instruction as its checker; the result is the backend's refusal, if any. */
export async function decideInstruction(id: string, decision: 'approve' | 'reject', csrfToken: string): Promise<Problem | undefined> {
  return (await send('POST', `/v1/instructions/${id}/${decision}`, undefined, csrfToken)).problem;
}

/** Fetches `path` now and every few seconds while mounted, nothing while it is null; `reload` fetches again at once. */
export function usePoll<T>(path: string | null): State<T> & { reload: () => void } {
  const [state, setState] = useState<State<T>>({});
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    if (path === null) return;
    let active = true;
    const load = async () => {
      let next: State<T>;
      try {
        next = await toState<T>(await fetch(path, { headers: { accept: 'application/json' } }));
      } catch {
        next = unreachable;
      }
      if (active) setState(next);
    };
    void load();
    const timer = setInterval(load, pollMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [path, reloads]);

  return { ...state, reload: () => setReloads((n) => n + 1) };
}
