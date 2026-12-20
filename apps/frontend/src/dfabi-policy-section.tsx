// DFABI policy on Policies & limits (spec §5.8, #97): a Series' market status, which banks' DFABI Holding Wallets may lock
// for a DvP or are suspended or frozen, and pausing a whole Series. A BI Policy Administrator proposes each change, a BI Approver approves it here, then BI's backend applies
// it to the Series' DFABI core hook. The BI Supervisor and the Policy Administrator read the applied changes.
import { useState, type FormEvent } from 'react';
import { send, usePoll, type Instruction, type Page, type Problem, type RegistryInstance, type Session } from './api.ts';
import { Bank, businessTime, Decision, Empty, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

interface DfabiPolicyChange {
  instructionId: string;
  seriesCode: string;
  change: { change: 'market'; open: boolean } | { change: 'eligibility'; organizationId: string; eligible: boolean } | { change: 'freeze'; organizationId: string; frozen: boolean } | { change: 'suspension'; organizationId: string; suspended: boolean };
  status: 'PENDING' | 'APPLIED' | 'FAILED';
  failure: string | null;
  createdAt: string;
}

const operations = ['dfabi.market-status', 'dfabi.eligibility', 'dfabi.freeze', 'dfabi.suspension', 'dfabi.pause'];

/** What BI may do to one bank's DFABI Holding Wallet in a Series: one choice on the form, one Instruction each. */
const restrictions = [
  { name: 'Suspend: starts nothing new, still receives', operation: 'dfabi.suspension', payload: { suspended: true } },
  { name: 'End suspension', operation: 'dfabi.suspension', payload: { suspended: false } },
  { name: 'Freeze: neither sends nor receives', operation: 'dfabi.freeze', payload: { frozen: true } },
  { name: 'Release freeze', operation: 'dfabi.freeze', payload: { frozen: false } },
];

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
  const decided = (next?: Problem) => {
    setProblem(next);
    instructions.reload();
    changes.reload();
  };
  const describe = (p: Instruction['payload'] & { open?: boolean; organizationId?: string; eligible?: boolean; frozen?: boolean; suspended?: boolean }, operation: string) =>
    operation === 'dfabi.market-status' ? (
      `${p.seriesCode} · ${p.open ? 'open the market' : 'close the market'}`
    ) : operation === 'dfabi.pause' ? (
      `${p.seriesCode} · pause the Series: ${p.reason}`
    ) : operation === 'dfabi.freeze' ? (
      <>
        {p.seriesCode} · {p.frozen ? 'freeze' : 'release'} <Bank id={p.organizationId ?? ''} names={names} /> DFABI Holding Wallet
      </>
    ) : operation === 'dfabi.suspension' ? (
      <>
        {p.seriesCode} · {p.suspended ? 'suspend' : 'end the suspension of'} <Bank id={p.organizationId ?? ''} names={names} /> DFABI Holding Wallet
      </>
    ) : (
      <>
        {p.seriesCode} · <Bank id={p.organizationId ?? ''} names={names} /> DFABI Holding Wallet {p.eligible ? 'eligible for DvP' : 'not eligible'}
      </>
    );

  return (
    <>
      <section className="card" aria-live="polite">
        <h2>DFABI market, DvP eligibility, suspensions, freezes and pauses</h2>
        <p className="helper">
          A closed market refuses new secondary transfers and DvP locks for the Series; issuance by a Primary Award is not affected. A
          suspended DFABI Holding Wallet starts no transfer or lock, but still receives the Series and is paid and redeemed. A frozen one can neither send nor receive it; a paused Series moves for nobody until every pause is lifted on Reconciliation. Each change
          needs a BI Approver before BI applies it to the Series on the ledger.
        </p>
        {pending.length === 0 ? (
          <Empty line="No change awaits approval" helper="DFABI policy changes a BI Policy Administrator proposes wait here for a BI Approver." />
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
                    <Decision instruction={i} session={session} awaiting="a BI Approver" onDecided={decided} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {proposes && (
          <div className="request-pair">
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
            <form
              className="request-form"
              onSubmit={(event) => {
                const { operation, payload } = restrictions[Number(new FormData(event.currentTarget).get('restriction'))]!;
                propose(event, operation, (data) => ({ seriesCode: String(data.get('seriesCode')), organizationId: String(data.get('organizationId')), ...payload }));
              }}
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
                Restriction
                <select name="restriction" required>
                  {restrictions.map((r, i) => (
                    <option key={r.name} value={i}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" className="quiet" disabled={series.length === 0 || banks.length === 0}>
                Propose restriction
              </button>
            </form>
            <form
              className="request-form"
              onSubmit={(event) => propose(event, 'dfabi.pause', (data) => ({ seriesCode: String(data.get('seriesCode')), reason: String(data.get('reason')).trim() }))}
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
                Reason to pause
                <input name="reason" autoComplete="off" maxLength={500} required />
              </label>
              <button type="submit" className="quiet" disabled={series.length === 0}>
                Propose pause
              </button>
            </form>
          </div>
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
            <Empty line="No DFABI policy change yet" helper="Approved changes appear here once BI applies them to the Series on the ledger." />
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
                          <Bank id={c.change.organizationId} names={names} />{' '}
                          {c.change.change === 'freeze'
                            ? c.change.frozen ? 'frozen' : 'released'
                            : c.change.change === 'suspension'
                              ? c.change.suspended ? 'suspended' : 'no longer suspended'
                              : c.change.eligible ? 'eligible' : 'not eligible'}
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
