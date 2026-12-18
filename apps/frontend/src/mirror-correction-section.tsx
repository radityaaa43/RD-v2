// Mirror correction and Series pauses on Reconciliation (spec §9.5, §9.7, #105, ADR-0024). A failed callback leaves an
// Asset Instance's hook mirror behind canonical Noto for good: a BI Operator reads the correction BI computes from
// canonical Noto and asks for it, a different BI Approver approves it here, and BI's backend applies it from the recovery
// identity, then reconciles again. A Series' mirror mismatch pauses that Series' hook; a BI Policy Administrator asks to
// lift the pause, a BI Approver approves.
import { useState, type FormEvent } from 'react';
import { decideInstruction, getJson, send, usePoll, type Instruction, type Page, type Problem, type ReconciliationRun, type Session } from './api.ts';
import { decidesInstruction } from './dfabi-actions.ts';
import { formatRupiah } from './format.ts';
import { businessTime, Empty, middleTruncate, ProblemNotice, StatusPill } from './ui.tsx';

interface Correction {
  settledLocks: string[];
  adjustments: { wallet: string; amount: string }[];
}
interface AppliedCorrection {
  instructionId: string;
  seriesCode: string;
  correction: Correction;
  status: 'PENDING' | 'APPLIED' | 'FAILED';
  failure: string | null;
  rerunId: string | null;
  createdAt: string;
}

/** A signed raw amount: what a correction adds to or takes from a mirrored holding. */
const signed = (raw: string) => (raw.startsWith('-') ? `− ${formatRupiah(raw.slice(1))}` : `+ ${formatRupiah(raw)}`);

/** The instances whose latest run found an unexplained mirror difference, by Series code, with its incident. */
function mirrorMismatches(runs: ReconciliationRun[], scopes: string[]) {
  const latest = runs[0]?.findings ?? [];
  return latest.filter((f) => scopes.includes(f.scope) && f.class === 'MISMATCH' && f.incidentId && f.subject) as { subject: string; incidentId: string }[];
}

function Decision({ instruction, session, onDecided }: { instruction: Instruction; session: Session; onDecided: (problem?: Problem) => void }) {
  return decidesInstruction(instruction, session.user) ? (
    <>
      <button type="button" className="quiet" onClick={async () => onDecided(await decideInstruction(instruction.id, 'reject', session.csrfToken))}>
        Reject
      </button>
      <button type="button" className="quiet" onClick={async () => onDecided(await decideInstruction(instruction.id, 'approve', session.csrfToken))}>
        Approve
      </button>
    </>
  ) : (
    <span className="helper">Awaiting a BI Approver</span>
  );
}

export function MirrorCorrectionCard({ session, runs }: { session: Session; runs: ReconciliationRun[] }) {
  const asks = session.user.roles.includes('bi.operator');
  const corrections = usePoll<AppliedCorrection[]>('/v1/mirror-corrections');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [plan, setPlan] = useState<{ seriesCode: string; correction: Correction }>();
  const [problem, setProblem] = useState<Problem>();
  const differing = mirrorMismatches(runs, ['RD_MIRROR', 'DFABI_MIRROR']);
  const pending = instructions.data?.items.filter((i) => i.operation === 'mirror.correction' && i.status === 'pending') ?? [];
  const reload = (next?: Problem) => {
    setProblem(next);
    corrections.reload();
    instructions.reload();
  };

  const read = async (seriesCode: string) => {
    setProblem(undefined);
    try {
      setPlan({ seriesCode, correction: await getJson<Correction>(`/v1/mirror-corrections/plan?seriesCode=${encodeURIComponent(seriesCode)}`) });
    } catch (p) {
      setPlan(undefined);
      setProblem(p as Problem);
    }
  };
  const ask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!plan) return;
    const reason = String(new FormData(event.currentTarget).get('reason')).trim();
    const result = await send('POST', '/v1/instructions', { operation: 'mirror.correction', payload: { seriesCode: plan.seriesCode, ...plan.correction, reason } }, session.csrfToken);
    if (!result.problem) setPlan(undefined);
    reload(result.problem);
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Mirror correction</h2>
      <p className="helper">
        Brings an Asset Instance's policy balances back to the ledger after a failed callback. Ledger ownership and supply never change; reconciliation runs again
        after it.
      </p>
      {asks && differing.length > 0 && (
        <div className="request-form">
          {differing.map((d) => (
            <button key={d.subject} type="button" className="quiet" onClick={() => read(d.subject)}>
              Read the correction for {d.subject}
            </button>
          ))}
        </div>
      )}
      {plan && (
        <form className="request-form" onSubmit={ask}>
          <table>
            <caption>{plan.seriesCode}: the correction read from the ledger</caption>
            <thead>
              <tr>
                <th scope="col">Change</th>
                <th scope="col">Wallet or lock</th>
                <th scope="col" className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {plan.correction.settledLocks.map((lock) => (
                <tr key={lock}>
                  <td>Drop an ended lock</td>
                  <td className="mono" title={lock}>
                    {middleTruncate(lock)}
                  </td>
                  <td className="num">—</td>
                </tr>
              ))}
              {plan.correction.adjustments.map((a) => (
                <tr key={a.wallet}>
                  <td>Move the policy balance</td>
                  <td className="mono" title={a.wallet}>
                    {middleTruncate(a.wallet)}
                  </td>
                  <td className="num">{signed(a.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <label>
            Reason
            <input name="reason" autoComplete="off" maxLength={500} required />
          </label>
          <button type="submit" className="primary">
            Request mirror correction
          </button>
          <p className="helper">A BI Approver must approve it.</p>
        </form>
      )}
      {pending.length > 0 && (
        <table>
          <caption>Awaiting approval</caption>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Asset Instance</th>
              <th scope="col">Reason</th>
              <th scope="col">
                <span className="visually-hidden">Decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {pending.map((i) => (
              <tr key={i.id}>
                <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                <td>{i.payload.seriesCode}</td>
                <td>{i.payload.reason}</td>
                <td className="num">
                  <Decision instruction={i} session={session} onDecided={reload} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {corrections.problem ? (
        <ProblemNotice problem={corrections.problem} />
      ) : !corrections.data ? (
        <div className="skeleton" />
      ) : corrections.data.length === 0 ? (
        <Empty line="No mirror corrections" helper="An approved correction appears here with its outcome." />
      ) : (
        <table>
          <caption>Approved corrections</caption>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Asset Instance</th>
              <th scope="col" className="num">Ended locks</th>
              <th scope="col" className="num">Wallets moved</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {corrections.data.map((c) => (
              <tr key={c.instructionId} title={c.failure ?? undefined}>
                <td className="num">{businessTime.format(new Date(c.createdAt))}</td>
                <td>{c.seriesCode}</td>
                <td className="num">{c.correction.settledLocks.length}</td>
                <td className="num">{c.correction.adjustments.length}</td>
                <td>
                  <StatusPill status={c.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

/** A Series' hook pause set by an unexplained mirror difference: lifted only by an approved lift naming its incident. */
export function SeriesPauseCard({ session, runs }: { session: Session; runs: ReconciliationRun[] }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const lifts = instructions.data?.items.filter((i) => i.operation === 'dfabi.pause.lift' && i.status === 'pending') ?? [];
  const paused = mirrorMismatches(runs, ['DFABI_MIRROR']);
  const proposes = session.user.roles.includes('bi.policy-admin');
  if (paused.length === 0 && lifts.length === 0) return null;

  const ask = async (event: FormEvent<HTMLFormElement>, seriesCode: string, incidentId: string) => {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason')).trim();
    const result = await send('POST', '/v1/instructions', { operation: 'dfabi.pause.lift', payload: { seriesCode, incidentId, reason } }, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Series pauses</h2>
      <p className="helper">An unexplained mirror difference pauses that Series' DFABI transfers until a lift is approved.</p>
      {proposes &&
        paused.map((p) => (
          <form key={p.subject} className="request-form" onSubmit={(e) => ask(e, p.subject, p.incidentId)}>
            <label>
              Reason to lift the {p.subject} pause
              <input name="reason" autoComplete="off" maxLength={500} required />
            </label>
            <button type="submit" className="primary">
              Request lift
            </button>
          </form>
        ))}
      {lifts.length > 0 && (
        <table>
          <caption>Awaiting approval</caption>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Series</th>
              <th scope="col">Lift reason</th>
              <th scope="col">
                <span className="visually-hidden">Decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lifts.map((i) => (
              <tr key={i.id}>
                <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                <td>{i.payload.seriesCode}</td>
                <td>{i.payload.reason}</td>
                <td className="num">
                  <Decision
                    instruction={i}
                    session={session}
                    onDecided={(next) => {
                      setProblem(next);
                      instructions.reload();
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
