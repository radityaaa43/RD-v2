// The Recovery Console (spec §9.8, ADR-0013, ADR-0024; Operations, navigation decision 2026-12-18): one per Organization.
// Settlement Attempts with what canonical state shows of them now, incidents with their lifecycle, and on BI the startup
// barrier and the latest reconciliation run. Every action here is an Instruction: an Operator asks, a different Approver
// decides, never on their own request. Pauses and mirror correction stay on Reconciliation, where their findings are.
import { Fragment, useState, type FormEvent } from 'react';
import { send, usePoll, type Instruction, type Page, type Problem, type ReconciliationRun, type Session } from './api.ts';
import type { View } from './approvals.ts';
import { actionName, flowName, incidentKindName, incidentStep, requestsRecovery } from './recovery-console.ts';
import { businessTime, Decision, Empty, middleTruncate, organizationName, PageHeader, ProblemNotice, StatusPill, TableFooter, useOrganizationNames } from './ui.tsx';

interface Attempt {
  id: string;
  operationType: string;
  businessReference: string;
  attemptNumber: number;
  parties: string[];
  status: string;
  deadline: string;
  phase: 'execution' | 'grace' | 'recovery';
  stale: boolean;
  locks: { lockId: string; amount: string; ownerOrganization: string }[];
  atom: { address: string } | null;
  escalatedAt: string | null;
}
interface AttemptDetail extends Attempt {
  canonical: { atom: string; action: { kind: string; reason?: string } } | null;
  canonicalFailure: string | null;
  recoveries: { instructionId: string; outcome: string | null; requestedAt: string }[];
}
interface Incident {
  id: string;
  kind: string;
  status: 'OPEN' | 'INVESTIGATING' | 'RESOLVED';
  raisedAt: string;
  events: { status: string; note: string; at: string }[];
}
interface Barrier {
  state: string;
  transitions: { state: string; at: string }[];
  lease: { validUntil: string | null; renewedAt: string | null };
}

const phaseNames = { execution: 'Within its deadline', grace: 'Grace period', recovery: 'Automatic recovery' };
const incidentTone = { OPEN: 'danger', INVESTIGATING: 'pending', RESOLVED: 'success' } as const;
const outcomeNames: Record<string, string> = { settled: 'Settled', cancelled: 'Cancelled, assets returned', 'awaiting-party': 'Waits for another party', escalated: 'Escalated' };

export function RecoveryConsolePage({ isBank, session, go }: { isBank: boolean; session: Session; go: (view: View) => void }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const roles = session.user.roles;
  return (
    <>
      <PageHeader crumb="Operations" title="Recovery Console" />
      {!isBank && roles.some((r) => ['bi.operator', 'bi.supervisor'].includes(r)) && <BarrierCard />}
      <ReconciliationCard go={go} isBank={isBank} />
      <AttemptsCard session={session} isBank={isBank} instructions={instructions} />
      <IncidentsCard session={session} isBank={isBank} instructions={instructions} />
    </>
  );
}

type Instructions = ReturnType<typeof usePoll<Page<Instruction>>>;

/** The startup barrier after a BI outage (spec §9.6): new mirror-dependent operations wait until READY. */
function BarrierCard() {
  const barrier = usePoll<Barrier>('/v1/startup-barrier');
  return (
    <section className="card" aria-live="polite">
      <h2>Startup barrier</h2>
      {barrier.problem ? (
        <ProblemNotice problem={barrier.problem} />
      ) : !barrier.data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          <dt>State</dt>
          <dd>
            <StatusPill status={barrier.data.state} tone={barrier.data.state === 'READY' ? 'success' : 'pending'} />
          </dd>
          <dt>Since</dt>
          <dd>{barrier.data.transitions.at(-1) ? businessTime.format(new Date(barrier.data.transitions.at(-1)!.at)) : '—'}</dd>
          <dt>Lease valid until</dt>
          <dd>{barrier.data.lease.validUntil ? businessTime.format(new Date(barrier.data.lease.validUntil)) : 'Not renewed yet'}</dd>
          <dt>What it holds</dt>
          <dd>New transfers, locks and mints wait until READY; recovery and cancellation never wait.</dd>
        </dl>
      )}
    </section>
  );
}

/**
 * The latest reconciliation run, by class. BI's findings, pauses and mirror correction are on Reconciliation; a bank's run
 * checks only its own trades and Settlement Attempts (D4), so its findings are listed here.
 */
function ReconciliationCard({ go, isBank }: { go: (view: View) => void; isBank: boolean }) {
  const runs = usePoll<Page<ReconciliationRun>>('/v1/reconciliation/runs?limit=1');
  const latest = runs.data?.items[0];
  const count = (c: string) => latest?.findings.filter((f) => f.class === c).length ?? 0;
  return (
    <section className="card" aria-live="polite">
      <h2>Reconciliation</h2>
      {runs.problem ? (
        <ProblemNotice problem={runs.problem} />
      ) : !runs.data ? (
        <div className="skeleton" />
      ) : !latest ? (
        <Empty line="No runs yet" helper="Reconciliation runs when the backend starts, on its interval, before every Checkpoint and after a mirror correction." />
      ) : (
        <dl className="facts">
          <dt>Latest run</dt>
          <dd>{businessTime.format(new Date(latest.startedAt))}</dd>
          <dt>Findings</dt>
          <dd>
            {latest.failure ? (
              <span title={latest.failure}>Not read: the ledger evidence was unavailable</span>
            ) : (
              `${count('MISMATCH')} mismatch · ${count('OVERDUE')} overdue · ${count('UNKNOWN')} unknown · ${count('EXPECTED')} expected`
            )}
          </dd>
          {isBank &&
            latest.findings
              .filter((f) => f.class !== 'EXPECTED')
              .map((f) => (
                <Fragment key={`${f.scope}-${f.subject}`}>
                  <dt>{f.scope === 'TRADE' ? 'Trade' : 'Settlement Attempt'}</dt>
                  <dd>
                    <code>{f.subject}</code> <StatusPill status={f.class} />
                  </dd>
                </Fragment>
              ))}
        </dl>
      )}
      {!isBank && (
        <p>
          <button type="button" className="quiet" onClick={() => go('reconciliation')}>
            Findings, pauses and mirror correction
          </button>
        </p>
      )}
    </section>
  );
}

function AttemptsCard({ session, isBank, instructions }: { session: Session; isBank: boolean; instructions: Instructions }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const attempts = usePoll<Page<Attempt>>(`/v1/settlement-attempts?limit=50${cursors.length ? `&cursor=${encodeURIComponent(cursors.at(-1)!)}` : ''}`);
  const [selected, setSelected] = useState<string>();
  return (
    <>
      <section className="card" aria-live="polite">
        <h2>Settlement Attempts</h2>
        {attempts.problem ? (
          <ProblemNotice problem={attempts.problem} />
        ) : !attempts.data ? (
          <div className="skeleton" />
        ) : attempts.data.items.length === 0 ? (
          <Empty line="No Settlement Attempts yet" helper="Every conversion, transfer, settlement, coupon and Redemption runs as attempts that appear here." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Business reference</th>
                <th scope="col">Flow</th>
                <th scope="col" className="num">Attempt</th>
                <th scope="col" className="num">Deadline</th>
                <th scope="col">Recovery</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {attempts.data.items.map((a) => (
                <tr
                  key={a.id}
                  className="selectable"
                  aria-selected={selected === a.id}
                  tabIndex={0}
                  onClick={() => setSelected(a.id)}
                  onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(a.id)}
                >
                  <td className="mono" title={a.businessReference}>
                    {middleTruncate(a.businessReference)}
                  </td>
                  <td>{flowName(a.operationType)}</td>
                  <td className="num">{a.attemptNumber}</td>
                  <td className="num">{businessTime.format(new Date(a.deadline))}</td>
                  <td>{a.stale ? 'Past its deadline' : a.status === 'PENDING' || a.status === 'UNKNOWN' ? phaseNames[a.phase] : '—'}</td>
                  <td>
                    <StatusPill status={a.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {attempts.data && attempts.data.items.length > 0 && (
          <TableFooter
            shown={attempts.data.items.length}
            previous={cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined}
            next={attempts.data.nextCursor ? () => setCursors([...cursors, attempts.data!.nextCursor!]) : undefined}
          />
        )}
      </section>
      {selected && <AttemptCard key={selected} id={selected} session={session} isBank={isBank} instructions={instructions} onChange={attempts.reload} />}
    </>
  );
}

function AttemptCard({ id, session, isBank, instructions, onChange }: { id: string; session: Session; isBank: boolean; instructions: Instructions; onChange: () => void }) {
  const attempt = usePoll<AttemptDetail>(`/v1/settlement-attempts/${id}`);
  const names = useOrganizationNames();
  const [problem, setProblem] = useState<Problem>();
  const pending = instructions.data?.items.filter((i) => i.operation === 'settlement-attempt.recover' && i.status === 'pending' && i.payload.attemptId === id) ?? [];
  const reload = (next?: Problem) => {
    setProblem(next);
    attempt.reload();
    instructions.reload();
    onChange();
  };
  const a = attempt.data;
  const request = async () => reload((await send('POST', '/v1/instructions', { operation: 'settlement-attempt.recover', payload: { attemptId: id } }, session.csrfToken)).problem);

  return (
    <section className="card" aria-live="polite">
      <h2>Settlement Attempt {a && <StatusPill status={a.status} />}</h2>
      {attempt.problem ? (
        <ProblemNotice problem={attempt.problem} />
      ) : !a ? (
        <div className="skeleton" />
      ) : (
        <>
          <dl className="facts">
            <dt>Business reference</dt>
            <dd className="mono">{a.businessReference}</dd>
            <dt>Flow</dt>
            <dd>
              {flowName(a.operationType)}, attempt {a.attemptNumber}
            </dd>
            <dt>Parties</dt>
            <dd>{a.parties.map((p) => organizationName(names, p)).join(', ')}</dd>
            <dt>Deadline</dt>
            <dd>{businessTime.format(new Date(a.deadline))} WIB</dd>
            <dt>Locks</dt>
            <dd>
              {a.locks.length === 0
                ? 'None'
                : a.locks.map((l) => (
                    <span key={l.lockId} title={l.lockId}>
                      <span className="mono">{middleTruncate(l.lockId)}</span> of {organizationName(names, l.ownerOrganization)}{' '}
                    </span>
                  ))}
            </dd>
            <dt>Atom</dt>
            <dd className="mono" title={a.atom?.address}>
              {a.atom ? middleTruncate(a.atom.address) : 'None'}
            </dd>
            {a.escalatedAt && (
              <>
                <dt>Escalated</dt>
                <dd>{businessTime.format(new Date(a.escalatedAt))}</dd>
              </>
            )}
            <dt>On the ledger now</dt>
            <dd>
              {a.canonical
                ? `Atom ${a.canonical.atom === 'NONE' ? 'none' : a.canonical.atom}. ${actionName(a.canonical.action)}`
                : a.canonicalFailure
                  ? `The node could not be read: ${a.canonicalFailure}`
                  : 'Ended; nothing left to read'}
            </dd>
          </dl>
          {requestsRecovery(a, session.user, { pending: pending.length > 0, running: a.recoveries.some((r) => r.outcome === null) }) && (
            <p>
              <button type="button" className="primary" onClick={request}>
                Request recovery
              </button>{' '}
              <span className="helper">
                {isBank ? 'A Bank Approver' : 'A BI Approver'} must approve it. The Recovery Engine then acts from the ledger with this Organization's own authority only.
              </span>
            </p>
          )}
          {(pending.length > 0 || a.recoveries.length > 0) && (
            <table>
              <caption>Recoveries</caption>
              <thead>
                <tr>
                  <th scope="col" className="num">Requested</th>
                  <th scope="col">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {pending.map((i) => (
                  <tr key={i.id}>
                    <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                    <td>
                      <Decision instruction={i} session={session} awaiting={isBank ? 'a Bank Approver' : 'a BI Approver'} onDecided={reload} />
                    </td>
                  </tr>
                ))}
                {a.recoveries.map((r) => (
                  <tr key={r.instructionId}>
                    <td className="num">{businessTime.format(new Date(r.requestedAt))}</td>
                    <td>{r.outcome ? outcomeNames[r.outcome] : 'Running'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

function IncidentsCard({ session, isBank, instructions }: { session: Session; isBank: boolean; instructions: Instructions }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const incidents = usePoll<Page<Incident>>(`/v1/incidents?limit=50${cursors.length ? `&cursor=${encodeURIComponent(cursors.at(-1)!)}` : ''}`);
  const [selected, setSelected] = useState<string>();
  const chosen = incidents.data?.items.find((i) => i.id === selected);
  return (
    <>
      <section className="card" aria-live="polite">
        <h2>Incidents</h2>
        {incidents.problem ? (
          <ProblemNotice problem={incidents.problem} />
        ) : !incidents.data ? (
          <div className="skeleton" />
        ) : incidents.data.items.length === 0 ? (
          <Empty line="No incidents" helper="An escalated Settlement Attempt or an unexplained reconciliation difference opens one here." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Raised</th>
                <th scope="col">Incident</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {incidents.data.items.map((i) => (
                <tr
                  key={i.id}
                  className="selectable"
                  aria-selected={selected === i.id}
                  tabIndex={0}
                  onClick={() => setSelected(i.id)}
                  onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(i.id)}
                >
                  <td className="num">{businessTime.format(new Date(i.raisedAt))}</td>
                  <td>{incidentKindName(i.kind)}</td>
                  <td>
                    <StatusPill status={i.status} tone={incidentTone[i.status]} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {incidents.data && incidents.data.items.length > 0 && (
          <TableFooter
            shown={incidents.data.items.length}
            previous={cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined}
            next={incidents.data.nextCursor ? () => setCursors([...cursors, incidents.data!.nextCursor!]) : undefined}
          />
        )}
      </section>
      {chosen && <IncidentCard key={chosen.id} incident={chosen} session={session} isBank={isBank} instructions={instructions} onChange={incidents.reload} />}
    </>
  );
}

function IncidentCard({ incident, session, isBank, instructions, onChange }: { incident: Incident; session: Session; isBank: boolean; instructions: Instructions; onChange: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const pending = instructions.data?.items.filter((i) => i.operation === 'incident.update' && i.status === 'pending' && i.payload.incidentId === incident.id) ?? [];
  const next = incidentStep(incident, session.user, pending.length > 0);
  const reload = (p?: Problem) => {
    setProblem(p);
    instructions.reload();
    onChange();
  };
  const ask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const note = String(new FormData(form).get('note')).trim();
    const result = await send('POST', '/v1/instructions', { operation: 'incident.update', payload: { incidentId: incident.id, status: next, note } }, session.csrfToken);
    if (!result.problem) form.reset();
    reload(result.problem);
  };

  return (
    <section className="card" aria-live="polite">
      <h2>
        {incidentKindName(incident.kind)} <StatusPill status={incident.status} tone={incidentTone[incident.status]} />
      </h2>
      <table>
        <caption>History</caption>
        <thead>
          <tr>
            <th scope="col" className="num">Time</th>
            <th scope="col">Step</th>
            <th scope="col">Note</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="num">{businessTime.format(new Date(incident.raisedAt))}</td>
            <td>Opened</td>
            <td>Raised by the backend</td>
          </tr>
          {incident.events.map((e) => (
            <tr key={e.at}>
              <td className="num">{businessTime.format(new Date(e.at))}</td>
              <td>{e.status === 'RESOLVED' ? 'Resolved' : 'Investigated'}</td>
              <td>{e.note}</td>
            </tr>
          ))}
          {pending.map((i) => (
            <tr key={i.id}>
              <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
              <td>{i.payload.status === 'RESOLVED' ? 'Resolution requested' : 'Investigation requested'}</td>
              <td>
                {i.payload.note} <Decision instruction={i} session={session} awaiting={isBank ? 'a Bank Approver' : 'a BI Approver'} onDecided={reload} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {next && (
        <form className="request-form" onSubmit={ask}>
          <label>
            {next === 'RESOLVED' ? 'How it was resolved' : 'What is being investigated'}
            <input name="note" autoComplete="off" maxLength={500} required />
          </label>
          <button type="submit" className="quiet">
            {next === 'RESOLVED' ? 'Request resolution' : 'Request investigation'}
          </button>
          <p className="helper">{isBank ? 'A Bank Approver' : 'A BI Approver'} must approve it. An incident is resolved only once its cause is gone.</p>
        </form>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
