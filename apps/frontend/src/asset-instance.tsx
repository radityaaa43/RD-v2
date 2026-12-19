import { useState } from 'react';
import { send, usePoll, type AssetInstance, type Problem, type Session } from './api.ts';
import { instanceActions, type InstanceAction } from './asset-instance-actions.ts';
import { businessTime, middleTruncate, ProblemNotice, StatusPill } from './ui.tsx';

const actionLabels: Record<InstanceAction, string> = {
  submit: 'Submit for approval',
  approve: 'Approve and deploy',
  reject: 'Reject',
  resume: 'Resume deployment',
  abandon: 'Abandon',
};

const actionPaths: Record<InstanceAction, string> = { submit: 'submit', approve: 'approve', reject: 'reject', resume: 'deploy', abandon: 'abandon' };

/** One Asset Instance, of RD or of a Series: its terms, the actions this User may take, and its deployment steps. */
export function InstanceDetail({ id, session, nameOf, onChanged }: { id: string; session: Session; nameOf: (id: string) => string; onChanged: () => void }) {
  const { data, problem, reload } = usePoll<AssetInstance>(`/v1/asset-instances/${id}`);
  const [actionProblem, setActionProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const act = async (action: InstanceAction) => {
    setBusy(true);
    const result = await send<AssetInstance>('POST', `/v1/asset-instances/${id}/${actionPaths[action]}`, undefined, session.csrfToken);
    setBusy(false);
    setActionProblem(result.problem);
    reload();
    onChanged();
  };

  return (
    <section className="card">
      <h2>Asset Instance</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : (
        <>
          <dl className="facts">
            <dt>Status</dt>
            <dd>
              <StatusPill status={data.status} />
              {data.stoppedAt && <span className="helper"> Stopped at {data.stoppedAt}</span>}
            </dd>
            {data.seriesId ? (
              <>
                <dt>Series</dt>
                <dd>{data.seriesCode}</dd>
                <dt>Terms version</dt>
                <dd>{data.termsVersion}</dd>
              </>
            ) : (
              <>
                <dt>Token name</dt>
                <dd>{data.terms.tokenName}</dd>
                <dt>Symbol</dt>
                <dd>{data.terms.symbol}</dd>
                <dt>Currency</dt>
                <dd>{data.terms.currency}</dd>
                <dt>Ledger scale</dt>
                <dd>{data.terms.ledgerScale}</dd>
                <dt>Mock RTGS conversion account</dt>
                <dd>{nameOf(data.terms.mockRtgsConversionAccount)}</dd>
                <dt>Business Calendar</dt>
                <dd>{data.terms.businessCalendar}</dd>
              </>
            )}
          </dl>
          <div className="actions">
            {instanceActions(data, session.user).map((action) => (
              <button key={action} type="button" className="quiet" disabled={busy} onClick={() => act(action)}>
                {actionLabels[action]}
              </button>
            ))}
          </div>
          {actionProblem && <ProblemNotice problem={actionProblem} />}
          {data.steps && data.steps.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th scope="col" className="num">Step</th>
                  <th scope="col">Action</th>
                  <th scope="col">Transaction</th>
                  <th scope="col">Contract</th>
                  <th scope="col" className="num">Completed</th>
                </tr>
              </thead>
              <tbody>
                {data.steps.map((s) => (
                  <tr key={s.step}>
                    <td className="num">{s.position}</td>
                    <td>{s.name}</td>
                    <td className="mono" title={s.transactionId ?? undefined}>
                      {s.transactionId ? middleTruncate(s.transactionId) : '—'}
                    </td>
                    <td className="mono" title={s.contractAddress ?? undefined}>
                      {s.contractAddress ? middleTruncate(s.contractAddress) : '—'}
                    </td>
                    <td className="num">{businessTime.format(new Date(s.completedAt))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

