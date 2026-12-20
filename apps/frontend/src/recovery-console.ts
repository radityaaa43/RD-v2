// What the Recovery Console (spec §9.8) offers the signed-in User. Every action is an Instruction: an Operator asks, a
// different Approver decides. The backend still refuses on its own.
import type { User } from './dfabi-actions.ts';

const makers = ['bi.operator', 'bank.operator'];

/** An Operator may ask to recover a stale attempt, unless a recovery of it already waits for approval or is running. */
export function requestsRecovery(attempt: { stale: boolean }, user: User, { pending, running }: { pending: boolean; running: boolean }) {
  return attempt.stale && !pending && !running && user.roles.some((r) => makers.includes(r));
}

/** The one step that may follow: opened, investigated, resolved. */
const nextStatus: Record<string, 'INVESTIGATING' | 'RESOLVED' | undefined> = { OPEN: 'INVESTIGATING', INVESTIGATING: 'RESOLVED' };

/** The incident step an Operator may ask for, unless one already waits for approval. */
export function incidentStep(incident: { status: string }, user: User, pending: boolean) {
  return pending || !user.roles.some((r) => makers.includes(r)) ? undefined : nextStatus[incident.status];
}

/** The recovery action canonical state allows (spec §9.3), as people name it. */
export function actionName(action: { kind: string; reason?: string }) {
  const names: Record<string, string> = {
    reconcile: 'The atom is final: settled, never cancelled',
    'cancel-atom': 'Cancel the atom',
    'retry-release': 'Retry the failed release',
    prepare: 'Prepare the lock back to its owner',
    'delegate-to-owner': 'Delegate the lock back to its owner',
    'cancel-lock': 'Cancel the lock, returning it to its owner',
    done: 'Nothing left to recover',
  };
  return action.kind === 'await-party' ? `Waits: ${action.reason}` : (names[action.kind] ?? 'Another recovery action');
}

const kindNames: Record<string, string> = {
  'settlement-attempt-escalated': 'Settlement Attempt escalated',
  'rd-supply-mismatch': 'Unexplained RD supply difference',
  'ledger-write-refused': 'Ledger write refused repeatedly',
  'module-replacement-differs': 'New RD module differs from the one it replaced',
  'giro-reference-conflict': 'Mock RTGS reference held by another movement',
  'dfabi-mirror-mismatch': 'Unexplained Series mirror difference',
  'dfabi-series-mismatch': 'Unexplained Series supply difference',
  'payment-authorization-mismatch': 'Unexplained Payment Authorization difference',
  'settlement-attempt-mismatch': 'Settlement Attempt differs from the ledger',
  'compromised-instance-evidence': 'Evidence on a COMPROMISED Asset Instance',
};

/** An incident kind as people name it. */
export const incidentKindName = (kind: string) => kindNames[kind] ?? kind.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase());

const flowNames: Record<string, string> = {
  'rd.issuance': 'RD Issuance',
  'rd.redemption': 'RD Redemption',
  'rd.transfer': 'RD transfer',
  'rd.coupon-funding': 'Coupon funding',
  'rd.coupon-payment': 'Coupon Payment',
  'dfabi.primary-award': 'Primary Award',
  'dfabi.proceeds-sweep': 'Proceeds Sweep',
  'dfabi.redemption-funding': 'Redemption funding',
  'dfabi.redemption': 'Redemption payment',
  'dfabi.secondary-fop': 'Secondary Settlement (FoP)',
  'dfabi.secondary-dvp': 'Secondary Settlement (DvP)',
  'dfabi.policy-change': 'DFABI policy change',
  'mirror.correction': 'Mirror correction',
};

/** A Settlement Attempt's flow as people name it. */
export const flowName = (operationType: string) => flowNames[operationType] ?? 'Other settlement flow';
