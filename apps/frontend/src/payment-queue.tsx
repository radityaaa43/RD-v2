// The RD payment queue (ADR-0025): on a bank, its own transfers that wait, with a new place or a cancellation by two
// persons; on BI, what every bank has waiting. A bank never sees another's.
import { useState, type FormEvent } from 'react';
import { send, usePoll, type Instruction, type Page, type Problem, type RdTransfer, type Session } from './api.ts';
import { operationNames } from './dfabi-actions.ts';
import { formatPlace, formatRupiah } from './format.ts';
import { Bank, businessTime, Decision, Empty, middleTruncate, PageHeader, ProblemNotice, StatusPill, useOrganizationNames } from './ui.tsx';

/** A transfer's place, for its maker. */
export function PlaceFields({ priority = 5, urgent = false, fixed = false }: { priority?: number; urgent?: boolean; fixed?: boolean }) {
  return (
    <>
      <label>
        Priority, 1 goes first
        <input name="priority" type="number" min={1} max={9} defaultValue={priority} required />
      </label>
      <label className="check">
        <input name="urgent" type="checkbox" defaultChecked={urgent} disabled={fixed} /> Urgent: before every transfer that is not
      </label>
    </>
  );
}

/** A bank's transfers that wait to be paid. Nothing waits, nothing shown. */
export function WaitingTransfersCard({ session }: { session: Session }) {
  const names = useOrganizationNames();
  const waiting = usePoll<Page<RdTransfer>>('/v1/rd/transfers?status=QUEUED&limit=100');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [changing, setChanging] = useState<string>();
  const [problem, setProblem] = useState<Problem>();
  const items = [...(waiting.data?.items ?? [])].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));
  const asked = (id: string) => instructions.data?.items.find((i) => i.operation.startsWith('rd.transfer.') && i.status === 'pending' && i.payload.transferId === id);
  const changed = items.find((t) => t.id === changing && !t.changePending && !asked(t.id));

  const done = (next?: Problem) => {
    setProblem(next);
    if (!next) setChanging(undefined);
    waiting.reload();
    instructions.reload();
  };
  const ask = (operation: string, payload: (form: FormData) => object) => async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    done((await send('POST', '/v1/instructions', { operation, payload: payload(form) }, session.csrfToken)).problem);
  };

  if (waiting.problem) {
    return (
      <section className="card">
        <h2>Waiting to be paid</h2>
        <ProblemNotice problem={waiting.problem} />
      </section>
    );
  }
  if (items.length === 0) return null;
  return (
    <section className="card" aria-live="polite">
      <h2>Waiting to be paid</h2>
      <p className="helper">BI pays them from this bank's RD Settlement Wallet in this order, as soon as there is enough RD.</p>
      <table>
        <thead>
          <tr>
            <th scope="col">Payee</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col">Place</th>
            <th scope="col" className="widest">
              Waits because
            </th>
            <th scope="col" className="num">
              Rejected after
            </th>
            <th scope="col">
              <span className="visually-hidden">Change</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => {
            const request = asked(t.id);
            return (
              <tr key={t.id}>
                <td>{t.counterparty && <Bank id={t.counterparty} names={names} />}</td>
                <td className="num">{formatRupiah(t.amount)}</td>
                <td>{formatPlace(t)}</td>
                <td className="note">
                  {t.failure}
                  {t.changeRefusal && `. Last change refused: ${t.changeRefusal}`}
                </td>
                <td className="num">{t.expiresAt && businessTime.format(new Date(t.expiresAt))}</td>
                <td className="num">
                  {request ? (
                    <span className="helper">Change awaits approval</span>
                  ) : t.changePending ? (
                    <span className="helper">Change sent to BI</span>
                  ) : (
                    session.user.roles.includes('bank.operator') && (
                      <button type="button" className="quiet" aria-expanded={changing === t.id} onClick={() => setChanging(changing === t.id ? undefined : t.id)}>
                        Change
                      </button>
                    )
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {items.map((t) => {
        const request = asked(t.id);
        return (
          request && (
            <p key={request.id} className="line">
              {operationNames[request.operation]}, {formatRupiah(t.amount)} to {names[t.counterparty!] ?? t.counterparty}:{' '}
              {request.operation === 'rd.transfer.cancel' ? request.payload.reason : formatPlace(request.payload)}{' '}
              <Decision instruction={request} session={session} awaiting="a Bank Approver" onDecided={done} />
            </p>
          )
        );
      })}
      {changed && (
        <div className="request-pair" key={changed.id}>
          <form className="request-form freeze-form" onSubmit={ask('rd.transfer.reorder', (form) => ({ transferId: changed.id, priority: Number(form.get('priority')), urgent: changed.urgent || form.has('urgent') }))}>
            <p className="helper">
              {formatRupiah(changed.amount)} to {names[changed.counterparty!] ?? changed.counterparty}
              {changed.urgent && '. An urgent transfer stays urgent'}
            </p>
            <PlaceFields priority={changed.priority} urgent={changed.urgent} fixed={changed.urgent} />
            <button type="submit" className="quiet">
              Propose the new place
            </button>
          </form>
          <form className="request-form freeze-form" onSubmit={ask('rd.transfer.cancel', (form) => ({ transferId: changed.id, reason: String(form.get('reason')) }))}>
            <p className="helper">{operationNames['rd.transfer.cancel']}</p>
            <label>
              Reason
              <input name="reason" maxLength={500} autoComplete="off" required />
            </label>
            <button type="submit" className="quiet">
              Propose the cancellation
            </button>
          </form>
        </div>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}

interface Entry {
  transferId: string;
  payer: string;
  payee: string;
  amount: string;
  urgent: boolean;
  priority: number;
  purposeCode: string;
  status: 'RECEIVED' | 'WAITING' | 'SETTLED' | 'REJECTED' | 'CANCELLED';
  reason: string | null;
  expiresAt: string;
  transactionHash: string | null;
  createdAt: string;
}

/** BI's Transfers page: each bank's queue in the order it is paid, then the latest that ended. */
export function PaymentQueuePage() {
  const names = useOrganizationNames();
  const queue = usePoll<Entry[]>('/v1/rd/queue');
  const waits = (e: Entry) => e.status === 'RECEIVED' || e.status === 'WAITING';
  const table = (entries: Entry[], ended: boolean) => (
    <table>
      <thead>
        <tr>
          <th scope="col">Payer</th>
          <th scope="col">Payee</th>
          <th scope="col" className="num">
            Amount
          </th>
          <th scope="col">Place</th>
          <th scope="col">Purpose</th>
          {ended && <th scope="col">Status</th>}
          <th scope="col" className="widest">
            {ended ? 'Note' : 'Waits because'}
          </th>
          <th scope="col" className={ended ? undefined : 'num'}>
            {ended ? 'Ledger transaction' : 'Rejected after'}
          </th>
        </tr>
      </thead>
      <tbody>
        {entries.map((e) => (
          <tr key={`${e.payer}/${e.transferId}`}>
            <td>
              <Bank id={e.payer} names={names} />
            </td>
            <td>
              <Bank id={e.payee} names={names} />
            </td>
            <td className="num">{formatRupiah(e.amount)}</td>
            <td>{formatPlace(e)}</td>
            <td>{e.purposeCode}</td>
            {ended && (
              <td>
                <StatusPill status={e.status} />
              </td>
            )}
            <td className="note">{e.status === 'RECEIVED' ? 'Not on the ledger yet' : e.reason}</td>
            {ended ? (
              <td className="mono" title={e.transactionHash ?? undefined}>
                {e.transactionHash ? middleTruncate(e.transactionHash) : '—'}
              </td>
            ) : (
              <td className="num">{businessTime.format(new Date(e.expiresAt))}</td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
  const waiting = queue.data?.filter(waits) ?? [];
  const ended = queue.data?.filter((e) => !waits(e)) ?? [];
  return (
    <>
      <PageHeader crumb="Rupiah Digital" title="Transfers" />
      <section className="card" aria-live="polite">
        <h2>Waiting to be paid</h2>
        {queue.problem ? (
          <ProblemNotice problem={queue.problem} />
        ) : !queue.data ? (
          <div className="skeleton" />
        ) : waiting.length === 0 ? (
          <Empty line="No bank has a transfer waiting" helper="A transfer a bank cannot pay at once waits here until its turn comes or its time ends." />
        ) : (
          table(waiting, false)
        )}
      </section>
      {ended.length > 0 && (
        <section className="card" aria-live="polite">
          <h2>Latest that ended</h2>
          {table(ended, true)}
        </section>
      )}
    </>
  );
}
