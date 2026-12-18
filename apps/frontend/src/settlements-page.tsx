// Settlements (DESIGN.md sidebar, Operations; spec §5.6): the Primary Awards this Organization settles by DvP, each with its
// Settlement detail (timeline, legs, ledger evidence, Settlement Attempt), and the balances they move. Ledger components
// appear only as evidence on the record (navigation decision 2026-12-18).
import { useState } from 'react';
import { send, usePoll, type DfabiBalance, type PrimaryAward, type Problem, type Session } from './api.ts';
import { cancelsAward } from './dfabi-actions.ts';
import { formatNominal, formatRupiah } from './format.ts';
import { Bank, businessTime, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

/** The steps of a Settlement Attempt, as people name them; recovery steps keep the backend's name. */
const stepNames: Record<string, string> = { lock: 'Lock', prepare: 'Prepare', atom: 'Create atom', delegate: 'Delegate lock', execute: 'Execute' };

export function SettlementsPage({ isBank, session }: { isBank: boolean; session: Session }) {
  const awards = usePoll<PrimaryAward[]>('/v1/primary-awards');
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string>();
  const chosen = awards.data?.find((w) => w.awardReference === selected);

  return (
    <>
      <PageHeader crumb="Operations" title="Settlements" />
      {isBank ? <HoldingBalances /> : <IssuerBalances />}
      <section className="card" aria-live="polite">
        <h2>Primary Awards</h2>
        {awards.problem ? (
          <ProblemNotice problem={awards.problem} />
        ) : !awards.data ? (
          <div className="skeleton" />
        ) : awards.data.length === 0 ? (
          <Empty
            line="No Primary Awards yet"
            helper={isBank ? 'Awards BI makes to this bank appear here once BI notifies them.' : 'Approved Awards appear here once their Tranche is minted to the Custodian Wallet.'}
          />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Award</th>
                {!isBank && <th scope="col">Bank</th>}
                <th scope="col">Series</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col" className="num">Price</th>
                <th scope="col" className="num">Settlement amount</th>
                <th scope="col" className="num">Settlement date</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {awards.data.map((w) => (
                <tr
                  key={w.awardReference}
                  className="selectable"
                  aria-selected={selected === w.awardReference}
                  tabIndex={0}
                  onClick={() => setSelected(w.awardReference)}
                  onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(w.awardReference)}
                >
                  <td className="mono" title={w.awardReference}>
                    {middleTruncate(w.awardReference)}
                  </td>
                  {!isBank && (
                    <td>
                      <Bank id={w.organizationId} names={names} />
                    </td>
                  )}
                  <td>{w.seriesCode}</td>
                  <td className="num">{formatNominal(w.nominal)}</td>
                  <td className="num">{w.price}%</td>
                  <td className="num">{formatRupiah(w.settlementAmount)}</td>
                  <td className="num">{formatDate(w.settlementDate)}</td>
                  <td>
                    <StatusPill status={w.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {chosen && <SettlementDetail award={chosen} isBank={isBank} names={names} session={session} onChange={awards.reload} />}
    </>
  );
}

/** A transaction as its hash, truncated with the full value in the tooltip, and its block. */
function Evidence({ hash, block }: { hash: string; block: number }) {
  return (
    <>
      <span className="mono" title={hash}>
        {middleTruncate(hash)}
      </span>{' '}
      in block {block}
    </>
  );
}

function SettlementDetail({ award: w, isBank, names, session, onChange }: { award: PrimaryAward; isBank: boolean; names: Record<string, string>; session: Session; onChange: () => void }) {
  const transactions = Object.entries(w.attempt?.transactions ?? {});
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  // T16-B: stops the Award; BI is told, and each side's Recovery Engine returns its own lock by canonical state.
  const cancel = async () => {
    setBusy(true);
    const result = await send('POST', `/v1/primary-awards/${encodeURIComponent(w.awardReference)}/cancel`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    onChange();
  };
  return (
    <>
      <section className="card">
        <h2>
          Primary Award <StatusPill status={w.status} />
        </h2>
        {cancelsAward(w, session.user) && (
          <p>
            <button type="button" className="quiet" disabled={busy} onClick={cancel}>
              Cancel Award and recover RD
            </button>{' '}
            <span className="helper">Only while its atom is not final; nothing is paid without DFABI delivered.</span>
          </p>
        )}
        {problem && <ProblemNotice problem={problem} />}
        <dl className="facts">
          <dt>Award reference</dt>
          <dd className="mono">{w.awardReference}</dd>
          {!isBank && (
            <>
              <dt>Bank</dt>
              <dd>
                <Bank id={w.organizationId} names={names} />
              </dd>
            </>
          )}
          <dt>Series</dt>
          <dd>{w.seriesCode}</dd>
          <dt>Tranche Reference</dt>
          <dd>{w.trancheReference}</dd>
          <dt>Nominal</dt>
          <dd>{formatNominal(w.nominal)}</dd>
          <dt>Price</dt>
          <dd>{w.price}% of face</dd>
          <dt>Settlement amount</dt>
          <dd>{formatRupiah(w.settlementAmount)} in RD</dd>
          <dt>Settlement date</dt>
          <dd>{formatDate(w.settlementDate)}</dd>
          <dt>Settles by</dt>
          <dd>{businessTime.format(new Date(w.deadline))} WIB</dd>
          {w.failure && (
            <>
              <dt>Failure</dt>
              <dd>{w.failure}</dd>
            </>
          )}
        </dl>
      </section>
      <section className="card">
        <h2>Timeline</h2>
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Time</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {w.history.map((h) => (
              <tr key={`${h.status}/${h.at}`}>
                <td className="num">{businessTime.format(new Date(h.at))}</td>
                <td>
                  <StatusPill status={h.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card">
        <h2>Legs</h2>
        <table>
          <thead>
            <tr>
              <th scope="col">Leg</th>
              <th scope="col">From and to</th>
              <th scope="col" className="num">Amount</th>
              <th scope="col">Lock</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>DFABI</td>
              <td>Custodian Wallet to the bank's DFABI Holding Wallet</td>
              <td className="num">Nominal {formatNominal(w.nominal)}</td>
              <td className="mono" title={w.dfabiLockId ?? undefined}>
                {w.dfabiLockId ? middleTruncate(w.dfabiLockId) : '—'}
              </td>
            </tr>
            <tr>
              <td>RD</td>
              <td>The bank's RD Settlement Wallet to the Treasury Wallet</td>
              <td className="num">{formatRupiah(w.settlementAmount)}</td>
              <td className="mono" title={w.rdLockId ?? undefined}>
                {w.rdLockId ? middleTruncate(w.rdLockId) : '—'}
              </td>
            </tr>
          </tbody>
        </table>
        <dl className="facts">
          <dt>Atom</dt>
          <dd className="mono" title={w.atom ?? undefined}>
            {w.atom ? middleTruncate(w.atom) : 'Not created yet'}
          </dd>
          <dt>Finality</dt>
          <dd>{w.finality ? <Evidence hash={w.finality.transactionHash} block={w.finality.blockNumber} /> : 'Not final yet'}</dd>
        </dl>
      </section>
      <section className="card">
        <h2>
          Settlement Attempt {w.attempt && <>{w.attempt.attemptNumber} <StatusPill status={w.attempt.status} /></>}
        </h2>
        {!w.attempt ? (
          <Empty line="No Settlement Attempt yet" helper="The attempt starts once this Organization prepares its leg." />
        ) : (
          <>
            <dl className="facts">
              <dt>Deadline</dt>
              <dd>{businessTime.format(new Date(w.attempt.deadline))} WIB</dd>
              {w.attempt.escalatedAt && (
                <>
                  <dt>Escalated</dt>
                  <dd>{businessTime.format(new Date(w.attempt.escalatedAt))} WIB</dd>
                </>
              )}
            </dl>
            {transactions.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Step</th>
                    <th scope="col">Transaction</th>
                  </tr>
                </thead>
                <tbody>
                  {transactions.map(([step, t]) => (
                    <tr key={step}>
                      <td>{stepNames[step] ?? step}</td>
                      <td>
                        <Evidence hash={t.transactionHash} block={t.blockNumber} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>
    </>
  );
}

/** A bank: what its DFABI Holding Wallet holds per Series, read from the ledger. */
function HoldingBalances() {
  const { data, problem } = usePoll<DfabiBalance[]>('/v1/dfabi/balances');
  return (
    <section className="card" aria-live="polite">
      <h2>DFABI Holding Wallet</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : data.length === 0 ? (
        <Empty line="No Series on the ledger yet" helper="Each active Series appears here with the Nominal this bank holds." />
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col" className="num">Nominal held</th>
            </tr>
          </thead>
          <tbody>
            {data.map((b) => (
              <tr key={b.seriesCode}>
                <td>{b.seriesCode}</td>
                <td className="num">{formatRupiah(b.balance ?? '0')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** BI: the Treasury Wallet's RD, and per Series the issuer inventory in the Custodian Wallet beside circulating supply. */
function IssuerBalances() {
  const treasury = usePoll<{ wallet: string; balance: string }>('/v1/rd/balance');
  const dfabi = usePoll<DfabiBalance[]>('/v1/dfabi/balances');
  return (
    <>
      <section className="kpi" aria-live="polite">
        <p className="kpi-label">Treasury Wallet</p>
        {treasury.problem ? (
          <ProblemNotice problem={treasury.problem} />
        ) : !treasury.data ? (
          <div className="skeleton" />
        ) : (
          <p className="kpi-value">{formatRupiah(treasury.data.balance)}</p>
        )}
        <p className="helper">RD received from Primary Awards, read from the ledger</p>
      </section>
      <section className="card" aria-live="polite">
        <h2>DFABI by Series</h2>
        {dfabi.problem ? (
          <ProblemNotice problem={dfabi.problem} />
        ) : !dfabi.data ? (
          <div className="skeleton" />
        ) : dfabi.data.length === 0 ? (
          <Empty line="No Series on the ledger yet" helper="Each active Series appears here once its Asset Instance is deployed." />
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Series</th>
                  <th scope="col" className="num">Issuer inventory (Custodian Wallet)</th>
                  <th scope="col" className="num">Circulating supply</th>
                </tr>
              </thead>
              <tbody>
                {dfabi.data.map((b) => (
                  <tr key={b.seriesCode}>
                    <td>{b.seriesCode}</td>
                    <td className="num">{formatRupiah(b.issuerInventory ?? '0')}</td>
                    <td className="num">{formatRupiah(b.circulatingSupply ?? '0')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="helper">Nominal. What the Custodian Wallet holds is unsold issuer inventory, not circulating supply: it circulates once a Primary Award delivers it to a bank.</p>
          </>
        )}
      </section>
    </>
  );
}
