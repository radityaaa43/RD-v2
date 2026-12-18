// Shared pieces of every console page (DESIGN.md §4).
import type { ReactNode } from 'react';
import type { Organization, Problem } from './api.ts';

export const businessDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
export const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Jakarta' });
export const businessTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

/** A business date as the backend gives it (`2026-12-21`), shown as `21 Dec 2026`. */
export const formatDate = (date: string) => businessDate.format(new Date(`${date}T00:00:00+07:00`));

export function OrganizationMark({ organization }: { organization: Organization }) {
  if (organization.role === 'bi') return <span className="mark mark-bi">BI</span>;
  return <span className={`mark mark-bank mark-${organization.id}`}>{bankMarkLetters[organization.id] ?? organization.name.at(-1)}</span>;
}

/** The letter on each bank's mark (DESIGN.md, Organization marks): BRI and BCA share their first letter. */
export const bankMarkLetters: Record<string, string> = { bri: 'R', mandiri: 'M', bca: 'C' };

export const bankNames: Record<string, string> = { bri: 'Bank BRI', mandiri: 'Bank Mandiri', bca: 'Bank BCA' };

/** A bank as its mark and name (DESIGN.md §4, Tables: counterparty). */
export function Bank({ id }: { id: string }) {
  return (
    <>
      <span className={`mark mark-bank mark-${id}`}>{bankMarkLetters[id] ?? '?'}</span> {bankNames[id] ?? id}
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
};

/** The backend's own status value, as dot and word (DESIGN.md §4, Status pills). */
export function StatusPill({ status }: { status: string }) {
  return <span className={`status status-${statusTone[status] ?? 'pending'}`}>{status.replaceAll('_', ' ')}</span>;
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
