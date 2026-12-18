// Supervision (DESIGN.md sidebar, Governance; spec §8.2, §8.4, AC-15.1): what BI sees as notary, for the BI Supervisor alone.
// Every read is a supervisory access the backend audits, so the page reads once when opened and again only on Refresh: it
// does not poll.
import { useEffect, useState } from 'react';
import { getJson, type Organization, type Problem } from './api.ts';
import { formatRupiah } from './format.ts';
import { bankPositions, walletName, type Party, type SupervisedLedger } from './supervision.ts';
import { Bank, Empty, middleTruncate, PageHeader, ProblemNotice, useOrganizationNames } from './ui.tsx';

const kinds = { mint: 'Mint', transfer: 'Transfer', burn: 'Burn' } as const;

export function SupervisionPage({ organization }: { organization: Organization }) {
  const [ledger, setLedger] = useState<{ data?: SupervisedLedger; problem?: Problem }>({});
  const [reads, setReads] = useState(0);
  const names = useOrganizationNames();
  const banks = Object.keys(names).filter((id) => id !== organization.id);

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

  /** An owner as its Organization and Wallet; an address no Organization holds (a per-atom identity) as the address. */
  const owner = (p: Party | null) =>
    !p ? (
      '—'
    ) : p.organizationId === organization.id ? (
      `${organization.name} · ${walletName(p)}`
    ) : p.organizationId ? (
      <>
        <Bank id={p.organizationId} names={names} /> · {walletName(p)}
      </>
    ) : (
      <span className="mono" title={p.owner}>
        {middleTruncate(p.owner)}
      </span>
    );

  return (
    <>
      <PageHeader crumb="Governance" title="Supervision">
        <button type="button" className="quiet" onClick={() => setReads((n) => n + 1)}>
          Refresh
        </button>
      </PageHeader>
      <p className="helper">Every holding and movement BI sees as notary. Each read of this page is recorded in the audit log.</p>
      {ledger.problem ? (
        <ProblemNotice problem={ledger.problem} />
      ) : !ledger.data ? (
        <div className="skeleton" />
      ) : (
        <>
          <section className="card positions" aria-label="Bank positions">
            {bankPositions(ledger.data, banks).map((p) => (
              <div key={p.organizationId}>
                <p>
                  <Bank id={p.organizationId} names={names} />
                </p>
                <p className="kpi-label">RD balance</p>
                <p className="num">{formatRupiah(p.rd)}</p>
                <p className="kpi-label">DFABI holdings (Nominal)</p>
                <p className="num">{formatRupiah(p.dfabi)}</p>
              </div>
            ))}
          </section>
          <section className="card">
            <h2>Holdings by Asset Instance</h2>
            {ledger.data.instances.length === 0 ? (
              <Empty line="No Asset Instance on the ledger yet" helper="RD and each Series appear here once their Asset Instance is registered." />
            ) : (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Asset Instance</th>
                    <th scope="col">Holder</th>
                    <th scope="col" className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.data.instances.flatMap((i) =>
                    i.holdings.map((h) => (
                      <tr key={`${i.instanceId}/${h.owner}`}>
                        <td>{i.seriesCode}</td>
                        <td>{owner(h)}</td>
                        <td className="num">{formatRupiah(h.amount)}</td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            )}
          </section>
          <section className="card">
            <h2>Ledger movements</h2>
            {ledger.data.movements.length === 0 ? (
              <Empty line="No movements yet" helper="Mints, transfers and burns appear here once they are in a confirmed block." />
            ) : (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Transaction</th>
                    <th scope="col" className="num">Block</th>
                    <th scope="col">Asset Instance</th>
                    <th scope="col">Movement</th>
                    <th scope="col">From</th>
                    <th scope="col">To</th>
                    <th scope="col" className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.data.movements.map((m) => (
                    <tr key={`${m.transactionHash}/${m.seriesCode}`}>
                      <td className="mono" title={m.transactionHash}>
                        {middleTruncate(m.transactionHash)}
                      </td>
                      <td className="num">{m.blockNumber}</td>
                      <td>{m.seriesCode}</td>
                      <td>{kinds[m.kind]}</td>
                      <td>{owner(m.from)}</td>
                      <td>{owner(m.to)}</td>
                      <td className="num">{formatRupiah(m.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="helper">RD amounts in rupiah; Series amounts are Nominal.</p>
          </section>
        </>
      )}
    </>
  );
}
