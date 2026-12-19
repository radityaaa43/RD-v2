// Shared pieces of every console page (DESIGN.md §4).
import type { ReactNode } from 'react';
import { decideInstruction, usePoll, type Organization, type Problem, type Session } from './api.ts';
import { decidesInstruction } from './dfabi-actions.ts';

export const businessDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
export const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Jakarta' });
export const businessTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

export { formatDate } from './format.ts';

export function OrganizationMark({ organization }: { organization: Organization }) {
  if (organization.role === 'bi') return <span className="mark mark-bi">BI</span>;
  return <span className={`mark mark-bank mark-${organization.id}`}>{bankMarkLetters[organization.id] ?? organization.name.at(-1)}</span>;
}

/** The letter on each bank's mark (DESIGN.md, Organization marks): BRI and BCA share their first letter. */
export const bankMarkLetters: Record<string, string> = { bri: 'R', mandiri: 'M', bca: 'C' };

/** Organization names from the approved configuration (the backend's peer directory), never a list kept here. */
export function useOrganizationNames(): Record<string, string> {
  const { data } = usePoll<{ id: string; name: string }[]>('/v1/organizations');
  return Object.fromEntries((data ?? []).map((o) => [o.id, o.name]));
}

/** An Organization's name, never its identifier: an id outside the peer directory reads "Unknown Organization". */
export const organizationName = (names: Record<string, string>, id: string) => names[id] ?? (Object.keys(names).length ? 'Unknown Organization' : '…');

/** A bank as its mark and name (DESIGN.md §4, Tables: counterparty). */
export function Bank({ id, names }: { id: string; names: Record<string, string> }) {
  return (
    <>
      <span className={`mark mark-bank mark-${id}`}>{bankMarkLetters[id] ?? '?'}</span> {organizationName(names, id)}
    </>
  );
}

export function PageHeader({ crumb, title, children }: { crumb: string; title: string; children?: ReactNode }) {
  return (
    <div className="page-header">
      <div>
        <p className="crumb">{crumb}</p>
        <h1>{title}</h1>
      </div>
      {children}
    </div>
  );
}

const statusTone: Record<string, string> = {
  ACTIVE: 'success',
  ISSUED: 'success',
  REDEEMED: 'success',
  SWEPT: 'success',
  REJECTED: 'danger',
  SETTLED: 'success',
  FAILED: 'danger',
  OVERDUE: 'pending',
  UNKNOWN: 'neutral',
  CANCELLED: 'neutral',
  VOIDED: 'neutral',
  COMPENSATED: 'neutral',
  DRAFT: 'neutral',
  APPROVED: 'success',
  ABANDONED: 'neutral',
  RETIRED: 'neutral',
  COMPROMISED: 'danger',
  VERIFIED: 'success',
  UNVERIFIED: 'danger',
  EXPECTED: 'success',
  MISMATCH: 'danger',
  SCHEDULED: 'neutral',
  OPEN: 'success',
  CLOSED: 'neutral',
  AWARDED: 'success',
  ACCEPTED: 'success',
  REFUSED: 'danger',
  EXPIRED: 'neutral',
  SNAPSHOT_FAILED: 'danger',
  PAID: 'success',
  AUTHORIZED: 'success',
  PAYMENT_BLOCKED: 'danger',
  RETRY_PENDING: 'danger',
  DISPUTED: 'danger',
  FUNDED: 'success',
  CONSUMED: 'success',
  RELEASED: 'neutral',
};

/** The backend's own status value, as dot and word (DESIGN.md §4, Status pills); `tone` where a value means something else there. */
export function StatusPill({ status, tone }: { status: string; tone?: 'success' | 'pending' | 'neutral' | 'danger' }) {
  return <span className={`status status-${tone ?? statusTone[status] ?? 'pending'}`}>{status.replaceAll('_', ' ')}</span>;
}

/** A reference shown as its start and end, the full value in the tooltip (DESIGN.md §4, Tables). */
export function middleTruncate(reference: string) {
  return reference.length > 14 ? `${reference.slice(0, 8)}…${reference.slice(-4)}` : reference;
}

export function ProblemNotice({ problem }: { problem: Problem }) {
  return (
    <div className="problem" role="alert">
      <p className="problem-title">{problem.title}</p>
      {problem.detail && <p>{problem.detail}</p>}
      {problem.correlationId && <p className="mono">{problem.correlationId}</p>}
    </div>
  );
}

/** One empty state: an ink line and a helper line (DESIGN.md §4, Feedback states). */
export function Empty({ line, helper }: { line: string; helper: string }) {
  return (
    <div className="empty">
      <p>{line}</p>
      <p className="helper">{helper}</p>
    </div>
  );
}

/**
 * Approve and Reject on a pending Instruction, for a checker who is not its maker (DESIGN.md §4, Dialogs); otherwise who it
 * awaits. Every Instruction decision goes through here.
 */
export function Decision({
  instruction,
  session,
  awaiting,
  approveLabel = 'Approve',
  onDecided,
}: {
  instruction: { id: string; operation: string; status: string; makerId: string };
  session: Session;
  awaiting: string;
  approveLabel?: string;
  onDecided: (problem?: Problem) => void;
}) {
  if (!decidesInstruction(instruction, session.user)) return <span className="helper">Awaiting {awaiting}</span>;
  const decide = async (decision: 'approve' | 'reject') => onDecided(await decideInstruction(instruction.id, decision, session.csrfToken));
  return (
    <>
      <button type="button" className="quiet" onClick={() => decide('reject')}>
        Reject
      </button>
      <button type="button" className="quiet" onClick={() => decide('approve')}>
        {approveLabel}
      </button>
    </>
  );
}

/** A table footer (DESIGN.md §4, Tables): how many rows show, and Previous / Next when the API pages them. */
export function TableFooter({ shown, previous, next }: { shown: number; previous?: () => void; next?: () => void }) {
  return (
    <div className="table-footer">
      <span>Showing {shown}</span>
      {(previous || next) && (
        <span>
          <button type="button" className="quiet" disabled={!previous} onClick={previous}>
            Previous
          </button>
          <button type="button" className="quiet" disabled={!next} onClick={next}>
            Next
          </button>
        </span>
      )}
    </div>
  );
}
