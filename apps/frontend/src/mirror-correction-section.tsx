// Mirror correction and Series pauses on Reconciliation (spec §9.5, §9.7, #105, ADR-0024). A failed callback leaves an
// Asset Instance's hook mirror behind canonical Noto for good: a BI Operator reads the correction BI computes from
// canonical Noto and asks for it, a different BI Approver approves it here, and BI's backend applies it from the recovery
// identity, then reconciles again. A Series' mirror mismatch pauses that Series' hook; a BI Policy Administrator asks to
// lift the pause, a BI Approver approves.
import { useState, type FormEvent } from 'react';
import { getJson, send, usePoll, type Instruction, type Page, type PauseInForce, type Problem, type ReconciliationRun, type RegistryInstance, type Session } from './api.ts';
import { formatRupiah } from './format.ts';
import { walletName } from './supervision.ts';
import { Bank, businessTime, Decision, Empty, middleTruncate, ProblemNotice, StatusPill, TableFooter, useOrganizationNames } from './ui.tsx';

interface Adjustment {
  wallet: string;
  amount: string;
  organizationId?: string | null;
  walletId?: string | null;
}
/** A correction; a reader without per-owner access (spec §8.4) gets no adjustments, only how many Wallets move and by how much in all. */
interface Correction {
  settledLocks: string[];
  adjustments: Adjustment[];
  walletsAdjusted?: number;
  netAdjustment?: string;
}
interface MirrorCorrection {
  instructionId: string;
  seriesCode: string;
  correction: Correction;
  status: 'REQUESTED' | 'PENDING' | 'APPLIED' | 'FAILED';
  failure: string | null;
  rerunId: string | null;
  makerId: string;
  reason?: string;
  createdAt: string;
}

/** A signed raw amount: what a correction adds to or takes from a mirrored holding. RD in rupiah; DFABI as Nominal (DESIGN.md §7). */
const signed = (raw: string) => (raw.startsWith('-') ? `− ${formatRupiah(raw.slice(1))}` : `+ ${formatRupiah(raw)}`);
const amountLabel = (seriesCode: string) => (seriesCode === 'RD' ? 'Amount' : 'Nominal');

/** The instances whose latest run found an unexplained mirror difference, by Series code, with its incident. */
function mirrorMismatches(runs: ReconciliationRun[], scopes: string[]) {
  const latest = runs[0]?.findings ?? [];
  return latest.filter((f) => scopes.includes(f.scope) && f.class === 'MISMATCH' && f.incidentId && f.subject) as { subject: string; incidentId: string }[];
}

/** A Wallet as people name it: its bank and Wallet, or for BI the Wallet alone; one no Organization holds is "Unknown Wallet". */
function WalletName({ adjustment: a, names }: { adjustment: Adjustment; names: Record<string, string> }) {
  const name = walletName({ owner: a.wallet, organizationId: a.organizationId ?? null, wallet: a.walletId ?? null }) || 'Unknown Wallet';
  return a.organizationId && names[a.organizationId] ? (
    <>
      <Bank id={a.organizationId} names={names} /> · {name}
    </>
  ) : (
    <>{name}</>
  );
}

/** Exactly what a correction does (DESIGN.md §4: a decision restates the instruction), or its totals for a masked reader. */
function CorrectionDetail({ seriesCode, correction, names }: { seriesCode: string; correction: Correction; names: Record<string, string> }) {
  const masked = correction.walletsAdjusted !== undefined;
  return (
    <>
      <dl className="facts">
        <dt>Series</dt>
        <dd>{seriesCode}</dd>
        <dt>Ended locks dropped</dt>
        <dd className="num">{correction.settledLocks.length}</dd>
        {masked && (
          <>
            <dt>Wallets moved</dt>
            <dd className="num">{correction.walletsAdjusted}</dd>
            <dt>Net change ({amountLabel(seriesCode)})</dt>
            <dd className="num">{signed(correction.netAdjustment ?? '0')}</dd>
          </>
        )}
      </dl>
      {!masked && (
        <table>
          <thead>
            <tr>
              <th scope="col">Change</th>
              <th scope="col">Wallet or lock</th>
              <th scope="col" className="num">
                {amountLabel(seriesCode)}
              </th>
            </tr>
          </thead>
          <tbody>
            {correction.settledLocks.map((lock) => (
              <tr key={lock}>
                <td>Drop an ended lock</td>
                <td className="mono" title={lock}>
                  {middleTruncate(lock)}
                </td>
                <td className="num">—</td>
              </tr>
            ))}
            {correction.adjustments.map((a) => (
              <tr key={a.wallet}>
                <td>Move the policy balance</td>
                <td title={a.wallet}>
                  <WalletName adjustment={a} names={names} />
                </td>
                <td className="num">{signed(a.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function MirrorCorrectionCard({ session, runs }: { session: Session; runs: ReconciliationRun[] }) {
  const asks = session.user.roles.includes('bi.operator');
  const names = useOrganizationNames();
  const corrections = usePoll<MirrorCorrection[]>('/v1/mirror-corrections');
  const [plan, setPlan] = useState<{ seriesCode: string; correction: Correction }>();
  const [problem, setProblem] = useState<Problem>();
  const differing = mirrorMismatches(runs, ['RD_MIRROR', 'DFABI_MIRROR']);
  const requested = corrections.data?.filter((c) => c.status === 'REQUESTED') ?? [];
  const approved = corrections.data?.filter((c) => c.status !== 'REQUESTED') ?? [];
  const reload = (next?: Problem) => {
    setProblem(next);
    corrections.reload();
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
    const { settledLocks, adjustments } = plan.correction;
    const payload = { seriesCode: plan.seriesCode, settledLocks, adjustments: adjustments.map(({ wallet, amount }) => ({ wallet, amount })), reason };
    const result = await send('POST', '/v1/instructions', { operation: 'mirror.correction', payload }, session.csrfToken);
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
          <p className="helper">{plan.seriesCode}: the correction read from the ledger</p>
          <CorrectionDetail seriesCode={plan.seriesCode} correction={plan.correction} names={names} />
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
      {requested.map((c) => (
        <div key={c.instructionId} className="request-form">
          <p className="helper">
            Awaiting approval · requested {businessTime.format(new Date(c.createdAt))} · {c.reason}
          </p>
          <CorrectionDetail seriesCode={c.seriesCode} correction={c.correction} names={names} />
          <div>
            <Decision
              instruction={{ id: c.instructionId, operation: 'mirror.correction', status: 'pending', makerId: c.makerId }}
              session={session}
              awaiting="a BI Approver"
              onDecided={reload}
            />
          </div>
        </div>
      ))}
      {corrections.problem ? (
        <ProblemNotice problem={corrections.problem} />
      ) : !corrections.data ? (
        <div className="skeleton" />
      ) : approved.length === 0 ? (
        <Empty line="No mirror corrections" helper="An approved correction appears here with its outcome." />
      ) : (
        <>
          <table>
            <caption>Approved corrections</caption>
            <thead>
              <tr>
                <th scope="col" className="num">Requested</th>
                <th scope="col">Series</th>
                <th scope="col" className="num">Ended locks</th>
                <th scope="col" className="num">Wallets moved</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {approved.map((c) => (
                <tr key={c.instructionId} title={c.failure ?? undefined}>
                  <td className="num">{businessTime.format(new Date(c.createdAt))}</td>
                  <td>{c.seriesCode}</td>
                  <td className="num">{c.correction.settledLocks.length}</td>
                  <td className="num">{c.correction.walletsAdjusted ?? c.correction.adjustments.length}</td>
                  <td>
                    <StatusPill status={c.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <TableFooter shown={approved.length} />
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

/** The pauses in force, and the form that asks to lift one of them: the others stay in force. */
export function PausesInForce({ pauses, proposes, onLift }: { pauses: PauseInForce[]; proposes: boolean; onLift: (pause: PauseInForce, reason: string) => void }) {
  if (pauses.length === 0) return null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const pause = pauses.find((p) => p.id === data.get('pauseId'));
    if (pause) onLift(pause, String(data.get('reason')).trim());
  };
  return (
    <>
      <table>
        <caption>In force</caption>
        <thead>
          <tr>
            <th scope="col" className="num">Since</th>
            <th scope="col">Asset</th>
            <th scope="col">Reason</th>
            <th scope="col">Incident</th>
            <th scope="col">Ledger</th>
          </tr>
        </thead>
        <tbody>
          {pauses.map((p) => (
            <tr key={p.id}>
              <td className="num">{businessTime.format(new Date(p.changedAt))}</td>
              <td>{p.seriesCode}</td>
              <td>{p.reason}</td>
              <td className="mono" title={p.incidentId ?? undefined}>
                {p.incidentId ? middleTruncate(p.incidentId) : '—'}
              </td>
              <td>
                {p.appliedOnLedger ? 'Applied' : 'Not yet applied'}
                {p.failure && <p className="helper">{p.failure}</p>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {proposes && (
        <form className="request-form" onSubmit={submit}>
          <label>
            Pause to lift
            <select name="pauseId" required>
              {pauses.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.seriesCode} · {p.reason}
                </option>
              ))}
            </select>
          </label>
          <label>
            Reason to lift
            <input name="reason" autoComplete="off" maxLength={500} required />
          </label>
          <button type="submit" className="quiet">
            Request lift
          </button>
          <p className="helper">A BI Approver must approve the lift. Any other pause stays in force.</p>
        </form>
      )}
    </>
  );
}

const compromiseReasons = { upgraded: 'Noto contract upgraded', 'implementation-changed': 'Noto implementation changed', 'bytecode-changed': 'Noto bytecode changed' };

/**
 * The Asset Instances whose Noto contract is not the one deployed. BI suspended each at once. A BI Operator then asks, and a
 * BI Approver approves: COMPROMISED on the ledger, for good, or back to service, if the finding was wrong.
 */
function CompromisedInstances({ instances, instructions, session, onAsk, onDecided }: { instances: RegistryInstance[]; instructions: Instruction[]; session: Session; onAsk: (operation: string, payload: { instanceId: string; reason?: string }) => void; onDecided: (problem?: Problem) => void }) {
  if (instances.length === 0) return null;
  const pendingOf = (i: RegistryInstance) =>
    instructions.filter((x) => (x.operation === 'instance.declare-compromised' || x.operation === 'instance.clear') && x.status === 'pending' && x.payload.instanceId?.toLowerCase() === i.instanceId.toLowerCase());
  const undecided = instances.filter((i) => i.status !== 'COMPROMISED' && !i.compromise?.declared && !i.compromise?.cleared && pendingOf(i).length === 0);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onAsk('instance.clear', { instanceId: String(data.get('instanceId')), reason: String(data.get('reason')).trim() });
  };
  return (
    <>
      <table>
        <caption>Compromised</caption>
        <thead>
          <tr>
            <th scope="col" className="num">Since</th>
            <th scope="col">Asset</th>
            <th scope="col">Reason</th>
            <th scope="col">Suspension on the ledger</th>
            <th scope="col">Decision</th>
          </tr>
        </thead>
        <tbody>
          {instances.map((i) => {
            const pending = pendingOf(i);
            return (
              <tr key={i.instanceId}>
                <td className="num">{i.compromisedAt && businessTime.format(new Date(i.compromisedAt))}</td>
                <td>{i.seriesCode}</td>
                <td>{i.compromise?.reasons.map((r) => compromiseReasons[r]).join(', ')}</td>
                <td>{i.compromise?.hookPause === 'paused' ? 'Applied' : 'Not yet applied'}</td>
                <td className="wrap">
                  {i.status === 'COMPROMISED' ? (
                    'Declared on the ledger'
                  ) : i.compromise?.declared ? (
                    'Declaration approved, not yet on the ledger'
                  ) : i.compromise?.cleared ? (
                    'Return to service approved, not yet done'
                  ) : pending.length > 0 ? (
                    pending.map((x) => (
                      <div key={x.id}>
                        {x.operation === 'instance.clear' ? `Return to service: ${x.payload.reason}` : 'Declare COMPROMISED, for good'}{' '}
                        <Decision instruction={x} session={session} awaiting="a BI Approver" onDecided={onDecided} />
                      </div>
                    ))
                  ) : session.user.roles.includes('bi.operator') ? (
                    <button type="button" className="quiet" onClick={() => onAsk('instance.declare-compromised', { instanceId: i.instanceId })}>
                      Request declaration
                    </button>
                  ) : (
                    'Awaiting a BI Operator'
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {undecided.length > 0 && session.user.roles.includes('bi.operator') && (
        <form className="request-form" onSubmit={submit}>
          <label>
            Asset found wrongly
            <select name="instanceId" required>
              {undecided.map((i) => (
                <option key={i.instanceId} value={i.instanceId}>
                  {i.seriesCode}
                </option>
              ))}
            </select>
          </label>
          <label>
            Why the finding was wrong
            <input name="reason" autoComplete="off" maxLength={500} required />
          </label>
          <button type="submit" className="quiet">
            Request return to service
          </button>
          <p className="helper">A BI Approver must approve it. The asset stays suspended while its contract still differs from the one deployed.</p>
        </form>
      )}
    </>
  );
}

/** The Series' hook pauses, set by an unexplained mirror difference or by a BI Policy Administrator; each lifted on its own. */
export function SeriesPauseCard({ session }: { session: Session }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const pauses = usePoll<PauseInForce[]>('/v1/dfabi/pauses');
  const registry = usePoll<Page<RegistryInstance>>('/v1/asset-registry?limit=50');
  const [problem, setProblem] = useState<Problem>();
  const lifts = instructions.data?.items.filter((i) => i.operation === 'dfabi.pause.lift' && i.status === 'pending') ?? [];
  const inForce = pauses.data ?? [];
  const compromised = registry.data?.items.filter((i) => i.integrityStatus === 'COMPROMISED' && i.status !== 'RETIRED') ?? [];
  if (inForce.length === 0 && lifts.length === 0 && compromised.length === 0 && !pauses.problem) return null;

  const ask = async ({ id: pauseId, seriesCode }: PauseInForce, reason: string) => {
    const result = await send('POST', '/v1/instructions', { operation: 'dfabi.pause.lift', payload: { seriesCode, pauseId, reason } }, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };
  const askDecision = async (operation: string, payload: { instanceId: string; reason?: string }) => {
    const result = await send('POST', '/v1/instructions', { operation, payload }, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Series pauses</h2>
      <p className="helper">
        An unexplained mirror difference or a BI Policy Administrator's approved request pauses a Series' DFABI transfers. The Series opens once every pause of it is
        lifted.
      </p>
      <CompromisedInstances
        instances={compromised}
        instructions={instructions.data?.items ?? []}
        session={session}
        onAsk={askDecision}
        onDecided={(next) => {
          setProblem(next);
          instructions.reload();
          registry.reload();
        }}
      />
      <PausesInForce pauses={inForce} proposes={session.user.roles.includes('bi.policy-admin')} onLift={ask} />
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
                    awaiting="a BI Approver"
                    onDecided={(next) => {
                      setProblem(next);
                      instructions.reload();
                      pauses.reload();
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {lifts.length > 0 && <TableFooter shown={lifts.length} />}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
