// The modules of the RD hook on Policies & limits (ADR-0025): a BI Policy Administrator prepares this build's version and
// proposes when it takes over, a BI Approver approves it here. A bank sees what BI announced on its RD wallet.
import { Fragment, useState, type FormEvent } from 'react';
import { send, usePoll, type Instruction, type Page, type Problem, type Session } from './api.ts';
import { wibInstant } from './auctions-page.tsx';
import { operationNames } from './dfabi-actions.ts';
import { businessTime, Decision, ProblemNotice, StatusPill } from './ui.tsx';

interface Replacement {
  id: string;
  module: string;
  status: 'PREPARING' | 'READY' | 'APPROVED' | 'CONFIRMED' | 'DIFFERS' | 'INSTALLED' | 'CANCELLING' | 'CANCELLED';
  toVersion: string;
  carried: { organizationId: string; wallet: string }[];
  noticeMs: number;
  activateAt: string | null;
  failure: string | null;
  createdAt: string;
}

const moduleNames: Record<string, string> = { RdPolicy: 'Policy', RdObligation: 'Payments', RdServicing: 'Coupon and principal payments' };
const moduleName = (module: string) => moduleNames[module] ?? module;
/** The contract's hash tells two versions apart; its first characters are enough to read aloud. */
const shortVersion = (version: string) => version.split('@')[1]?.slice(0, 10) ?? version;

const duration = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000} hours` : `${ms / 60_000} minutes`);

const tones = { PREPARING: 'pending', READY: 'neutral', APPROVED: 'pending', CONFIRMED: 'pending', DIFFERS: 'danger', INSTALLED: 'success', CANCELLING: 'pending', CANCELLED: 'neutral' } as const;

export function RdModulesSection({ session }: { session: Session }) {
  const proposes = session.user.roles.includes('bi.policy-admin');
  const modules = usePoll<{ modules: { module: string; version: string; replaceable: boolean }[]; replacements: Replacement[] }>('/v1/rd/modules');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const pending = instructions.data?.items.filter((i) => i.operation.startsWith('rd.module.') && i.status === 'pending') ?? [];

  const done = (next?: Problem) => {
    setProblem(next);
    modules.reload();
    instructions.reload();
  };
  const post = async (url: string, body: object) => {
    setBusy(true);
    const result = await send('POST', url, body, session.csrfToken);
    setBusy(false);
    done(result.problem);
  };
  const propose = (operation: string, replacementId: string) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const at = form.get('activateAt');
    void post('/v1/instructions', { operation, payload: { replacementId, ...(at && { activateAt: wibInstant(String(at)) }), reason: String(form.get('reason')) } });
  };

  if (modules.problem) {
    return (
      <section className="card">
        <h2>RD modules</h2>
        <ProblemNotice problem={modules.problem} />
      </section>
    );
  }
  const replacements = modules.data?.replacements ?? [];
  const open = replacements.find((r) => !['INSTALLED', 'CANCELLED'].includes(r.status));
  const asked = (operation: string) => pending.some((i) => i.operation === operation);
  return (
    <section className="card" aria-live="polite">
      <h2>RD modules</h2>
      <p className="helper">
        The rules of RD, each in a module that is replaced while RD circulates. A new version is prepared beside the one in use and takes over, with every value of
        the old one, at the time two persons approve. Until then no new Wallet is added to the policy.
      </p>
      {!modules.data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          {modules.data.modules.map((m) => (
            <Fragment key={m.module}>
              <dt>{moduleName(m.module)}</dt>
              <dd>
                <span className="mono" title={m.version}>
                  {shortVersion(m.version)}
                </span>
                {proposes && m.replaceable && (!open || ['PREPARING', 'READY'].includes(open.status)) && (
                  <button type="button" className="quiet" disabled={busy} onClick={() => post('/v1/rd/modules/replacements', { module: m.module })}>
                    {open ? 'Prepare again' : 'Prepare the new version'}
                  </button>
                )}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {replacements.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">
                Prepared
              </th>
              <th scope="col">Module</th>
              <th scope="col">New version</th>
              <th scope="col" className="num">
                Takes over
              </th>
              <th scope="col">Status</th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {replacements.map((r) => (
              <tr key={r.id}>
                <td className="num">{businessTime.format(new Date(r.createdAt))}</td>
                <td>{moduleName(r.module)}</td>
                <td className="mono" title={r.toVersion}>
                  {shortVersion(r.toVersion)}
                </td>
                <td className="num">{r.activateAt ? businessTime.format(new Date(r.activateAt)) : ''}</td>
                <td>
                  <StatusPill status={r.status} tone={r.status === 'INSTALLED' && r.failure ? 'danger' : tones[r.status]} />
                </td>
                <td>{r.failure}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pending.map((i) => (
        <p key={i.id} className="line">
          {operationNames[i.operation]}
          {i.payload.activateAt ? ` at ${businessTime.format(new Date(i.payload.activateAt))}` : ''}: {i.payload.reason}{' '}
          <Decision instruction={i} session={session} awaiting="a BI Approver" onDecided={done} />
        </p>
      ))}
      {proposes && open?.status === 'READY' && !asked('rd.module.replace') && (
        <form className="request-form freeze-form" onSubmit={propose('rd.module.replace', open.id)}>
          <p className="helper">
            The new {moduleName(open.module).toLowerCase()} module is ready with {open.carried.length} Wallets. Its time is at least {duration(open.noticeMs)} after the approval.
          </p>
          <label>
            Takes over at (WIB)
            <input name="activateAt" type="datetime-local" required />
          </label>
          <label>
            Reason
            <input name="reason" maxLength={500} autoComplete="off" required />
          </label>
          <button type="submit" className="quiet" disabled={busy}>
            Propose the replacement
          </button>
        </form>
      )}
      {proposes && (open?.status === 'APPROVED' || open?.status === 'CONFIRMED') && !asked('rd.module.cancel') && (
        <form className="request-form freeze-form" onSubmit={propose('rd.module.cancel', open.id)}>
          <label>
            Reason to call the replacement off
            <input name="reason" maxLength={500} autoComplete="off" required />
          </label>
          <button type="submit" className="quiet" disabled={busy}>
            Propose the cancellation
          </button>
        </form>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

/** On a bank: the module replacements BI announced that are still to come. Nothing to come, nothing shown. */
export function ModuleNotices() {
  const { data } = usePoll<{ id: string; module: string; version: string; activateAt: string }[]>('/v1/rd/module-notices');
  const coming = data?.filter((n) => new Date(n.activateAt) > new Date()) ?? [];
  if (coming.length === 0) return null;
  return (
    <section className="card" aria-live="polite">
      <h2>New RD rules announced by BI</h2>
      {coming.map((n) => (
        <p key={n.id}>
          {moduleName(n.module)} module, version{' '}
          <span className="mono" title={n.version}>
            {shortVersion(n.version)}
          </span>
          : from {businessTime.format(new Date(n.activateAt))}. Your RD and your open payments stay as they are.
        </p>
      ))}
    </section>
  );
}
