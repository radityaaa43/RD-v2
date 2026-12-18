// Asset servicing (DESIGN.md sidebar, DFABI; navigation decision 2026-12-18), BI: the Treasury Wallet and each Tranche's
// Primary Award proceeds sweep (spec §5.11). A BI Operator proposes the sweep once every Award is terminal and the unsold
// inventory is burned; a BI Approver, never the maker, approves it; the Treasury Wallet then burns the proceeds and, only
// once that burn is final, Mock RTGS credits the issuer's account.
import { useState } from 'react';
import { send, usePoll, type InventoryBurn, type MintAuthorization, type PrimaryAward, type ProceedsSweep, type Problem, type Session } from './api.ts';
import { canProposeSweep, decidesSweep } from './dfabi-actions.ts';
import { formatRupiah } from './format.ts';
import { Empty, middleTruncate, PageHeader, ProblemNotice, StatusPill } from './ui.tsx';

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

export function AssetServicingPage({ session }: { session: Session }) {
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
      <PageHeader crumb="DFABI" title="Asset servicing" />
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
