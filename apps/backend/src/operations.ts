import type pg from 'pg';
import { bidPayload, checkBid, submitBid } from './auctions.ts';
import type { OrganizationConfig } from './config.ts';
import type { IpfsAdapter } from './ipfs.ts';
import { requestIssuance, startCompensation } from './conversions.ts';
import { couponEventRetry } from './coupon-payments.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from './instances.ts';
import { approveDfabiPause, approveDfabiPolicyChange, checkDfabiPause, checkDfabiPolicyChange, eligibilityPayload, freezePayload, marketStatusPayload, pausePayload, suspensionPayload, type DfabiPolicyChange } from './dfabi-policy.ts';
import type { PeerDirectory } from './peers.ts';
import { approveCancellation, approveReplacement, cancelPayload, checkCancellation, checkReplacement, replacePayload } from './rd-modules.ts';
import { approveRdPolicyChange, changeSchema, checkRdPolicyChange, type RdPolicyChange } from './rd-policy.ts';
import { approveClearance, approveDeclaration, checkCompromiseDecision, clearancePayload, declarationPayload } from './integrity.ts';
import { approveCorrection, checkCorrectionRequest, correctionPayload, maskedCorrection, type CorrectionRequest } from './mirror-corrections.ts';
import { checkDfabiPauseLift, checkPauseLift, liftConversionPause, liftDfabiPause, type DfabiPauseLift, type PauseLift } from './pauses.ts';
import { requestRedemption } from './redemptions.ts';
import { approveIncidentUpdate, approveRecovery, checkIncidentUpdate, checkRecovery, incidentPayload, recoveryPayload, type IncidentUpdate } from './recovery-console.ts';
import { approveProposal, approveResponse, checkProposal, checkResponse, proposalPayload, responsePayload, type ProposalPayload } from './secondary-trades.ts';
import { approveChange, approveTransfer, cancelTransferPayload, checkQueued, checkTransfer, reorderPayload, transferPayload, type TransferPayload } from './transfers.ts';
import type { BusinessRole } from './roles.ts';

/**
 * The operation allowlist (spec §3.3, AC-01.3): for each business instruction, who may make it, who may check it,
 * which Wallet's Signing Identity signs it and the one ledger method it may call. Later tickets add operations.
 */
export interface Operation {
  makers: readonly BusinessRole[];
  checkers: readonly BusinessRole[];
  /** The Wallet function whose Signing Identity becomes `from`; absent, `signingIdentity` names it. */
  walletFunction?: string;
  /** A fixed BI Signing Identity that is no Wallet's, or null when the operation signs nothing on the ledger. */
  signingIdentity?: string | null;
  method: string;
  /**
   * The Series code of the Asset Instance it acts on: refused while that instance is COMPROMISED (spec §5.11). Absent on
   * a recovery operation, which a COMPROMISED instance never blocks.
   */
  seriesCode?: string;
  /** JSON Schema of the instruction payload; it never carries a Signing Identity. */
  payload: object;
  /** Refuses, with a Problem, an instruction that cannot be carried out now; runs on submission. */
  check?: (db: pg.Pool, payload: object, organization: OrganizationConfig, now: Date, peers?: PeerDirectory, ipfs?: IpfsAdapter) => Promise<unknown>;
  /**
   * The payload as a reader without per-owner access sees it (spec §8.4); absent, everyone who reads Instructions sees it
   * whole. Whole for an auditor, and for a checker of the operation while it awaits a decision.
   */
  masked?: (payload: object) => object;
  /** Runs in the approval's transaction: an approval with no business effect, or an effect without approval, never commits. */
  approved?: (
    db: pg.PoolClient,
    instruction: { id: string; payload: object; maker_id: string; checker_id: string },
    organization: OrganizationConfig,
    chainId: number,
    now: Date,
    ipfs?: IpfsAdapter,
    peers?: PeerDirectory,
  ) => Promise<void>;
}

const conversionPayload = {
  type: 'object',
  required: ['conversionId'],
  additionalProperties: false,
  properties: { conversionId: { type: 'string', format: 'uuid', description: 'The RD Issuance conversion' } },
} as const;
const conversionOf = (payload: object) => (payload as { conversionId: string }).conversionId;

export const operations = {
  // RD transfer between banks (spec §5.3): the RD Settlement Wallet pays the payee bank's RD Settlement Wallet. The bank's
  // own limits are checked on submission and again on approval; then its backend submits the Noto transfer (src/transfers.ts).
  'rd.transfer': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'transfer',
    seriesCode: 'RD',
    payload: transferPayload,
    // Arrow functions: transfers.ts is read at call time, like the other modules this one names.
    check: (db, payload, organization) => checkTransfer(db, payload as TransferPayload, organization),
    approved: (db, instruction, organization, chainId) => approveTransfer(db, instruction, organization, chainId),
  },
  // A transfer that waits in the payment queue (ADR-0025): another place in it, or out of it. The same Wallet signs the change.
  'rd.transfer.reorder': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'rd.debit.reordered',
    payload: reorderPayload,
    check: (db, payload) => checkQueued(db, payload as { transferId: string; urgent: boolean }),
    approved: (db, instruction) => {
      const { transferId, urgent, priority } = instruction.payload as { transferId: string; urgent: boolean; priority: number };
      return approveChange(db, transferId, { kind: 'ORDER', urgent, priority });
    },
  },
  'rd.transfer.cancel': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'rd.debit.cancelled',
    payload: cancelTransferPayload,
    check: (db, payload) => checkQueued(db, payload as { transferId: string }),
    approved: (db, instruction) => approveChange(db, (instruction.payload as { transferId: string }).transferId, { kind: 'CANCEL' }),
  },
  // RD Issuance (spec §5.2): on approval the bank sends conversion.request to BI. BI's bi.rd.minter signs the mint; the
  // Wallet named here is the one that receives it.
  'rd.issuance': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'conversion.request',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['amount'],
      additionalProperties: false,
      properties: {
        amount: { type: 'string', pattern: '^[1-9][0-9]*00$', maxLength: 78, description: 'Raw ledger units (scale 4), decimal string, whole sen' },
      },
    },
    // An arrow function: conversions.ts reaches this module through messaging.ts, so its export is read at call time.
    approved: (db, instruction, organization) => requestIssuance(db, instruction as { id: string; payload: { amount: string } }, organization),
  },
  // RD Redemption (spec §5.4): on approval the bank sends conversion.request to BI. Once BI accepts it, the Wallet named
  // here burn-locks the RD and delegates the lock to bi.rd.redemption, which burns it before Mock RTGS credits the Giro Account.
  'rd.redemption': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'conversion.request',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['amount'],
      additionalProperties: false,
      properties: {
        amount: { type: 'string', pattern: '^[1-9][0-9]*00$', maxLength: 78, description: 'Raw ledger units (scale 4), decimal string, whole sen' },
      },
    },
    approved: (db, instruction, organization) => requestRedemption(db, instruction as { id: string; payload: { amount: string } }, organization),
  },
  // A competitive bid (spec §5.5 step 2): on approval the bank sends a signed auction.bid to BI. Off the ledger: Mock D-ETP
  // records it, so it signs nothing.
  'auction.bid': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    signingIdentity: null,
    method: 'auction.bid',
    payload: bidPayload,
    // Arrow functions: auctions.ts reaches this module through messaging.ts, so its exports are read at call time.
    check: (db, payload) => checkBid(db, payload),
    approved: (db, instruction) => submitBid(db, instruction),
  },
  // Secondary FoP and DvP (spec §5.7, §5.8): the seller's Trade Proposal, one version, sent on approval to the buyer only. Its
  // DFABI Holding Wallet signs the transfer (FoP) or the DFABI lock (DvP) once the buyer accepts. The buyer's Trade Acceptance or Rejection answers one
  // version; both travel as signed Business Messages, off the ledger.
  'trade.proposal': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'dfabi.holding',
    method: 'transfer',
    payload: proposalPayload,
    // Arrow functions: secondary-trades.ts reaches this module through messaging.ts, so its exports are read at call time.
    check: (db, payload, organization, now, _peers, ipfs) => checkProposal(db, payload as ProposalPayload, organization, now, ipfs),
    approved: (db, instruction, organization, chainId, now, ipfs) => approveProposal(db, instruction, organization, chainId, now, ipfs),
  },
  'trade.acceptance': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    signingIdentity: null,
    method: 'trade.acceptance',
    payload: responsePayload(false),
    check: (db, payload, _organization, now) => checkResponse(db, payload as { tradeId: string; version: number }, now),
    approved: (db, instruction, _organization, _chainId, now) => approveResponse(db, instruction, true, now),
  },
  'trade.rejection': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    signingIdentity: null,
    method: 'trade.rejection',
    payload: responsePayload(true),
    check: (db, payload, _organization, now) => checkResponse(db, payload as { tradeId: string; version: number }, now),
    approved: (db, instruction, _organization, _chainId, now) => approveResponse(db, instruction, false, now),
  },
  // Lifting the RD conversion pause (spec §5.4, §9.8): a BI Policy Administrator makes it, a BI Approver checks it;
  // `bi.policy.admin` then clears the pause on the RD core hook.
  'rd.conversion-pause.lift': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.policyAdmin,
    method: 'setConversionPaused',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['reason', 'pauseId'],
      additionalProperties: false,
      properties: {
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        pauseId: { type: 'string', format: 'uuid', description: 'The one pause this lifts; any other stays in force' },
      },
    },
    check: (db, payload) => checkPauseLift(db, payload as PauseLift),
    approved: (db, instruction) => liftConversionPause(db, instruction as { id: string; payload: PauseLift }),
  },
  // Pausing a Series: a BI Policy Administrator asks, a BI Approver checks; `bi.policy.admin` then sets it on the Series' DFABI
  // core hook, as for the pause reconciliation sets.
  'dfabi.pause': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setPaused',
    payload: pausePayload,
    check: (db, payload) => checkDfabiPause(db, payload as { seriesCode: string }),
    approved: (db, instruction) => approveDfabiPause(db, instruction),
  },
  // Lifting one hook pause of a Series, set by reconciliation on an unexplained mirror difference (spec §9.5) or by a BI Policy
  // Administrator: a BI Policy Administrator makes it, a BI Approver checks it; once no pause is left, `bi.policy.admin` clears
  // it on the Series' DFABI core hook.
  'dfabi.pause.lift': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setPaused',
    payload: {
      type: 'object',
      required: ['seriesCode', 'reason', 'pauseId'],
      additionalProperties: false,
      properties: {
        seriesCode: { type: 'string', minLength: 1, maxLength: 100 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        pauseId: { type: 'string', format: 'uuid', description: 'The one pause this lifts; any other stays in force' },
      },
    },
    check: (db, payload) => checkDfabiPauseLift(db, payload as DfabiPauseLift),
    approved: (db, instruction) => liftDfabiPause(db, instruction as { id: string; payload: DfabiPauseLift }),
  },
  // Mirror correction (spec §9.7, AC-14.3, ADR-0013, ADR-0024): a Recovery Console manual action. A BI Operator asks for
  // the correction BI read from canonical Noto, a different BI Approver checks it; the recovery identity then applies it to
  // the instance's core hook (src/mirror-corrections.ts). A recovery operation: it names its instance in its payload.
  'mirror.correction': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.recovery,
    method: 'correctMirror',
    payload: correctionPayload,
    check: (db, payload) => checkCorrectionRequest(db, payload as CorrectionRequest),
    masked: (payload) => maskedCorrection(payload as CorrectionRequest),
    approved: (db, instruction) => approveCorrection(db, instruction),
  },
  // COMPROMISED on the ledger (spec §5.11, §8.7) is for good, so two persons declare what the integrity monitor found and
  // suspended; `bi.approver` then marks the registry and the Series' hook (src/integrity.ts).
  'instance.declare-compromised': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.approver,
    method: 'setStatus',
    payload: declarationPayload,
    check: (db, payload) => checkCompromiseDecision(db, payload as { instanceId: string }),
    approved: (db, instruction) => approveDeclaration(db, instruction),
  },
  // The other decision: the finding was wrong. `bi.asset.registrar` lifts the suspension and the hook opens again, unless
  // the contract still differs or the instance is declared COMPROMISED (src/integrity.ts).
  'instance.clear': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.registrar,
    method: 'updateMetadata',
    payload: clearancePayload,
    check: (db, payload) => checkCompromiseDecision(db, payload as { instanceId: string }),
    approved: (db, instruction) => approveClearance(db, instruction),
  },
  // RD policy (spec §6.2 to §6.4, FR-13): a BI Policy Administrator makes the change, a BI Approver checks it; once approved
  // `bi.policy.admin` sends it to the RD core hook as the next policyVersion (src/rd-policy.ts).
  'rd.policy.change': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.policyAdmin,
    method: 'rd-policy.change',
    seriesCode: 'RD',
    payload: changeSchema,
    check: (db, payload, organization, _now, peers) => checkRdPolicyChange(db, payload as RdPolicyChange, organization.id, peers),
    approved: (db, instruction) => approveRdPolicyChange(db, instruction),
  },
  // Replacing a module of the RD hook (ADR-0025): a BI Policy Administrator names a prepared module and its time, a BI
  // Approver checks it; `bi.policy.admin` then proposes it to the hook and `bi.approver` confirms it (src/rd-modules.ts).
  'rd.module.replace': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.policyAdmin,
    method: 'replaceModule',
    seriesCode: 'RD',
    payload: replacePayload,
    check: (db, payload, _organization, now) => checkReplacement(db, payload as { replacementId: string; activateAt: string; reason: string }, now),
    approved: (db, instruction, _organization, _chainId, now, _ipfs, peers) => approveReplacement(db, instruction, now, peers),
  },
  // Before its time the replacement is called off, also while RD is COMPROMISED.
  'rd.module.cancel': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.policyAdmin,
    method: 'proposeModule',
    payload: cancelPayload,
    check: (db, payload) => checkCancellation(db, payload as { replacementId: string; reason: string }),
    approved: (db, instruction) => approveCancellation(db, instruction),
  },
  // DFABI market status and DvP eligibility (spec §6.1, decisions item 3): a BI Policy Administrator makes the change, a BI
  // Approver checks it; `bi.policy.admin` then applies it to the Series' DFABI core hook (src/dfabi-policy.ts).
  'dfabi.market-status': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setMarketOpen',
    payload: marketStatusPayload,
    check: (db, payload) => checkDfabiPolicyChange(db, { ...payload, change: 'market' } as DfabiPolicyChange),
    approved: (db, instruction) => approveDfabiPolicyChange(db, instruction, 'market'),
  },
  'dfabi.eligibility': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setEligible',
    payload: eligibilityPayload,
    check: (db, payload) => checkDfabiPolicyChange(db, { ...payload, change: 'eligibility' } as DfabiPolicyChange),
    approved: (db, instruction) => approveDfabiPolicyChange(db, instruction, 'eligibility'),
  },
  // Freezing a bank's DFABI Holding Wallet in one Series, or releasing it: the hook refuses every transfer and lock of it.
  'dfabi.freeze': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setFrozen',
    payload: freezePayload,
    check: (db, payload) => checkDfabiPolicyChange(db, { ...payload, change: 'freeze' } as DfabiPolicyChange),
    approved: (db, instruction) => approveDfabiPolicyChange(db, instruction, 'freeze'),
  },
  // A bank that may start no new transfer or lock of a Series, but still receives, is paid and is redeemed.
  'dfabi.suspension': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: dfabiSigningIdentities.policyAdmin,
    method: 'setSuspended',
    payload: suspensionPayload,
    check: (db, payload) => checkDfabiPolicyChange(db, { ...payload, change: 'suspension' } as DfabiPolicyChange),
    approved: (db, instruction) => approveDfabiPolicyChange(db, instruction, 'suspension'),
  },
  // Releasing a held coupon (spec §5.9, control by exception): an anomaly holds a Coupon Event's snapshot, funding or a
  // payment and never pays it; a BI Operator makes the override, a BI Approver checks it. It signs nothing itself: the
  // coupon scheduler then retakes or retries, under the same funding and single-use authorizations.
  'coupon-event.retry': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: null,
    method: 'coupon-event.retry',
    payload: {
      type: 'object',
      required: ['couponEventId'],
      additionalProperties: false,
      properties: { couponEventId: { type: 'string', format: 'uuid', description: 'The held Coupon Event' } },
    },
    check: (db, payload) => couponEventRetry(db, (payload as { couponEventId: string }).couponEventId, false),
    approved: (db, instruction) => couponEventRetry(db, (instruction.payload as { couponEventId: string }).couponEventId, true),
  },
  // Recovery Console manual actions (spec §9.8, ADR-0013, ADR-0024): each Organization's Operator makes them and its Approver
  // checks them. A recovery signs nothing itself: the Recovery Engine runs it from canonical state with the attempt's own
  // Signing Identities (spec §9.3), so it returns locks to their owners and never moves another Organization's assets.
  'settlement-attempt.recover': {
    makers: ['bi.operator', 'bank.operator'],
    checkers: ['bi.approver', 'bank.approver'],
    signingIdentity: null,
    method: 'settlement-attempt.recover',
    payload: recoveryPayload,
    check: (db, payload, _organization, now) => checkRecovery(db, (payload as { attemptId: string }).attemptId, now, true),
    approved: (db, instruction, _organization, _chainId, now) => approveRecovery(db, instruction, now),
  },
  // An incident's lifecycle (spec §9.8): opened when raised, then investigated and resolved, each step approved.
  'incident.update': {
    makers: ['bi.operator', 'bank.operator'],
    checkers: ['bi.approver', 'bank.approver'],
    signingIdentity: null,
    method: 'incident.update',
    payload: incidentPayload,
    check: (db, payload) => checkIncidentUpdate(db, payload as IncidentUpdate, true),
    approved: (db, instruction) => approveIncidentUpdate(db, instruction),
  },
  // Void-before-compensate (spec §5.2, AC-03.3): BI owns Mock RTGS compensation; each step needs its own approval. The
  // void runs as bi.rd.conversion.registrar in the RD hook; the reversal signs nothing on the ledger.
  'rd.issuance.void': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.conversionRegistrar,
    method: 'voidConversionReference',
    payload: conversionPayload,
    check: (db, payload) => startCompensation(db, conversionOf(payload), 'void', false),
    approved: (db, instruction) => startCompensation(db, conversionOf(instruction.payload), 'void', true),
  },
  'rd.issuance.reversal': {
    makers: ['bi.operator'],
    checkers: ['bi.approver'],
    signingIdentity: null,
    method: 'mock-rtgs.reversal',
    payload: conversionPayload,
    check: (db, payload) => startCompensation(db, conversionOf(payload), 'reversal', false),
    approved: (db, instruction) => startCompensation(db, conversionOf(instruction.payload), 'reversal', true),
  },
} as const satisfies Record<string, Operation>;

export type OperationName = keyof typeof operations;

/** User → Business Role → authorized operation → Signing Identity: the only way `from` is chosen. */
export function resolveSigner(organization: OrganizationConfig, operation: Operation) {
  if (!operation.walletFunction) return { from: operation.signingIdentity ?? null, method: operation.method };
  const wallet = organization.wallets.find((w) => w.function === operation.walletFunction);
  if (!wallet) throw new Error(`${organization.id} has no ${operation.walletFunction} Wallet`);
  return { from: wallet.signingIdentity, method: operation.method };
}
