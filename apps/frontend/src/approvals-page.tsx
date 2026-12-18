import type { Problem } from './api.ts';
import type { Approval, View } from './approvals.ts';
import { businessTime, Empty, PageHeader, ProblemNotice } from './ui.tsx';

/** One queue of every pending decision this User may take, across modules; each opens its record, where it is decided. */
export function ApprovalsPage({ approvals, problem, go }: { approvals?: Approval[]; problem?: Problem; go: (view: View, focus?: string) => void }) {
  return (
    <>
      <PageHeader crumb="Dashboard" title="Approvals" />
      <section className="card" aria-live="polite">
        <h2>Awaiting your decision</h2>
        {problem ? (
          <ProblemNotice problem={problem} />
        ) : !approvals ? (
          <div className="skeleton" />
        ) : approvals.length === 0 ? (
          <Empty line="Nothing awaits your decision" helper="Submissions you may approve, from every module, appear here." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Requested</th>
                <th scope="col">Decision</th>
                <th scope="col">About</th>
                <th scope="col">
                  <span className="visually-hidden">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((a) => (
                <tr key={a.key}>
                  <td className="num">{businessTime.format(new Date(a.requestedAt))}</td>
                  <td>{a.what}</td>
                  <td>{a.subject}</td>
                  <td className="num">
                    <button type="button" className="quiet" onClick={() => go(a.view, a.focus)}>
                      Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
