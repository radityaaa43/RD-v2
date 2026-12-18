// DFABI policy on Policies & limits (spec §5.8, #97): a Series' market status and which banks' DFABI Holding Wallets may
// lock for a DvP. A BI Policy Administrator proposes each change, a BI Approver approves it here, then BI's backend applies
// it to the Series' DFABI core hook. The BI Supervisor and the Policy Administrator read the applied changes.
import { useState, type FormEvent } from 'react';
import { send, usePoll, type Instruction, type Page, type Problem, type RegistryInstance, type Session } from './api.ts';
import { decidesInstruction } from './dfabi-actions.ts';
import { Bank, businessTime, Empty, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

interface DfabiPolicyChange {
  instructionId: string;
  seriesCode: string;
  change: { change: 'market'; open: boolean } | { change: 'eligibility'; organizationId: string; eligible: boolean };
  status: 'PENDING' | 'APPLIED' | 'FAILED';
  failure: string | null;
  createdAt: string;
}

const operations = ['dfabi.market-status', 'dfabi.eligibility'];

export function DfabiPolicySection({ session }: { session: Session }) {
  const roles = session.user.roles;
  const proposes = roles.includes('bi.policy-admin');
  const reads = proposes || roles.includes('bi.supervisor');
  const names = useOrganizationNames();
  const registry = usePoll<Page<RegistryInstance>>('/v1/asset-registry?limit=50');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const changes = usePoll<DfabiPolicyChange[]>(reads ? '/v1/dfabi/policy/changes' : null);
  const [problem, setProblem] = useState<Problem>();
  const [sent, setSent] = useState(false);
  const series = (registry.data?.items ?? []).filter((i) => i.status === 'ACTIVE' && i.seriesCode !== 'RD');
  const banks = Object.entries(names).filter(([id]) => id !== 'bi');
  const pending = instructions.data?.items.filter((i) => operations.includes(i.operation) && i.status === 'pending') ?? [];

  const propose = async (event: FormEvent<HTMLFormElement>, operation: string, payload: (data: FormData) => object) => {
    event.preventDefault();
    const result = await send('POST', '/v1/instructions', { operation, payload: payload(new FormData(event.currentTarget)) }, session.csrfToken);
    setProblem(result.problem);
    setSent(!result.problem);
    instructions.reload();
  };
  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
    changes.reload();
  };
  const describe = (p: Instruction['payload'] & { open?: boolean; organizationId?: string; eligible?: boolean }, operation: string) =>
    operation === 'dfabi.market-status' ? (
      `${p.seriesCode} · ${p.open ? 'open the market' : 'close the market'}`
    ) : (
      <>
        {p.seriesCode} · <Bank id={p.organizationId ?? ''} names={names} /> DFABI Holding Wallet {p.eligible ? 'eligible for DvP' : 'not eligible'}
      </>
    );

  return (
    <>
      <section className="card" aria-live="polite">
        <h2>DFABI market and DvP eligibility</h2>
        <p className="helper">
          A closed market refuses new secondary transfers and DvP locks for the Series; Primary Award settlement from the custodian is not affected. Each change
          needs a BI Approver before BI applies it to the Series&apos; core hook.
        </p>
        {pending.length === 0 ? (
          <Empty line="No change awaits approval" helper="Market status and eligibility changes a BI Policy Administrator proposes wait here for a BI Approver." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Requested</th>
                <th scope="col">Change</th>
                <th scope="col">
                  <span className="visually-hidden">Decision</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pending.map((i) => (
                <tr key={i.id}>
                  <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                  <td>{describe(i.payload, i.operation)}</td>
                  <td className="num">
                    {decidesInstruction(i, session.user) ? (
                      <>
                        <button type="button" className="quiet" onClick={() => decide(i.id, 'reject')}>
                          Reject
                        </button>
                        <button type="button" className="quiet" onClick={() => decide(i.id, 'approve')}>
                          Approve
                        </button>
                      </>
                    ) : (
                      <span className="helper">Awaiting a BI Approver</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {proposes && (
          <>
            <form
              className="request-form"
              onSubmit={(event) => propose(event, 'dfabi.market-status', (data) => ({ seriesCode: String(data.get('seriesCode')), open: data.get('open') === 'true' }))}
            >
              <label>
                Series
                <select name="seriesCode" required>
                  {series.map((i) => (
                    <option key={i.instanceId} value={i.seriesCode}>
                      {i.seriesCode}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Market status
                <select name="open" required>
                  <option value="true">Open</option>
                  <option value="false">Closed</option>
                </select>
              </label>
              <button type="submit" className="quiet" disabled={series.length === 0}>
                Propose market status
              </button>
            </form>
            <form
              className="request-form"
              onSubmit={(event) =>
                propose(event, 'dfabi.eligibility', (data) => ({ seriesCode: String(data.get('seriesCode')), organizationId: String(data.get('organizationId')), eligible: data.get('eligible') === 'true' }))
              }
            >
              <label>
                Series
                <select name="seriesCode" required>
                  {series.map((i) => (
                    <option key={i.instanceId} value={i.seriesCode}>
                      {i.seriesCode}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Bank
                <select name="organizationId" required>
                  {banks.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name} · DFABI Holding Wallet
                    </option>
                  ))}
                </select>
              </label>
              <label>
                DvP eligibility
                <select name="eligible" required>
                  <option value="true">Eligible</option>
                  <option value="false">Not eligible</option>
                </select>
              </label>
              <button type="submit" className="quiet" disabled={series.length === 0 || banks.length === 0}>
                Propose eligibility
              </button>
            </form>
          </>
        )}
        {sent && <p className="helper">Sent for approval by a BI Approver.</p>}
        {(problem ?? registry.problem ?? instructions.problem) && <ProblemNotice problem={(problem ?? registry.problem ?? instructions.problem)!} />}
      </section>
      {reads && (
        <section className="card" aria-live="polite">
          <h2>DFABI policy changes</h2>
          {changes.problem ? (
            <ProblemNotice problem={changes.problem} />
          ) : !changes.data ? (
            <div className="skeleton" />
          ) : changes.data.length === 0 ? (
            <Empty line="No DFABI policy change yet" helper="Approved changes appear here once BI applies them to the Series' core hook." />
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col" className="num">Approved</th>
                  <th scope="col">Series</th>
                  <th scope="col">Change</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {changes.data.map((c) => (
                  <tr key={c.instructionId}>
                    <td className="num">{businessTime.format(new Date(c.createdAt))}</td>
                    <td>{c.seriesCode}</td>
                    <td>
                      {c.change.change === 'market' ? (
                        `Market ${c.change.open ? 'open' : 'closed'}`
                      ) : (
                        <>
                          <Bank id={c.change.organizationId} names={names} /> {c.change.eligible ? 'eligible' : 'not eligible'}
                        </>
                      )}
                      {c.failure && <p className="helper">{c.failure}</p>}
                    </td>
                    <td>
                      <StatusPill status={c.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </>
  );
}
