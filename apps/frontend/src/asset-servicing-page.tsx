// Asset servicing (DESIGN.md sidebar, DFABI; spec §5.9, §5.10): Coupon Events and Redemption. BI sees each coupon of its
// fixed coupon Series with its Record Date and Checkpoint; a BI Operator takes the Record Date snapshot once the Checkpoint
// has passed, and a BI Approver, never the maker, approves the Entitlements. BI then funds the event and, on the payment
// date, pays each Entitlement from the Treasury Wallet (#100); a BI Operator retries a reverted payment. A bank sees the
// Coupon Events BI notified it of, with only its own Entitlements, their calculation and their payment. Ledger evidence
// (Checkpoint block, commitment, registration, funding, Coupon Payments) appears on the Coupon Event's detail.
// Redemption: a BI Operator takes a Series' snapshot at its trading cutoff; a BI Approver, then for SBN the Issuer
// Representative, approve; BI funds it once. Each holder bank's Operator redeems its own holding; BI pays from Maturity.
// BI also sees each Tranche's Primary Award proceeds sweep (spec §5.11): a BI Operator proposes it once every Award is
// terminal and the unsold inventory is burned, a BI Approver, never the maker, approves it, and Mock RTGS credits the
// issuer's account only once the Treasury Wallet's burn is final.
// Retirement (spec §5.11): a BI Operator checks a MATURED Series against every condition and requests its Retirement; a BI
// Approver, then for SBN the Issuer Representative, approve. BI's backend checks everything again, then the hook and the
// registry move to RETIRED; nothing is deleted.
import { useState, type FormEvent } from 'react';
import { send, usePoll, type AssetInstance, type CouponEvent, type CouponScheduleEntry, type Instruction, type InventoryBurn, type MintAuthorization, type Page, type PrimaryAward, type Problem, type ProceedsSweep, type Redemption, type RedemptionEvent, type Retirement, type RetirementCheck, type RetirementCondition, type Session } from './api.ts';
import { canProposeSweep, canRequestCouponOverride, decidesSweep, redeems, redemptionEventActions, requestsRetirement, retirementActions } from './dfabi-actions.ts';
import { formatNominal, formatRupiah } from './format.ts';
import { Bank, businessTime, Decision, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill, TableFooter, useOrganizationNames } from './ui.tsx';

/** Raw DFABI units as Nominal in rupiah. */
const nominal = (raw: string) => formatNominal((BigInt(raw) / 10_000n).toString());

const biReaders = ['bi.operator', 'bi.approver', 'bi.supervisor'];

export function AssetServicingPage({ session, isBank, focus }: { session: Session; isBank: boolean; focus?: string }) {
  // The Issuer Representative decides Redemption Events only; Coupon Events and Redemptions are BI's business roles'.
  const reader = isBank || session.user.roles.some((r) => biReaders.includes(r));
  return (
    <>
      <PageHeader crumb="DFABI" title="Asset servicing" />
      {reader && <CouponEvents session={session} isBank={isBank} focus={focus} />}
      {!isBank && <RedemptionEvents session={session} focus={focus} />}
      {!isBank && <Retirements session={session} focus={focus} />}
      {reader && <Redemptions session={session} isBank={isBank} />}
    </>
  );
}

function CouponEvents({ session, isBank, focus }: { session: Session; isBank: boolean; focus?: string }) {
  const events = usePoll<CouponEvent[]>('/v1/coupon-events');
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string | undefined>(focus);
  const chosen = events.data?.find((e) => e.id === selected);

  return (
    <>
      {!isBank && <TreasuryWallet />}
      {!isBank && <ProceedsSweeps session={session} />}
      {!isBank && <CouponSchedule />}
      <section className="card" aria-live="polite">
        <h2>Coupon Events</h2>
        {events.problem ? (
          <ProblemNotice problem={events.problem} />
        ) : !events.data ? (
          <div className="skeleton" />
        ) : events.data.length === 0 ? (
          <Empty
            line="No Coupon Events yet"
            helper={isBank ? 'A Coupon Event appears here once BI approves the Entitlements of a coupon your bank holds.' : 'Take the Record Date snapshot of a coupon once its Checkpoint has passed.'}
          />
        ) : (
        <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Series</th>
                  <th scope="col" className="num">Coupon date</th>
                  <th scope="col" className="num">Record Date</th>
                  <th scope="col" className="num">{isBank ? 'Your Entitlement' : 'Total'}</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {events.data.map((e) => (
                  <tr
                    key={e.id}
                    className="selectable"
                    aria-selected={selected === e.id}
                    tabIndex={0}
                    onClick={() => setSelected(e.id)}
                    onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(e.id)}
                  >
                    <td>{e.seriesCode}</td>
                    <td className="num">{formatDate(e.couponDate)}</td>
                    <td className="num">{formatDate(e.recordDate)}</td>
                    <td className="num">{e.total ? formatRupiah(e.total) : '—'}</td>
                    <td>
                      <StatusPill status={e.paymentStatus ?? e.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TableFooter shown={events.data.length} />
          </>
        )}
      </section>
      {chosen && <CouponEventDetail event={chosen} session={session} isBank={isBank} names={names} onDecided={events.reload} />}
    </>
  );
}

/** BI's Treasury Wallet (navigation decision): it receives Coupon Event funding and pays the Coupon Payments. */
function TreasuryWallet() {
  const treasury = usePoll<{ wallet: string; balance: string }>('/v1/rd/balance');
  return (
    <section className="kpi" aria-live="polite">
      <p className="kpi-label">Treasury Wallet</p>
      {treasury.problem ? <ProblemNotice problem={treasury.problem} /> : !treasury.data ? <div className="skeleton" /> : <p className="kpi-value">{formatRupiah(treasury.data.balance)}</p>}
      <p className="helper">Coupon Event funding not yet paid out and Primary Award proceeds, read from the ledger</p>
    </section>
  );
}

/** Every coupon of BI's active fixed coupon Series. The scheduler takes each snapshot once its Checkpoint has passed. */
function CouponSchedule() {
  const schedule = usePoll<CouponScheduleEntry[]>('/v1/coupon-events/schedule');

  return (
    <section className="card" aria-live="polite">
      <h2>Coupon schedule</h2>
      {schedule.problem ? (
        <ProblemNotice problem={schedule.problem} />
      ) : !schedule.data ? (
        <div className="skeleton" />
      ) : schedule.data.length === 0 ? (
        <Empty line="No fixed coupon Series is active" helper="The coupons of an active SBN Series appear here with their Record Dates." />
      ) : (
      <>
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                <th scope="col" className="num">Coupon date</th>
                <th scope="col" className="num">Record Date</th>
                <th scope="col" className="num">Checkpoint</th>
                <th scope="col">Coupon Event</th>
              </tr>
            </thead>
            <tbody>
              {schedule.data.map((entry) => (
                <tr key={`${entry.assetInstanceId}/${entry.couponDate}`}>
                  <td>{entry.seriesCode}</td>
                  <td className="num">{formatDate(entry.couponDate)}</td>
                  <td className="num">{entry.recordDate ? formatDate(entry.recordDate) : '—'}</td>
                  <td className="num">{entry.checkpointAt ? businessTime.format(new Date(entry.checkpointAt)) : '—'}</td>
                  <td>{entry.couponEvent ? <StatusPill status={entry.couponEvent.status} /> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <TableFooter shown={schedule.data.length} />
        </>
      )}
    </section>
  );
}

function CouponEventDetail({ event: e, session, isBank, names, onDecided }: { event: CouponEvent; session: Session; isBank: boolean; names: Record<string, string>; onDecided: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const instructions = usePoll<Page<Instruction>>(isBank ? null : '/v1/instructions?limit=100');
  const pending = instructions.data?.items.find((i) => i.operation === 'coupon-event.retry' && i.status === 'pending' && i.payload.couponEventId === e.id);

  // A held Coupon Event resumes only through the maker-checker override: a BI Operator asks, a BI Approver releases it.
  const act = async (method: 'POST', path: string, body?: object) => {
    setBusy(true);
    const result = await send(method, path, body, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    instructions.reload();
    onDecided();
  };

  return (
    <section className="card">
      <h2>
        Coupon Event <StatusPill status={e.status} /> {e.paymentStatus && <StatusPill status={e.paymentStatus} />}
      </h2>
      <dl className="facts">
        <dt>Series</dt>
        <dd>{e.seriesCode}</dd>
        <dt>Coupon date</dt>
        <dd>{formatDate(e.couponDate)}</dd>
        <dt>Record Date</dt>
        <dd>
          {formatDate(e.recordDate)} (Business Calendar version {e.calendarVersion})
        </dd>
        <dt>Checkpoint</dt>
        <dd>
          {e.checkpoint ? (
            <>
              Block {e.checkpoint.blockNumber}, {businessTime.format(new Date(e.checkpoint.timestamp * 1000))}
            </>
          ) : (
            '—'
          )}
        </dd>
        <dt>Entitlement commitment</dt>
        <dd className="mono" title={e.commitment ?? undefined}>
          {e.commitment ? middleTruncate(e.commitment) : '—'}
        </dd>
        {e.registration && (
          <>
            <dt>Registered in the Fixed Coupon Module</dt>
            <dd>
              <span className="mono" title={e.registration.transactionHash}>
                {middleTruncate(e.registration.transactionHash)}
              </span>{' '}
              in block {e.registration.blockNumber}
            </dd>
          </>
        )}
        {e.calculation && (
          <>
            <dt>Calculation</dt>
            <dd>
              {e.calculation.couponRate}% a year, period {formatDate(e.calculation.periodStart)} to {formatDate(e.calculation.periodEnd)}
            </dd>
          </>
        )}
        {e.funding && (
          <>
            <dt>Funding Conversion Reference</dt>
            <dd className="mono">{e.funding.conversionReference}</dd>
            <dt>Government account debit</dt>
            <dd>{e.funding.rtgsConfirmation ? `${formatRupiah(e.funding.rtgsConfirmation.amount)}, Mock RTGS confirmation ${middleTruncate(e.funding.rtgsConfirmation.confirmationId)}` : '—'}</dd>
            <dt>Minted to the Treasury Wallet</dt>
            <dd>
              {e.funding.mint ? (
                <>
                  <span className="mono" title={e.funding.mint.transactionHash}>
                    {middleTruncate(e.funding.mint.transactionHash)}
                  </span>{' '}
                  in block {e.funding.mint.blockNumber}
                </>
              ) : (
                '—'
              )}
            </dd>
          </>
        )}
        {e.authorization && (
          <>
            <dt>Payment Authorizations</dt>
            <dd>Registered in the RD hook in block {e.authorization.blockNumber}, matching the Entitlement commitment</dd>
          </>
        )}
        {e.paymentFailure && (
          <>
            <dt>Waiting on</dt>
            <dd>{e.paymentFailure}</dd>
          </>
        )}
        {e.failure && (
          <>
            <dt>Why the snapshot failed</dt>
            <dd>{e.failure.message}. No Entitlement was finalized.</dd>
          </>
        )}
      </dl>
      {e.entitlements.length > 0 && (
      <>
          <table>
            <thead>
              <tr>
                {!isBank && <th scope="col">Bank</th>}
                <th scope="col" className="num">Nominal at the Checkpoint</th>
                <th scope="col" className="num">Entitlement</th>
                <th scope="col">Status</th>
                <th scope="col">Coupon Payment</th>
              </tr>
            </thead>
            <tbody>
              {e.entitlements.map((n) => (
                <tr key={n.entitlementId} title={n.failure ?? undefined}>
                  {!isBank && (
                    <td>
                      <Bank id={n.organizationId} names={names} />
                    </td>
                  )}
                  <td className="num">{nominal(n.nominal)}</td>
                  <td className="num">{formatRupiah(n.amount)}</td>
                  <td>
                    <StatusPill status={n.status} />
                    {n.failure && <p className="helper">{n.failure}</p>}
                  </td>
                  <td className="mono" title={n.payment?.transactionHash}>
                    {n.payment ? middleTruncate(n.payment.transactionHash) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <TableFooter shown={e.entitlements.length} />
        </>
      )}
      {!isBank && !pending && canRequestCouponOverride(e, session.user) && (
        <div className="actions">
          <button type="button" className="quiet" disabled={busy} onClick={() => act('POST', '/v1/instructions', { operation: 'coupon-event.retry', payload: { couponEventId: e.id } })}>
            Request release
          </button>
          <span className="helper">Held until a BI Approver releases it. Same funding and authorizations, never a second payment</span>
        </div>
      )}
      {pending && (
        <div className="actions">
          <Decision
            instruction={pending}
            session={session}
            awaiting="a BI Approver to release it"
            approveLabel="Release"
            onDecided={(next) => {
              setProblem(next);
              instructions.reload();
              onDecided();
            }}
          />
        </div>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

/** BI's Redemption Events: the snapshot at the trading cutoff, the approvals and the one funding. */
function RedemptionEvents({ session, focus }: { session: Session; focus?: string }) {
  const events = usePoll<RedemptionEvent[]>('/v1/redemption-events');
  const operator = session.user.roles.includes('bi.operator');
  const instances = usePoll<Page<AssetInstance>>(operator ? '/v1/asset-instances?limit=100' : null);
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string | undefined>(focus);
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const chosen = events.data?.find((e) => e.id === selected);
  const series = (instances.data?.items ?? []).filter((i) => i.seriesId && i.status === 'ACTIVE');

  const take = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const assetInstanceId = new FormData(event.currentTarget).get('assetInstanceId');
    setBusy(true);
    const result = await send<RedemptionEvent>('POST', '/v1/redemption-events', { assetInstanceId }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    events.reload();
    if (result.data) setSelected(result.data.id);
  };

  return (
    <>
      <section className="card" aria-live="polite">
        <h2>Redemption Events</h2>
        {operator && series.length > 0 && (
          <form className="request-form" onSubmit={take}>
            <label>
              Series
              <select name="assetInstanceId">
                {series.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.seriesCode}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="quiet" disabled={busy}>
              Take Redemption snapshot
            </button>
          </form>
        )}
        {problem && <ProblemNotice problem={problem} />}
        {events.problem ? (
          <ProblemNotice problem={events.problem} />
        ) : !events.data ? (
          <div className="skeleton" />
        ) : events.data.length === 0 ? (
          <Empty line="No Redemption Events yet" helper="Take a Series' Redemption snapshot once its Trading Cutoff has passed." />
        ) : (
        <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Series</th>
                  <th scope="col" className="num">Trading Cutoff</th>
                  <th scope="col" className="num">Maturity</th>
                  <th scope="col" className="num">Total</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {events.data.map((e) => (
                  <tr
                    key={e.id}
                    className="selectable"
                    aria-selected={selected === e.id}
                    tabIndex={0}
                    onClick={() => setSelected(e.id)}
                    onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(e.id)}
                  >
                    <td>{e.seriesCode}</td>
                    <td className="num">{businessTime.format(new Date(e.tradingCutoff))}</td>
                    <td className="num">{businessTime.format(new Date(e.maturityDate))}</td>
                    <td className="num">{e.total ? formatRupiah(e.total) : '—'}</td>
                    <td>
                      <StatusPill status={e.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TableFooter shown={events.data.length} />
          </>
        )}
      </section>
      {chosen && <RedemptionEventDetail event={chosen} session={session} names={names} onDecided={events.reload} />}
    </>
  );
}

const issuerAccounts: Record<string, string> = { 'government.rkun': "the Government's RKUN", 'bi.monetary-operations': 'BI Monetary Operations' };
const decisionLabels = { approve: 'Approve Entitlements', 'issuer-approve': "Give the Issuer's approval", reject: 'Reject' } as const;

function RedemptionEventDetail({ event: e, session, names, onDecided }: { event: RedemptionEvent; session: Session; names: Record<string, string>; onDecided: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const actions = redemptionEventActions(e, session.user);

  const decide = async (decision: (typeof actions)[number]) => {
    setBusy(true);
    const result = await send('POST', `/v1/redemption-events/${e.id}/${decision}`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    onDecided();
  };

  return (
    <section className="card">
      <h2>
        Redemption Event <StatusPill status={e.status} />
      </h2>
      <dl className="facts">
        <dt>Series</dt>
        <dd>{e.seriesCode}</dd>
        <dt>Checkpoint</dt>
        <dd>
          {e.checkpoint ? (
            <>
              Block {e.checkpoint.blockNumber}, the last before the Trading Cutoff of {businessTime.format(new Date(e.tradingCutoff))}
            </>
          ) : (
            '—'
          )}
        </dd>
        <dt>Maturity</dt>
        <dd>{businessTime.format(new Date(e.maturityDate))}</dd>
        <dt>Funded from</dt>
        <dd>{issuerAccounts[e.issuerAccount] ?? e.issuerAccount}</dd>
        {e.funding?.mint && (
          <>
            <dt>Minted to the Treasury Wallet</dt>
            <dd>
              <span className="mono" title={e.funding.mint.transactionHash}>
                {middleTruncate(e.funding.mint.transactionHash)}
              </span>{' '}
              in block {e.funding.mint.blockNumber}
            </dd>
          </>
        )}
        {e.failure && (
          <>
            <dt>{e.status === 'SNAPSHOT_FAILED' ? 'Why the snapshot failed' : 'Last funding problem'}</dt>
            <dd>{e.failure.message}</dd>
          </>
        )}
      </dl>
      {e.holdings && e.holdings.length > 0 && (
      <>
          <table>
            <thead>
              <tr>
                <th scope="col">Bank</th>
                <th scope="col" className="num">Nominal at the Checkpoint</th>
                <th scope="col" className="num">Principal</th>
              </tr>
            </thead>
            <tbody>
              {e.holdings.map((h) => {
                const held = (BigInt(h.unlocked) + BigInt(h.locked)).toString();
                return (
                  <tr key={h.organizationId}>
                    <td>
                      <Bank id={h.organizationId} names={names} />
                    </td>
                    <td className="num">{nominal(held)}</td>
                    <td className="num">{formatRupiah(held)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <TableFooter shown={e.holdings.length} />
        </>
      )}
      {(e.status === 'PENDING_APPROVAL' || e.status === 'PENDING_ISSUER_APPROVAL') && (
        <div className="actions">
          {actions.length > 0 ? (
            actions.map((a) => (
              <button key={a} type="button" className="quiet" disabled={busy} onClick={() => decide(a)}>
                {decisionLabels[a]}
              </button>
            ))
          ) : (
            <span className="helper">{e.status === 'PENDING_APPROVAL' ? 'Awaiting a BI Approver' : 'Awaiting the Issuer Representative'}</span>
          )}
        </div>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

const conditionLabels: Record<RetirementCondition['condition'], string> = {
  'redemptions-settled': 'Every Redemption obligation settled',
  'supply-zero': 'Canonical supply zero',
  'no-custodian-inventory': 'No custodian inventory',
  'no-open-lock': 'No open or unrecovered delegated lock',
  'final-coupon-complete': 'Final Coupon Event complete',
  'funding-reconciled': 'No unreconciled funding or Proceeds Sweep',
  reconciled: 'Ledger, policy balances and records reconciled',
};

function Conditions({ conditions }: { conditions: RetirementCondition[] }) {
  return (
  <>
      <table>
        <thead>
          <tr>
            <th scope="col">Condition</th>
            <th scope="col">Holds</th>
            <th scope="col">Why not</th>
          </tr>
        </thead>
        <tbody>
          {conditions.map((c) => (
            <tr key={c.condition}>
              <td>{conditionLabels[c.condition]}</td>
              <td>
                <span className={`status status-${c.met ? 'success' : 'pending'}`}>{c.met ? 'Yes' : 'No'}</span>
              </td>
              <td>{c.detail ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <TableFooter shown={conditions.length} />
    </>
  );
}

/** BI's Retirements: the conditions of a Series, the request, the approvals, and the hook's and registry's move to RETIRED. */
function Retirements({ session, focus }: { session: Session; focus?: string }) {
  const retirements = usePoll<Retirement[]>('/v1/retirements');
  const operator = session.user.roles.includes('bi.operator');
  const instances = usePoll<Page<AssetInstance>>(operator ? '/v1/asset-instances?limit=100' : null);
  const series = (instances.data?.items ?? []).filter((i) => i.seriesId && i.status === 'ACTIVE');
  const [assetInstanceId, setAssetInstanceId] = useState<string>();
  const check = usePoll<RetirementCheck>(operator && assetInstanceId ? `/v1/retirements/conditions?assetInstanceId=${assetInstanceId}` : null);
  const [selected, setSelected] = useState<string | undefined>(focus);
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const chosen = retirements.data?.find((r) => r.id === selected);

  const request = async () => {
    setBusy(true);
    const result = await send<Retirement>('POST', '/v1/retirements', { assetInstanceId }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    retirements.reload();
    if (result.data) setSelected(result.data.id);
  };

  return (
    <>
      <section className="card" aria-live="polite">
        <h2>Retirement</h2>
        {operator && series.length > 0 && (
          <div className="request-form">
            <label>
              Series
              <select value={assetInstanceId ?? ''} onChange={(event) => setAssetInstanceId(event.target.value || undefined)}>
                <option value="">Choose a Series</option>
                {series.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.seriesCode}
                  </option>
                ))}
              </select>
            </label>
            {check.data && (
              <button type="button" className="quiet" disabled={busy || !requestsRetirement(check.data, session.user)} onClick={request}>
                Request Retirement
              </button>
            )}
          </div>
        )}
        {check.problem && <ProblemNotice problem={check.problem} />}
        {check.data && (
          <>
            <p className="helper">
              {check.data.seriesCode} is <StatusPill status={check.data.status} />
              {check.data.status === 'MATURED' || check.data.status === 'COMPROMISED' ? '' : ': only a MATURED Series retires'}
            </p>
            <Conditions conditions={check.data.conditions} />
          </>
        )}
        {problem && <ProblemNotice problem={problem} />}
        {retirements.problem ? (
          <ProblemNotice problem={retirements.problem} />
        ) : !retirements.data ? (
          <div className="skeleton" />
        ) : retirements.data.length === 0 ? (
          <Empty line="No Retirements yet" helper="Request a Series' Retirement once it has matured and nothing is left open." />
        ) : (
        <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Series</th>
                  <th scope="col" className="num">Requested</th>
                  <th scope="col" className="num">Retired</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {retirements.data.map((r) => (
                  <tr
                    key={r.id}
                    className="selectable"
                    aria-selected={selected === r.id}
                    tabIndex={0}
                    onClick={() => setSelected(r.id)}
                    onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(r.id)}
                  >
                    <td>{r.seriesCode}</td>
                    <td className="num">{businessTime.format(new Date(r.createdAt))}</td>
                    <td className="num">{r.retiredAt ? businessTime.format(new Date(r.retiredAt)) : '—'}</td>
                    <td>
                      <StatusPill status={r.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TableFooter shown={retirements.data.length} />
          </>
        )}
      </section>
      {chosen && <RetirementDetail retirement={chosen} session={session} onDecided={retirements.reload} />}
    </>
  );
}

const retirementDecisionLabels = { approve: 'Approve Retirement', 'issuer-approve': "Give the Issuer's approval", reject: 'Reject' } as const;

function Evidence({ of }: { of: { transactionHash: string; blockNumber: number } }) {
  return (
    <>
      <span className="mono" title={of.transactionHash}>
        {middleTruncate(of.transactionHash)}
      </span>{' '}
      in block {of.blockNumber}
    </>
  );
}

function RetirementDetail({ retirement: r, session, onDecided }: { retirement: Retirement; session: Session; onDecided: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const actions = retirementActions(r, session.user);

  const decide = async (decision: (typeof actions)[number]) => {
    setBusy(true);
    const result = await send('POST', `/v1/retirements/${r.id}/${decision}`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    onDecided();
  };

  return (
    <section className="card">
      <h2>
        Retirement of {r.seriesCode} <StatusPill status={r.status} />
      </h2>
      <dl className="facts">
        <dt>Asset Instance</dt>
        <dd>
          <span className="mono" title={r.instanceId}>
            {middleTruncate(r.instanceId)}
          </span>
        </dd>
        {r.hook && (
          <>
            <dt>Series retired on the ledger</dt>
            <dd>
              <Evidence of={r.hook} />
            </dd>
          </>
        )}
        {r.registry && (
          <>
            <dt>Registry moved to RETIRED</dt>
            <dd>
              <Evidence of={r.registry} />
            </dd>
          </>
        )}
        {r.failure && (
          <>
            <dt>Why it waits</dt>
            <dd>{r.failure}</dd>
          </>
        )}
      </dl>
      <Conditions conditions={r.conditions} />
      {(r.status === 'PENDING_APPROVAL' || r.status === 'PENDING_ISSUER_APPROVAL') && (
        <div className="actions">
          {actions.length > 0 ? (
            actions.map((a) => (
              <button key={a} type="button" className="quiet" disabled={busy} onClick={() => decide(a)}>
                {retirementDecisionLabels[a]}
              </button>
            ))
          ) : (
            <span className="helper">{r.status === 'PENDING_APPROVAL' ? 'Awaiting a BI Approver' : 'Awaiting the Issuer Representative'}</span>
          )}
        </div>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

/** Redemptions: BI sees every holder's with its Payment Authorization; a bank sees its own and redeems it. */
function Redemptions({ session, isBank }: { session: Session; isBank: boolean }) {
  const redemptions = usePoll<Redemption[]>('/v1/redemptions');
  const names = useOrganizationNames();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const redeem = async (r: Redemption) => {
    setBusy(true);
    // D5: the Operator asks; a Bank Approver approves it in Approvals before anything is burn-locked.
    const result = await send('POST', '/v1/instructions', { operation: 'dfabi.redemption', payload: { entitlementId: r.entitlementId } }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    redemptions.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Redemptions</h2>
      {redemptions.problem ? (
        <ProblemNotice problem={redemptions.problem} />
      ) : !redemptions.data ? (
        <div className="skeleton" />
      ) : redemptions.data.length === 0 ? (
        <Empty
          line="No Redemptions yet"
          helper={isBank ? 'A Redemption appears here once BI funds the Redemption Event of a Series your bank holds.' : 'Each holder bank appears here once its Redemption Event is funded.'}
        />
      ) : (
      <>
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                {!isBank && <th scope="col">Bank</th>}
                <th scope="col" className="num">Nominal</th>
                <th scope="col" className="num">Principal</th>
                <th scope="col" className="num">Maturity</th>
                <th scope="col">Status</th>
                {!isBank && <th scope="col">Payment Authorization</th>}
                <th scope="col">
                  <span className="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {redemptions.data.map((r) => (
                <tr key={r.entitlementId} title={r.failure ?? undefined}>
                  <td>{r.seriesCode}</td>
                  {!isBank && (
                    <td>
                      <Bank id={r.organizationId} names={names} />
                    </td>
                  )}
                  <td className="num">{nominal(r.nominal)}</td>
                  <td className="num">{formatRupiah(r.amount)}</td>
                  <td className="num">{businessTime.format(new Date(r.maturityDate))}</td>
                  <td>
                    <StatusPill status={r.status} />
                    {r.failure && <p className="helper">{r.failure}</p>}
                  </td>
                  {!isBank && <td>{r.authorizationStatus ? <StatusPill status={r.authorizationStatus} /> : '—'}</td>}
                  <td className="num">
                    {redeems(r, session.user) && (
                      <button type="button" className="quiet" disabled={busy} onClick={() => redeem(r)}>
                        Redeem
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <TableFooter shown={redemptions.data.length} />
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

const issuers: Record<ProceedsSweep['issuerAccount'], string> = { 'bi.monetary-operations': 'BI Monetary Operations', 'government.rkun': 'Government (RKUN)' };

/** Where a sweep stands: waiting, burned, credited. */
function sweepState(w?: ProceedsSweep) {
  if (!w) return '—';
  if (w.status === 'APPROVED') return w.failure ? `Waiting: ${w.failure}` : 'Burning from the Treasury Wallet';
  if (w.status === 'CREDIT_PENDING') return `Burned in block ${w.burned!.blockNumber}; credit pending${w.failure ? `: ${w.failure}` : ''}`;
  if (w.status === 'SWEPT')
    return (
      <>
        Burned, <span className="mono" title={w.burned!.transactionHash}>{middleTruncate(w.burned!.transactionHash)}</span> in block {w.burned!.blockNumber}; credited
      </>
    );
  return '—';
}

/** BI: each distributed Tranche's proceeds sweep out of the Treasury Wallet (spec §5.11, navigation decision 2026-12-18). */
function ProceedsSweeps({ session }: { session: Session }) {
  const mints = usePoll<MintAuthorization[]>('/v1/mint-authorizations');
  const awards = usePoll<PrimaryAward[]>('/v1/primary-awards');
  const burns = usePoll<InventoryBurn[]>('/v1/inventory-burns');
  const sweeps = usePoll<ProceedsSweep[]>('/v1/proceeds-sweeps');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const failed = mints.problem ?? awards.problem ?? burns.problem ?? sweeps.problem;
  const minted = mints.data?.filter((m) => m.status === 'APPROVED' && m.minted);

  const act = async (path: string) => {
    setBusy(true);
    const result = await send('POST', path, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    sweeps.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Proceeds Sweeps</h2>
      {failed ? (
        <ProblemNotice problem={failed} />
      ) : !minted || !awards.data || !burns.data || !sweeps.data ? (
        <div className="skeleton" />
      ) : minted.length === 0 ? (
        <Empty line="No distributed Tranche yet" helper="Once a Tranche's Awards are terminal and its unsold inventory is burned, a BI Operator proposes sweeping its proceeds to the issuer." />
      ) : (
      <>
          <table>
            <thead>
              <tr>
                <th scope="col">Tranche</th>
                <th scope="col" className="num">Proceeds</th>
                <th scope="col">Issuer account</th>
                <th scope="col">Status</th>
                <th scope="col">Ledger and Mock RTGS</th>
                <th scope="col">
                  <span className="visually-hidden">Decision</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {minted.map((m) => {
                const own = sweeps.data!.filter((w) => w.trancheId === m.trancheId);
                const latest = own[0]; // newest first, as the backend lists them
                const tranchesAwards = awards.data!.filter((w) => w.trancheReference === m.trancheReference);
                return (
                  <tr key={m.id}>
                    <td>{m.trancheReference}</td>
                    <td className="num">{latest ? formatRupiah(latest.amount) : '—'}</td>
                    <td>{latest ? issuers[latest.issuerAccount] : '—'}</td>
                    <td>{latest ? <StatusPill status={latest.status} /> : '—'}</td>
                    <td>{sweepState(latest)}</td>
                    <td className="num">
                      {canProposeSweep(
                        m,
                        tranchesAwards,
                        burns.data!.filter((b) => b.trancheId === m.trancheId),
                        own,
                        session.user,
                      ) && (
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/tranches/${m.trancheId}/proceeds-sweeps`)}>
                          Propose Proceeds Sweep
                        </button>
                      )}
                      {latest && decidesSweep(latest, session.user) ? (
                        <>
                          <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/proceeds-sweeps/${latest.id}/reject`)}>
                            Reject
                          </button>
                          <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/proceeds-sweeps/${latest.id}/approve`)}>
                            Approve sweep
                          </button>
                        </>
                      ) : (
                        latest?.status === 'PENDING_APPROVAL' && <span className="helper">Awaiting a BI Approver</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <TableFooter shown={minted.length} />
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
