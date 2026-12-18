// Asset servicing (DESIGN.md sidebar, DFABI; spec §5.9): Coupon Events. BI sees each coupon of its fixed coupon Series with
// its Record Date and Checkpoint; a BI Operator takes the Record Date snapshot once the Checkpoint has passed, and a BI
// Approver, never the maker, approves the Entitlements. BI then funds the event, authorizes and pays each Entitlement from
// the Treasury Wallet (#100); a BI Operator retries a reverted payment. A bank sees the Coupon Events BI notified it of,
// with only its own Entitlements and their payment. Ledger evidence (Checkpoint block, commitment, registration, funding,
// Coupon Payments) appears on the Coupon Event's detail.
import { useState } from "react";
import {
  send,
  usePoll,
  type CouponEvent,
  type CouponScheduleEntry,
  type Problem,
  type Session,
} from "./api.ts";
import {
  canRetryCouponPayment,
  canTakeSnapshot,
  decidesCouponEvent,
} from "./dfabi-actions.ts";
import { formatNominal, formatRupiah } from "./format.ts";
import {
  Bank,
  businessTime,
  Empty,
  formatDate,
  middleTruncate,
  PageHeader,
  ProblemNotice,
  StatusPill,
  useOrganizationNames,
} from "./ui.tsx";

/** Raw DFABI units as Nominal in rupiah. */
const nominal = (raw: string) =>
  formatNominal((BigInt(raw) / 10_000n).toString());

export function AssetServicingPage({
  session,
  isBank,
  focus,
}: {
  session: Session;
  isBank: boolean;
  focus?: string;
}) {
  const events = usePoll<CouponEvent[]>("/v1/coupon-events");
  const names = useOrganizationNames();
  const [selected, setSelected] = useState<string | undefined>(focus);
  const chosen = events.data?.find((e) => e.id === selected);

  return (
    <>
      <PageHeader crumb="DFABI" title="Asset servicing" />
      {!isBank && <TreasuryWallet />}
      {!isBank && (
        <CouponSchedule
          session={session}
          onTaken={(id) => (events.reload(), setSelected(id))}
        />
      )}
      <section className="card" aria-live="polite">
        <h2>Coupon Events</h2>
        {events.problem ? (
          <ProblemNotice problem={events.problem} />
        ) : !events.data ? (
          <div className="skeleton" />
        ) : events.data.length === 0 ? (
          <Empty
            line="No Coupon Events yet"
            helper={
              isBank
                ? "A Coupon Event appears here once BI approves the Entitlements of a coupon your bank holds."
                : "Take the Record Date snapshot of a coupon once its Checkpoint has passed."
            }
          />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                <th scope="col" className="num">
                  Coupon date
                </th>
                <th scope="col" className="num">
                  Record Date
                </th>
                <th scope="col" className="num">
                  {isBank ? "Your Entitlement" : "Total"}
                </th>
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
                  onKeyDown={(event) =>
                    (event.key === "Enter" || event.key === " ") &&
                    setSelected(e.id)
                  }
                >
                  <td>{e.seriesCode}</td>
                  <td className="num">{formatDate(e.couponDate)}</td>
                  <td className="num">{formatDate(e.recordDate)}</td>
                  <td className="num">
                    {e.total ? formatRupiah(e.total) : "—"}
                  </td>
                  <td>
                    <StatusPill status={e.paymentStatus ?? e.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {chosen && (
        <CouponEventDetail
          event={chosen}
          session={session}
          isBank={isBank}
          names={names}
          onDecided={events.reload}
        />
      )}
    </>
  );
}

/** BI's Treasury Wallet (navigation decision): it receives Coupon Event funding and pays the Coupon Payments. */
function TreasuryWallet() {
  const treasury = usePoll<{ wallet: string; balance: string }>(
    "/v1/rd/balance",
  );
  return (
    <section className="kpi" aria-live="polite">
      <p className="kpi-label">Treasury Wallet</p>
      {treasury.problem ? (
        <ProblemNotice problem={treasury.problem} />
      ) : !treasury.data ? (
        <div className="skeleton" />
      ) : (
        <p className="kpi-value">{formatRupiah(treasury.data.balance)}</p>
      )}
      <p className="helper">
        Coupon Event funding not yet paid out and Primary Award proceeds, read
        from the ledger
      </p>
    </section>
  );
}

/** Every coupon of BI's active fixed coupon Series; the snapshot is taken from here once the Checkpoint has passed. */
function CouponSchedule({
  session,
  onTaken,
}: {
  session: Session;
  onTaken: (id?: string) => void;
}) {
  const schedule = usePoll<CouponScheduleEntry[]>("/v1/coupon-events/schedule");
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const take = async (entry: CouponScheduleEntry) => {
    setBusy(true);
    const result = await send<CouponEvent>(
      "POST",
      "/v1/coupon-events",
      { assetInstanceId: entry.assetInstanceId, couponDate: entry.couponDate },
      session.csrfToken,
    );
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
        <Empty
          line="No fixed coupon Series is active"
          helper="The coupons of an active SBN Series appear here with their Record Dates."
        />
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col" className="num">
                Coupon date
              </th>
              <th scope="col" className="num">
                Record Date
              </th>
              <th scope="col" className="num">
                Checkpoint
              </th>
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
                <td className="num">
                  {entry.recordDate ? formatDate(entry.recordDate) : "—"}
                </td>
                <td className="num">
                  {entry.checkpointAt
                    ? businessTime.format(new Date(entry.checkpointAt))
                    : "—"}
                </td>
                <td>
                  {entry.couponEvent ? (
                    <StatusPill status={entry.couponEvent.status} />
                  ) : (
                    "—"
                  )}
                </td>
                <td className="num">
                  {canTakeSnapshot(entry, session.user, new Date()) && (
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      onClick={() => take(entry)}
                    >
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

function CouponEventDetail({
  event: e,
  session,
  isBank,
  names,
  onDecided,
}: {
  event: CouponEvent;
  session: Session;
  isBank: boolean;
  names: Record<string, string>;
  onDecided: () => void;
}) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const decide = async (decision: "approve" | "reject" | "retry") => {
    setBusy(true);
    const result = await send(
      "POST",
      `/v1/coupon-events/${e.id}/${decision}`,
      undefined,
      session.csrfToken,
    );
    setBusy(false);
    setProblem(result.problem);
    onDecided();
  };

  return (
    <section className="card">
      <h2>
        Coupon Event <StatusPill status={e.status} />{" "}
        {e.paymentStatus && <StatusPill status={e.paymentStatus} />}
      </h2>
      <dl className="facts">
        <dt>Series</dt>
        <dd>{e.seriesCode}</dd>
        <dt>Coupon date</dt>
        <dd>{formatDate(e.couponDate)}</dd>
        <dt>Record Date</dt>
        <dd>
          {formatDate(e.recordDate)} (Business Calendar version{" "}
          {e.calendarVersion})
        </dd>
        <dt>Checkpoint</dt>
        <dd>
          {e.checkpoint ? (
            <>
              Block {e.checkpoint.blockNumber},{" "}
              {businessTime.format(new Date(e.checkpoint.timestamp * 1000))}
            </>
          ) : (
            "—"
          )}
        </dd>
        <dt>Entitlement commitment</dt>
        <dd className="mono" title={e.commitment ?? undefined}>
          {e.commitment ? middleTruncate(e.commitment) : "—"}
        </dd>
        {e.registration && (
          <>
            <dt>Registered in the Fixed Coupon Module</dt>
            <dd>
              <span className="mono" title={e.registration.transactionHash}>
                {middleTruncate(e.registration.transactionHash)}
              </span>{" "}
              in block {e.registration.blockNumber}
            </dd>
          </>
        )}
        {e.funding && (
          <>
            <dt>Funding Conversion Reference</dt>
            <dd className="mono">{e.funding.conversionReference}</dd>
            <dt>Government account debit</dt>
            <dd>
              {e.funding.rtgsConfirmation
                ? `${formatRupiah(e.funding.rtgsConfirmation.amount)}, Mock RTGS confirmation ${middleTruncate(e.funding.rtgsConfirmation.confirmationId)}`
                : "—"}
            </dd>
            <dt>Minted to the Treasury Wallet</dt>
            <dd>
              {e.funding.mint ? (
                <>
                  <span className="mono" title={e.funding.mint.transactionHash}>
                    {middleTruncate(e.funding.mint.transactionHash)}
                  </span>{" "}
                  in block {e.funding.mint.blockNumber}
                </>
              ) : (
                "—"
              )}
            </dd>
          </>
        )}
        {e.authorization && (
          <>
            <dt>Payment Authorizations</dt>
            <dd>
              Registered in the RD hook in block {e.authorization.blockNumber},
              matching the Entitlement commitment
            </dd>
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
        <table>
          <thead>
            <tr>
              {!isBank && <th scope="col">Bank</th>}
              <th scope="col" className="num">
                Nominal at the Checkpoint
              </th>
              <th scope="col" className="num">
                Entitlement
              </th>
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
                  {n.payment ? middleTruncate(n.payment.transactionHash) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!isBank && e.status === "PENDING_APPROVAL" && (
        <div className="actions">
          {decidesCouponEvent(e, session.user) ? (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => decide("approve")}
              >
                Approve Entitlements
              </button>
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => decide("reject")}
              >
                Reject
              </button>
            </>
          ) : (
            <span className="helper">Awaiting a BI Approver</span>
          )}
        </div>
      )}
      {!isBank && canRetryCouponPayment(e, session.user) && (
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => decide("retry")}
          >
            Retry reverted payments
          </button>
          <span className="helper">
            From the same funding, never a new mint
          </span>
        </div>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
