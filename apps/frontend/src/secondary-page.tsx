// Secondary market (DESIGN.md sidebar, DFABI; spec §5.7, §5.8 agreement). A bank: its Trade Proposals and the ones it
// received, each under its own maker-checker, and their Secondary Settlement by FoP transfer or by DvP atom, with the ledger
// evidence on the record; either bank cancels a DvP until it settles. BI: the Secondary Settlements its notary node sees on the ledger (#107's supervisory view); never the negotiation.
import { useEffect, useState, type FormEvent } from 'react';
import { getJson, send, usePoll, type Instruction, type Organization, type Page, type Problem, type RegistryInstance, type SecondaryTrade, type Session } from './api.ts';
import { wibInstant } from './auctions-page.tsx';
import { decidesInstruction, tradeActions } from './dfabi-actions.ts';
import { formatNominal, formatRupiah, nominalFromText } from './format.ts';
import { secondarySettlements, type SupervisedLedger } from './supervision.ts';
import { Bank, businessDate, businessTime, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill, time, useOrganizationNames } from './ui.tsx';

const operationNames: Record<string, string> = { 'trade.proposal': 'Trade Proposal', 'trade.acceptance': 'Trade Acceptance', 'trade.rejection': 'Trade Rejection' };

export function SecondaryMarketPage({ organization, session }: { organization: Organization; session: Session }) {
  return organization.role === 'bank' ? <BankSecondaryMarket organization={organization} session={session} /> : <BiSecondarySettlements />;
}

function BankSecondaryMarket({ organization, session }: { organization: Organization; session: Session }) {
  const trades = usePoll<SecondaryTrade[]>('/v1/secondary-trades');
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string>();
  const chosen = trades.data?.find((t) => t.tradeId === selected);
  const counterparty = (t: SecondaryTrade) => (t.side === 'SELL' ? t.buyer : t.seller);

  return (
    <>
      <PageHeader crumb="DFABI" title="Secondary market" />
      {session.user.roles.includes('bank.operator') && <ProposalForm organization={organization} session={session} onSent={trades.reload} />}
      <PendingTradeInstructions session={session} />
      <section className="card" aria-live="polite">
        <h2>Trades</h2>
        {trades.problem ? (
          <ProblemNotice problem={trades.problem} />
        ) : !trades.data ? (
          <div className="skeleton" />
        ) : trades.data.length === 0 ? (
          <Empty line="No trades yet" helper="Trade Proposals this bank makes, and those other banks send it, appear here." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Trade</th>
                <th scope="col">Side</th>
                <th scope="col">Counterparty</th>
                <th scope="col">Series</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col" className="num">Settlement date</th>
                <th scope="col" className="num">Version</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {trades.data.map((t) => (
                <tr
                  key={t.tradeId}
                  className="selectable"
                  aria-selected={selected === t.tradeId}
                  tabIndex={0}
                  onClick={() => setSelected(t.tradeId)}
                  onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(t.tradeId)}
                >
                  <td className="mono" title={t.tradeId}>
                    {middleTruncate(t.tradeId)}
                  </td>
                  <td>{t.side === 'SELL' ? 'Selling' : 'Buying'}</td>
                  <td>
                    <Bank id={counterparty(t)} names={names} />
                  </td>
                  <td>{t.seriesCode}</td>
                  <td className="num">{formatNominal(t.nominal)}</td>
                  <td className="num">{formatDate(t.settlementDate)}</td>
                  <td className="num">{t.version}</td>
                  <td>
                    <StatusPill status={t.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {chosen && <TradeDetail key={`${chosen.tradeId}/${chosen.version}`} trade={chosen} organization={organization} session={session} names={names} onChanged={trades.reload} />}
    </>
  );
}

/** A new Trade Proposal, or a new version of one of this bank's trades: FoP, to another bank, on an active Series. */
function ProposalForm({ organization, session, onSent, revising }: { organization: Organization; session: Session; onSent: () => void; revising?: SecondaryTrade }) {
  const names = useOrganizationNames();
  const registry = usePoll<Page<RegistryInstance>>(revising ? null : '/v1/asset-registry?limit=50');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [mode, setMode] = useState<'FOP' | 'DVP'>(revising?.settlementMode ?? 'FOP');
  const buyers = Object.entries(names).filter(([id]) => id !== organization.id && id !== 'bi');
  const series = (registry.data?.items ?? []).filter((i) => i.status === 'ACTIVE' && i.seriesCode !== 'RD');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const nominal = nominalFromText(String(data.get('nominal')));
    setSent(false);
    if (!nominal) {
      setProblem({ title: 'Enter the Nominal in whole rupiah', status: 400 });
      return;
    }
    setBusy(true);
    const payload = {
      ...(revising ? { tradeId: revising.tradeId, buyer: revising.buyer, seriesCode: revising.seriesCode } : { buyer: String(data.get('buyer')), seriesCode: String(data.get('seriesCode')) }),
      settlementMode: mode,
      nominal,
      ...(mode === 'DVP' ? { cleanPrice: String(data.get('cleanPrice')).trim().replace(',', '.') } : {}),
      settlementDate: String(data.get('settlementDate')),
      deadline: wibInstant(String(data.get('deadline'))),
    };
    const result = await send('POST', '/v1/instructions', { operation: 'trade.proposal', payload }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    if (!result.problem) {
      form.reset();
      setSent(true);
      onSent();
    }
  };

  return (
    <form className="card request-form" onSubmit={submit}>
      <h2>{revising ? `New version of this proposal (version ${revising.version + 1})` : 'Propose a trade'}</h2>
      {!revising && (
        <>
          <label>
            Buyer
            <select name="buyer" required>
              {buyers.map(([id, name]) => (
                <option key={id} value={id}>
                  {name} · DFABI Holding Wallet
                </option>
              ))}
            </select>
          </label>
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
          {registry.problem && <ProblemNotice problem={registry.problem} />}
        </>
      )}
      <label>
        Settlement mode
        <select name="settlementMode" value={mode} onChange={(event) => setMode(event.target.value as 'FOP' | 'DVP')}>
          <option value="FOP">Free of payment (FoP)</option>
          <option value="DVP">Delivery versus payment (DvP)</option>
        </select>
      </label>
      {mode === 'FOP' ? (
        <p className="helper">Free of payment (FoP): the DFABI moves in one transfer once the buyer accepts. Any payment is outside the sandbox.</p>
      ) : (
        <>
          <p className="helper">
            Delivery versus payment (DvP): DFABI against RD in one atom, both legs or neither. Both banks compute accrued interest and the Settlement Amount from the
            Series terms; a cum-coupon trade must settle before the Record Date.
          </p>
          <label>
            Clean price (% of Nominal)
            <input name="cleanPrice" inputMode="decimal" placeholder="99,25" autoComplete="off" required defaultValue={revising?.cleanPrice ?? undefined} />
          </label>
        </>
      )}
      <label>
        Nominal (Rp)
        <input name="nominal" inputMode="numeric" placeholder="1.000.000.000" autoComplete="off" required defaultValue={revising?.nominal.replace(/\B(?=(\d{3})+(?!\d))/g, '.')} />
      </label>
      <label>
        Settlement date
        <input name="settlementDate" type="date" required defaultValue={revising?.settlementDate} />
      </label>
      <label>
        {mode === 'DVP' ? 'Settlement deadline, D_trade (WIB)' : 'Trade deadline (WIB)'}
        <input name="deadline" type="datetime-local" required />
      </label>
      {problem && <ProblemNotice problem={problem} />}
      {sent && <p className="helper">Sent for approval by a Bank Approver.</p>}
      <button type="submit" className="primary" disabled={busy || (!revising && (buyers.length === 0 || series.length === 0))}>
        {revising ? 'Propose new version' : 'Propose trade'}
      </button>
    </form>
  );
}

/** Trade Proposals, Acceptances and Rejections awaiting a Bank Approver; nobody is offered Approve on their own request. */
function PendingTradeInstructions({ session }: { session: Session }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const names = useOrganizationNames();
  const [problem, setProblem] = useState<Problem>();
  const pending = instructions.data?.items.filter((i) => i.operation in operationNames && i.status === 'pending') ?? [];
  if (!instructions.data && !instructions.problem) return null;

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Awaiting approval</h2>
      {instructions.problem ? (
        <ProblemNotice problem={instructions.problem} />
      ) : pending.length === 0 ? (
        <Empty line="Nothing awaiting approval" helper="Trade Proposals, Acceptances and Rejections wait here for a Bank Approver." />
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Type</th>
              <th scope="col">Detail</th>
              <th scope="col">
                <span className="visually-hidden">Decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {pending.map((i) => (
              <tr key={i.id}>
                <td className="num">
                  {businessDate.format(new Date(i.createdAt))} {time.format(new Date(i.createdAt))}
                </td>
                <td>{operationNames[i.operation]}</td>
                <td>
                  {i.operation === 'trade.proposal' ? (
                    <>
                      {i.payload.seriesCode} · Nominal {formatNominal(i.payload.nominal ?? '0')} to <Bank id={i.payload.buyer ?? ''} names={names} />
                    </>
                  ) : (
                    <>
                      Version {i.payload.version} of trade <span className="mono">{middleTruncate(i.payload.tradeId ?? '')}</span>
                      {i.payload.reason && ` · ${i.payload.reason}`}
                    </>
                  )}
                </td>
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
                    <span className="helper">Awaiting a Bank Approver</span>
                  )}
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

function TradeDetail({ trade: t, organization, session, names, onChanged }: { trade: SecondaryTrade; organization: Organization; session: Session; names: Record<string, string>; onChanged: () => void }) {
  const actions = tradeActions(t, session.user, new Date());
  const [problem, setProblem] = useState<Problem>();
  const [sent, setSent] = useState<string>();
  const [rejecting, setRejecting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const dvp = t.settlementMode === 'DVP';

  const respond = async (operation: 'trade.acceptance' | 'trade.rejection', reason?: string) => {
    const result = await send('POST', '/v1/instructions', { operation, payload: { tradeId: t.tradeId, version: t.version, ...(reason ? { reason } : {}) } }, session.csrfToken);
    setProblem(result.problem);
    if (!result.problem) {
      setSent(`${operationNames[operation]} sent for approval by a Bank Approver.`);
      setRejecting(false);
      onChanged();
    }
  };
  const reject = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void respond('trade.rejection', String(new FormData(event.currentTarget).get('reason')));
  };
  const cancel = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await send('POST', `/v1/secondary-trades/${t.tradeId}/cancel`, { reason: String(new FormData(event.currentTarget).get('reason')) }, session.csrfToken);
    setProblem(result.problem);
    if (!result.problem) {
      setSent('Cancellation sent: the atom is cancelled and every lock returns to its owner.');
      setCancelling(false);
      onChanged();
    }
  };

  return (
    <>
      <section className="card">
        <h2>
          {t.side === 'SELL' ? 'Selling' : 'Buying'} · Trade Proposal version {t.version} <StatusPill status={t.status} />
        </h2>
        <dl className="facts">
          <dt>Trade id</dt>
          <dd className="mono">{t.tradeId}</dd>
          <dt>Seller</dt>
          <dd>
            <Bank id={t.seller} names={names} />
          </dd>
          <dt>Buyer</dt>
          <dd>
            <Bank id={t.buyer} names={names} />
          </dd>
          <dt>Series</dt>
          <dd>{t.seriesCode}</dd>
          <dt>Settlement mode</dt>
          <dd>{dvp ? 'Delivery versus payment (DvP)' : 'Free of payment (FoP)'}</dd>
          <dt>Nominal</dt>
          <dd>{formatNominal(t.nominal)}</dd>
          {dvp && (
            <>
              <dt>Clean price</dt>
              <dd className="tabular">{t.cleanPrice}%</dd>
              <dt>Accrued interest</dt>
              <dd className="tabular">{formatRupiah(t.accruedInterest ?? '0')}</dd>
              <dt>Settlement Amount</dt>
              <dd className="tabular">{formatRupiah(t.settlementAmount ?? '0')}</dd>
            </>
          )}
          <dt>Settlement date</dt>
          <dd>
            {formatDate(t.settlementDate)} · Business Calendar version {t.calendarVersion}
          </dd>
          <dt>{dvp ? 'Settlement deadline (D_trade)' : 'Trade deadline'}</dt>
          <dd>{businessTime.format(new Date(t.deadline))} WIB</dd>
          <dt>Proposal commitment</dt>
          <dd className="mono" title={t.commitment}>
            {middleTruncate(t.commitment)}
          </dd>
          <dt>Trade Acceptance</dt>
          <dd>{t.acceptance ? `Version ${t.acceptance.version}, binding its commitment` : 'Not accepted'}</dd>
          {t.failure && (
            <>
              <dt>{['REJECTED', 'EXPIRED', 'CANCELLED', 'FAILED'].includes(t.status) ? 'Reason' : 'Waiting on'}</dt>
              <dd>{t.failure}</dd>
            </>
          )}
        </dl>
        {actions.length > 0 && (
          <div className="actions">
            {actions.includes('accept') && (
              <button type="button" className="quiet" onClick={() => respond('trade.acceptance')}>
                Accept version {t.version}
              </button>
            )}
            {actions.includes('reject') && (
              <button type="button" className="quiet" onClick={() => setRejecting(true)}>
                Reject
              </button>
            )}
            {actions.includes('cancel') && (
              <button type="button" className="quiet" onClick={() => setCancelling(true)}>
                Cancel trade
              </button>
            )}
          </div>
        )}
        {cancelling && (
          <form className="request-form" onSubmit={cancel}>
            <label>
              Reason for cancelling
              <input name="reason" maxLength={500} required autoComplete="off" />
            </label>
            <button type="submit" className="quiet">
              Cancel this trade
            </button>
          </form>
        )}
        {rejecting && (
          <form className="request-form" onSubmit={reject}>
            <label>
              Reason
              <input name="reason" maxLength={500} required autoComplete="off" />
            </label>
            <button type="submit" className="quiet">
              Send Trade Rejection for approval
            </button>
          </form>
        )}
        {sent && <p className="helper">{sent}</p>}
        {problem && <ProblemNotice problem={problem} />}
      </section>
      {actions.includes('revise') && <ProposalForm organization={organization} session={session} onSent={onChanged} revising={t} />}
      <section className="card">
        <h2>Timeline</h2>
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Time</th>
              <th scope="col" className="num">Version</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {t.history.map((h) => (
              <tr key={`${h.status}/${h.version}/${h.at}`}>
                <td className="num">{businessTime.format(new Date(h.at))}</td>
                <td className="num">{h.version}</td>
                <td>
                  <StatusPill status={h.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card">
        <h2>Secondary Settlement</h2>
        <dl className="facts">
          {dvp ? (
            <>
              <dt>DFABI leg</dt>
              <dd>
                From the DFABI Holding Wallet of <Bank id={t.seller} names={names} /> to that of <Bank id={t.buyer} names={names} />
                {t.dfabiLockId && (
                  <>
                    {' '}
                    · lock{' '}
                    <span className="mono" title={t.dfabiLockId}>
                      {middleTruncate(t.dfabiLockId)}
                    </span>
                  </>
                )}
              </dd>
              <dt>RD leg</dt>
              <dd>
                {formatRupiah(t.settlementAmount ?? '0')} from the RD Settlement Wallet of <Bank id={t.buyer} names={names} /> to that of <Bank id={t.seller} names={names} />
                {t.rdLockId && (
                  <>
                    {' '}
                    · lock{' '}
                    <span className="mono" title={t.rdLockId}>
                      {middleTruncate(t.rdLockId)}
                    </span>
                  </>
                )}
              </dd>
              <dt>Atom</dt>
              <dd>
                {t.atom ? (
                  <span className="mono" title={t.atom}>
                    {middleTruncate(t.atom)}
                  </span>
                ) : (
                  'Not created yet'
                )}
              </dd>
            </>
          ) : (
            <>
              <dt>Transfer</dt>
              <dd>
                From the DFABI Holding Wallet of <Bank id={t.seller} names={names} /> to that of <Bank id={t.buyer} names={names} />; no RD leg
              </dd>
            </>
          )}
          <dt>Ledger transaction</dt>
          <dd>
            {t.ledger ? (
              <>
                <span className="mono" title={t.ledger.transactionHash}>
                  {middleTruncate(t.ledger.transactionHash)}
                </span>{' '}
                in block {t.ledger.blockNumber}
              </>
            ) : (
              'Not on the ledger yet'
            )}
          </dd>
          {t.attempt && (
            <>
              <dt>Settlement Attempt</dt>
              <dd>
                <StatusPill status={t.attempt.status} />
              </dd>
            </>
          )}
        </dl>
      </section>
    </>
  );
}

/**
 * BI: what reached the ledger between banks' DFABI Holding Wallets, from the supervisory view (#107). Each read is an
 * audited supervisory access, so the page reads once when opened and again only on Refresh.
 */
function BiSecondarySettlements() {
  const [ledger, setLedger] = useState<{ data?: SupervisedLedger; problem?: Problem }>({});
  const [reads, setReads] = useState(0);
  const names = useOrganizationNames();
  useEffect(() => {
    let active = true;
    getJson<SupervisedLedger>('/v1/supervision/ledger').then(
      (data) => active && setLedger({ data }),
      (problem: Problem) => active && setLedger({ problem }),
    );
    return () => {
      active = false;
    };
  }, [reads]);
  const settlements = ledger.data && secondarySettlements(ledger.data);

  return (
    <>
      <PageHeader crumb="DFABI" title="Secondary market">
        <button type="button" className="quiet" onClick={() => setReads((n) => n + 1)}>
          Refresh
        </button>
      </PageHeader>
      <p className="helper">Banks agree their trades without BI. BI sees each Secondary Settlement once it reaches the ledger. Each read of this page is recorded in the audit log.</p>
      <section className="card" aria-live="polite">
        <h2>Secondary Settlements on the ledger</h2>
        {ledger.problem ? (
          <ProblemNotice problem={ledger.problem} />
        ) : !settlements ? (
          <div className="skeleton" />
        ) : settlements.length === 0 ? (
          <Empty line="No Secondary Settlements yet" helper="DFABI transfers between banks appear here once they reach the ledger." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                <th scope="col">Seller</th>
                <th scope="col">Buyer</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col">Ledger transaction</th>
              </tr>
            </thead>
            <tbody>
              {settlements.map((m) => (
                <tr key={`${m.transactionHash}/${m.to!.owner}`}>
                  <td>{m.seriesCode}</td>
                  <td>
                    <Bank id={m.from!.organizationId!} names={names} />
                  </td>
                  <td>
                    <Bank id={m.to!.organizationId!} names={names} />
                  </td>
                  <td className="num">{formatRupiah(m.amount)}</td>
                  <td className="mono" title={m.transactionHash}>
                    {middleTruncate(m.transactionHash)} · block {m.blockNumber}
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
