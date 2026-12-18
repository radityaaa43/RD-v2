// Asset servicing (DESIGN.md sidebar, DFABI; spec §5.9): Coupon Events. BI sees each coupon of its fixed coupon Series with
// its Record Date and Checkpoint; a BI Operator takes the Record Date snapshot once the Checkpoint has passed, and a BI
// Approver, never the maker, approves the Entitlements. A bank sees the Coupon Events BI notified it of, with only its own
// Entitlements. Ledger evidence (Checkpoint block, commitment, registration) appears on the Coupon Event's detail.
// BI also sees the Treasury Wallet and each Tranche's Primary Award proceeds sweep (spec §5.11): a BI Operator proposes it
// once every Award is terminal and the unsold inventory is burned, a BI Approver, never the maker, approves it, and Mock
// RTGS credits the issuer's account only once the Treasury Wallet's burn is final.
import { useState } from 'react';
import { send, usePoll, type CouponEvent, type CouponScheduleEntry, type InventoryBurn, type MintAuthorization, type PrimaryAward, type ProceedsSweep, type Problem, type Session } from './api.ts';
import { canProposeSweep, canTakeSnapshot, decidesCouponEvent, decidesSweep } from './dfabi-actions.ts';
import { formatNominal, formatRupiah } from './format.ts';
import { Bank, businessTime, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

/** Raw DFABI units as Nominal in rupiah. */
const nominal = (raw: string) => formatNominal((BigInt(raw) / 10_000n).toString());

export function AssetServicingPage({ session, isBank, focus }: { session: Session; isBank: boolean; focus?: string }) {
  const events = usePoll<CouponEvent[]>('/v1/coupon-events');
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string | undefined>(focus);
  const chosen = events.data?.find((e) => e.id === selected);

  return (
    <>
      <PageHeader crumb="DFABI" title="Asset servicing" />
      {!isBank && <ProceedsSweeps session={session} />}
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

/** BI: the Treasury Wallet and each distributed Tranche's proceeds sweep (spec §5.11, navigation decision 2026-12-18). */
function ProceedsSweeps({ session }: { session: Session }) {
  const treasury = usePoll<{ wallet: string; balance: string }>('/v1/rd/balance');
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
    treasury.reload();
  };

  return (
    <>
      <section className="kpi" aria-live="polite">
        <p className="kpi-label">Treasury Wallet</p>
        {treasury.problem ? <ProblemNotice problem={treasury.problem} /> : !treasury.data ? <div className="skeleton" /> : <p className="kpi-value">{formatRupiah(treasury.data.balance)}</p>}
        <p className="helper">Award proceeds not yet swept and Coupon or Redemption allocations, read from the ledger</p>
      </section>
      <section className="card" aria-live="polite">
        <h2>Proceeds sweeps</h2>
        {failed ? (
          <ProblemNotice problem={failed} />
        ) : !minted || !awards.data || !burns.data || !sweeps.data ? (
          <div className="skeleton" />
        ) : minted.length === 0 ? (
          <Empty line="No distributed Tranche yet" helper="Once a Tranche's Awards are terminal and its unsold inventory is burned, a BI Operator proposes sweeping its proceeds to the issuer." />
        ) : (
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
                          Propose proceeds sweep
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
        )}
        {problem && <ProblemNotice problem={problem} />}
      </section>
    </>
  );
}
