// Asset servicing (DESIGN.md sidebar, DFABI; spec §5.9, §5.10): Coupon Events and Redemption. BI sees each coupon of its
// fixed coupon Series with its Record Date and Checkpoint; a BI Operator takes the Record Date snapshot once the Checkpoint
// has passed, and a BI Approver, never the maker, approves the Entitlements. A bank sees the Coupon Events BI notified it
// of, with only its own Entitlements. Ledger evidence (Checkpoint block, commitment, registration) appears on the detail.
// Redemption: a BI Operator takes a Series' snapshot at its trading cutoff; a BI Approver, then for SBN the Issuer
// Representative, approve; BI funds it once. Each holder bank's Operator redeems its own holding; BI pays from Maturity.
import { useState, type FormEvent } from 'react';
import { send, usePoll, type AssetInstance, type CouponEvent, type CouponScheduleEntry, type Page, type Problem, type Redemption, type RedemptionEvent, type Session } from './api.ts';
import { canTakeSnapshot, decidesCouponEvent, redeems, redemptionEventActions } from './dfabi-actions.ts';
import { formatNominal, formatRupiah } from './format.ts';
import { Bank, businessTime, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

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
      {!isBank && <CouponSchedule session={session} onTaken={(id) => (events.reload(), setSelected(id))} />}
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
                    <StatusPill status={e.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {chosen && <CouponEventDetail event={chosen} session={session} isBank={isBank} names={names} onDecided={events.reload} />}
    </>
  );
}

/** Every coupon of BI's active fixed coupon Series; the snapshot is taken from here once the Checkpoint has passed. */
function CouponSchedule({ session, onTaken }: { session: Session; onTaken: (id?: string) => void }) {
  const schedule = usePoll<CouponScheduleEntry[]>('/v1/coupon-events/schedule');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const take = async (entry: CouponScheduleEntry) => {
    setBusy(true);
    const result = await send<CouponEvent>('POST', '/v1/coupon-events', { assetInstanceId: entry.assetInstanceId, couponDate: entry.couponDate }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    schedule.reload();
    onTaken(result.data?.id);
  };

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
        <table>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col" className="num">Coupon date</th>
              <th scope="col" className="num">Record Date</th>
              <th scope="col" className="num">Checkpoint</th>
              <th scope="col">Coupon Event</th>
              <th scope="col">
                <span className="visually-hidden">Action</span>
              </th>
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
                <td className="num">
                  {canTakeSnapshot(entry, session.user, new Date()) && (
                    <button type="button" className="quiet" disabled={busy} onClick={() => take(entry)}>
                      Take Record Date snapshot
                    </button>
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

function CouponEventDetail({ event: e, session, isBank, names, onDecided }: { event: CouponEvent; session: Session; isBank: boolean; names: Record<string, string>; onDecided: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true);
    const result = await send('POST', `/v1/coupon-events/${e.id}/${decision}`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    onDecided();
  };

  return (
    <section className="card">
      <h2>
        Coupon Event <StatusPill status={e.status} />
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
        {e.failure && (
          <>
            <dt>Why the snapshot failed</dt>
            <dd>{e.failure.message}. No Entitlement was finalized.</dd>
          </>
        )}
      </dl>
      {e.entitlements.length > 0 && (
        <table>
          <thead>
            <tr>
              {!isBank && <th scope="col">Bank</th>}
              <th scope="col" className="num">Nominal at the Checkpoint</th>
              <th scope="col" className="num">Entitlement</th>
              <th scope="col">Status</th>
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!isBank && e.status === 'PENDING_APPROVAL' && (
        <div className="actions">
          {decidesCouponEvent(e, session.user) ? (
            <>
              <button type="button" className="primary" disabled={busy} onClick={() => decide('approve')}>
                Approve Entitlements
              </button>
              <button type="button" className="quiet" disabled={busy} onClick={() => decide('reject')}>
                Reject
              </button>
            </>
          ) : (
            <span className="helper">Awaiting a BI Approver</span>
          )}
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
          <Empty line="No Redemption Events yet" helper="Take a Series' Redemption snapshot once its trading cutoff has passed." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                <th scope="col" className="num">Trading cutoff</th>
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
              Block {e.checkpoint.blockNumber}, the last before the trading cutoff of {businessTime.format(new Date(e.tradingCutoff))}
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
      )}
      {(e.status === 'PENDING_APPROVAL' || e.status === 'PENDING_ISSUER_APPROVAL') && (
        <div className="actions">
          {actions.length > 0 ? (
            actions.map((a) => (
              <button key={a} type="button" className={a === 'reject' ? 'quiet' : 'primary'} disabled={busy} onClick={() => decide(a)}>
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

/** Redemptions: BI sees every holder's with its Payment Authorization; a bank sees its own and redeems it. */
function Redemptions({ session, isBank }: { session: Session; isBank: boolean }) {
  const redemptions = usePoll<Redemption[]>('/v1/redemptions');
  const names = useOrganizationNames();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const redeem = async (r: Redemption) => {
    setBusy(true);
    const result = await send('POST', `/v1/redemptions/${r.entitlementId}/redeem`, undefined, session.csrfToken);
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
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
