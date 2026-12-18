import { useEffect, useState } from 'react';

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
  contractModuleName: string;
  configuration: { issuer: 'BI' | 'GOVERNMENT' };
  createdAt: string;
}

/** A Series with its latest terms version and the approved version in force (spec §2.5). */
export interface Series {
  id: string;
  productName: string;
  seriesCode: string;
  status: string;
  termsVersion: number;
  terms: { name: string };
  inForce: { termsVersion: number; bdtCid: string; termsManifestCid: string } | null;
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
  terms: RdTerms;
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
  wallet: string;
  /** Raw ledger units, decimal string. */
  amount: string;
  conversionReference: string | null;
  status: string;
  failure: string | null;
  /** When it passed the conversion settlement time limit and escalated. */
  overdueAt: string | null;
  /** BI only: the Settlement Attempt the issuance runs as. */
  attempt: { status: string; attemptNumber: number } | null;
  /** What this Organization may start now, under maker-checker. */
  actions: ('request-void' | 'request-reversal')[];
  createdAt: string;
}

/** A business instruction under maker-checker. */
export interface Instruction {
  id: string;
  operation: string;
  payload: { amount?: string; reason?: string; conversionId?: string; recipient?: string };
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
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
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
  change: { change: string; paused?: boolean; open?: boolean; frozen?: boolean; eligible?: boolean; organizationId?: string; wallet?: string };
  policy: RdPolicyState;
  changedByName: string | null;
  createdAt: string;
}

/** One RD supply reconciliation run at a Besu checkpoint, with its findings (spec §9.5). Amounts are raw ledger units. */
export interface ReconciliationRun {
  id: string;
  trigger: 'RESTART' | 'INTERVAL';
  checkpointBlock: number | null;
  t: string | null;
  s: string | null;
  iP: string | null;
  rP: string | null;
  failure: string | null;
  startedAt: string;
  findings: {
    organizationId: string;
    scope: 'RD_SUPPLY' | 'RD_MIRROR';
    subject: string | null;
    class: 'EXPECTED' | 'OVERDUE' | 'UNKNOWN' | 'MISMATCH';
    incidentId: string | null;
  }[];
}

/** The RD conversion pause in force. */
export interface ConversionPause {
  paused: boolean;
  reason: string | null;
  incidentId: string | null;
  changedAt: string | null;
  appliedOnLedger: boolean;
  failure: string | null;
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
