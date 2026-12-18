// Auctions (DESIGN.md sidebar, DFABI; spec §5.5): BI runs them in Mock D-ETP through its backend; a bank sees the Auctions BI
// told it of, bids after its own maker-checker, and sees only its own bids and BI's answer to each.
import { useState, type FormEvent } from 'react';
import {
  getJson,
  send,
  usePoll,
  usePollTask,
  type AssetInstance,
  type Auction,
  type Awards,
  type Instruction,
  type InventoryBurn,
  type MintAuthorization,
  type OwnBid,
  type Page,
  type PrimaryAward,
  type Problem,
  type RankedBid,
  type Session,
  type Tranche,
} from './api.ts';
import { awardsFrom, bidWindow, canProposeInventoryBurn, canProposeMint, canSetAwards, decidesAwards, decidesInstruction, decidesInventoryBurn, decidesMint } from './dfabi-actions.ts';
import { formatNominal, formatRupiah, nominalFromText } from './format.ts';
import { Bank, businessTime, Empty, formatDate, middleTruncate, organizationName, PageHeader, ProblemNotice, StatusPill, time, useOrganizationNames } from './ui.tsx';

const methodNames: Record<Auction['method'], string> = { MULTIPLE_PRICE: 'Multiple price', UNIFORM_PRICE: 'Uniform price' };
const quoteNames: Record<Auction['quote'], string> = { PRICE: 'Price', YIELD: 'Yield' };
const rateLabels: Record<Auction['quote'], string> = { PRICE: 'Price (% of face)', YIELD: 'Yield (% per year)' };
const percentPattern = '[0-9]{1,4}(\\.[0-9]{1,4})?';

/** A `datetime-local` value read as WIB, as an instant. */
export const wibInstant = (local: string) => new Date(`${local}:00+07:00`).toISOString();

export function AuctionsPage({ session, isBank, focus }: { session: Session; isBank: boolean; focus?: string }) {
  return isBank ? <BankAuctions session={session} focus={focus} /> : <BiAuctions session={session} focus={focus} />;
}

function AuctionTable({ auctions, selected, onSelect, state }: { auctions: Auction[]; selected?: string; onSelect: (id: string) => void; state: (a: Auction) => string }) {
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Series</th>
          <th scope="col">Tranche</th>
          <th scope="col" className="num">Target Nominal</th>
          <th scope="col" className="num">Opens</th>
          <th scope="col" className="num">Closes</th>
          <th scope="col" className="num">Settlement date</th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {auctions.map((a) => (
          <tr
            key={a.id}
            className="selectable"
            aria-selected={selected === a.id}
            tabIndex={0}
            onClick={() => onSelect(a.id)}
            onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onSelect(a.id)}
          >
            <td>{a.seriesCode}</td>
            <td>{a.trancheReference}</td>
            <td className="num">{formatNominal(a.targetNominal)}</td>
            <td className="num">{businessTime.format(new Date(a.windowStart))}</td>
            <td className="num">{businessTime.format(new Date(a.windowEnd))}</td>
            <td className="num">{formatDate(a.settlementDate)}</td>
            <td>
              <StatusPill status={state(a)} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AuctionFacts({ auction }: { auction: Auction }) {
  const names = useOrganizationNames();
  return (
    <dl className="facts">
      <dt>Series</dt>
      <dd>{auction.seriesCode}</dd>
      <dt>Tranche Reference</dt>
      <dd>{auction.trancheReference}</dd>
      <dt>Target Nominal</dt>
      <dd>{formatNominal(auction.targetNominal)}</dd>
      {auction.supplyCap && (
        <>
          <dt>Supply cap of the Tranche</dt>
          <dd>{formatNominal(auction.supplyCap)}</dd>
        </>
      )}
      <dt>Denomination</dt>
      <dd>{formatNominal(auction.denomination)}</dd>
      <dt>Pricing method</dt>
      <dd>{methodNames[auction.method]}</dd>
      <dt>Bids name</dt>
      <dd>{auction.quote === 'PRICE' ? 'A price, in percent of face' : 'A yield, in percent per year'}</dd>
      <dt>Bid window</dt>
      <dd>
        {businessTime.format(new Date(auction.windowStart))} – {time.format(new Date(auction.windowEnd))} WIB
        {new Date(auction.windowEnd).toDateString() !== new Date(auction.windowStart).toDateString() && ` (${businessTime.format(new Date(auction.windowEnd))})`}
      </dd>
      <dt>Settlement date</dt>
      <dd>{formatDate(auction.settlementDate)}</dd>
      {auction.participants && (
        <>
          <dt>Eligible banks</dt>
          <dd>{auction.participants.map((p) => organizationName(names, p)).join(', ')}</dd>
        </>
      )}
    </dl>
  );
}

/** BI: Auctions in Mock D-ETP. A BI Operator creates one and sets its Awards; a BI Approver approves or rejects them. */
function BiAuctions({ session, focus }: { session: Session; focus?: string }) {
  const auctions = usePoll<Auction[]>('/v1/auctions');
  const [selected, setSelected] = useState(focus);
  const [creating, setCreating] = useState(false);
  const isOperator = session.user.roles.includes('bi.operator');

  return (
    <>
      <PageHeader crumb="DFABI" title="Auctions">
        {isOperator && !creating && (
          <button type="button" className="primary" onClick={() => setCreating(true)}>
            Create Auction
          </button>
        )}
      </PageHeader>
      {creating && (
        <CreateAuctionForm
          session={session}
          onDone={(created) => {
            setCreating(false);
            auctions.reload();
            if (created) setSelected(created.id);
          }}
        />
      )}
      <section className="card" aria-live="polite">
        <h2>Auctions</h2>
        {auctions.problem ? (
          <ProblemNotice problem={auctions.problem} />
        ) : !auctions.data ? (
          <div className="skeleton" />
        ) : auctions.data.length === 0 ? (
          <Empty line="No Auctions yet" helper="A BI Operator creates an Auction for an approved Tranche; the eligible banks are told of it." />
        ) : (
          <AuctionTable auctions={auctions.data} selected={selected} onSelect={setSelected} state={(a) => a.status ?? 'UNKNOWN'} />
        )}
      </section>
      <MintAuthorizations session={session} auctions={auctions.data} />
      {selected && <BiAuctionDetail key={selected} id={selected} session={session} onChanged={auctions.reload} />}
    </>
  );
}

/** Approved Tranches, the only ones an Auction sells: those of the Series whose Asset Instance is active. */
async function approvedTranches(): Promise<Tranche[]> {
  // ponytail: the first 100 Asset Instances and Tranches per Series; a sandbox holds a handful.
  const instances = await getJson<Page<AssetInstance>>('/v1/asset-instances?limit=100');
  const active = instances.items.filter((i) => i.seriesId && i.status === 'ACTIVE');
  const pages = await Promise.all(active.map((i) => getJson<Page<Tranche>>(`/v1/series/${i.seriesId}/tranches?limit=100`)));
  return pages.flatMap((p) => p.items).filter((t) => t.status === 'APPROVED');
}

/** Where a Tranche's latest mint authorization stands on the ledger. */
function mintState(latest?: MintAuthorization) {
  if (latest?.status !== 'APPROVED') return '—';
  if (!latest.minted) return 'Minting to the Custodian Wallet';
  return (
    <>
      Minted to the Custodian Wallet,{' '}
      <span className="mono" title={latest.minted.transactionHash}>
        {middleTruncate(latest.minted.transactionHash)}
      </span>{' '}
      in block {latest.minted.blockNumber}
    </>
  );
}

/** Where a Tranche's latest inventory burn stands on the ledger. */
function burnState(latest?: InventoryBurn) {
  if (!latest) return '—';
  if (latest.status !== 'APPROVED') return <StatusPill status={latest.status} />;
  if (!latest.burned) return latest.failure ? `Waiting: ${latest.failure}` : 'Burning from the Custodian Wallet';
  return (
    <>
      Burned, <span className="mono" title={latest.burned.transactionHash}>{middleTruncate(latest.burned.transactionHash)}</span> in block {latest.burned.blockNumber}
    </>
  );
}

/**
 * Mint authorizations (spec §5.6), one row per approved Tranche: once every Auction of it has approved Awards a BI Operator
 * proposes the mint of their total Nominal; a BI Approver, never the maker, approves it, and BI mints it to the Custodian
 * Wallet, from where each Primary Award delivers. Once every Award is terminal, what the Custodian Wallet still holds is
 * burned the same way: minted = settled + burned.
 */
function MintAuthorizations({ session, auctions }: { session: Session; auctions?: Auction[] }) {
  const tranches = usePollTask('approved-tranches', approvedTranches);
  const mints = usePoll<MintAuthorization[]>('/v1/mint-authorizations');
  const burns = usePoll<InventoryBurn[]>('/v1/inventory-burns');
  const awards = usePoll<PrimaryAward[]>('/v1/primary-awards');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const failed = tranches.problem ?? mints.problem ?? burns.problem ?? awards.problem;

  const act = async (path: string) => {
    setBusy(true);
    const result = await send('POST', path, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    mints.reload();
    burns.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Mint authorizations</h2>
      {failed ? (
        <ProblemNotice problem={failed} />
      ) : !tranches.data || !mints.data || !burns.data || !awards.data ? (
        <div className="skeleton" />
      ) : tranches.data.length === 0 ? (
        <Empty line="No approved Tranche yet" helper="Once every Auction of a Tranche has approved Awards, a BI Operator proposes its mint to the Custodian Wallet." />
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Tranche</th>
              <th scope="col" className="num">Awarded Nominal</th>
              <th scope="col">Status</th>
              <th scope="col">Mint</th>
              <th scope="col" className="num">Settled</th>
              <th scope="col">Unsold inventory</th>
              <th scope="col">
                <span className="visually-hidden">Decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {tranches.data.map((t) => {
              // Newest first, as the backend lists them.
              const own = mints.data!.filter((m) => m.trancheId === t.id);
              const latest = own[0];
              const auctionStatuses = (auctions ?? []).filter((a) => a.trancheReference === t.trancheReference).map((a) => a.status ?? '');
              const ownBurns = burns.data!.filter((b) => b.trancheId === t.id);
              const burn = ownBurns[0];
              const tranchesAwards = awards.data!.filter((w) => w.trancheReference === t.trancheReference);
              const settled = tranchesAwards.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.nominal), 0n);
              return (
                <tr key={t.id}>
                  <td>{t.trancheReference}</td>
                  <td className="num">{latest ? formatNominal(latest.amount) : '—'}</td>
                  <td>{latest ? <StatusPill status={latest.status} /> : '—'}</td>
                  <td>{mintState(latest)}</td>
                  <td className="num">{latest?.minted ? formatNominal(settled.toString()) : '—'}</td>
                  <td>
                    {burn ? (
                      <>
                        {formatNominal(burn.amount)} · {burnState(burn)}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="num">
                    {canProposeMint(auctionStatuses, own, session.user) && (
                      <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/tranches/${t.id}/mint-authorizations`)}>
                        Propose mint authorization
                      </button>
                    )}
                    {latest && decidesMint(latest, session.user) ? (
                      <>
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/mint-authorizations/${latest.id}/reject`)}>
                          Reject
                        </button>
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/mint-authorizations/${latest.id}/approve`)}>
                          Approve mint
                        </button>
                      </>
                    ) : (
                      latest?.status === 'PENDING_APPROVAL' && <span className="helper">Awaiting a BI Approver</span>
                    )}
                    {latest &&
                      canProposeInventoryBurn(
                        latest,
                        tranchesAwards.map((w) => w.status),
                        ownBurns,
                        session.user,
                      ) && (
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/tranches/${t.id}/inventory-burns`)}>
                          Propose inventory burn
                        </button>
                      )}
                    {burn && decidesInventoryBurn(burn, session.user) ? (
                      <>
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/inventory-burns/${burn.id}/reject`)}>
                          Reject
                        </button>
                        <button type="button" className="quiet" disabled={busy} onClick={() => act(`/v1/inventory-burns/${burn.id}/approve`)}>
                          Approve burn
                        </button>
                      </>
                    ) : (
                      burn?.status === 'PENDING_APPROVAL' && <span className="helper">Burn awaiting a BI Approver</span>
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
  );
}

function CreateAuctionForm({ session, onDone }: { session: Session; onDone: (created?: Auction) => void }) {
  const tranches = usePollTask('approved-tranches', approvedTranches);
  // The participating banks: the approved Organizations of the peer directory, never a list kept here.
  const banks = Object.entries(useOrganizationNames()).filter(([id]) => id !== 'bi');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const targetNominal = nominalFromText(text('targetNominal'));
    const participants = form.getAll('participants').map(String);
    if (!targetNominal) return setProblem({ title: 'Enter the target Nominal in whole rupiah', status: 400 });
    if (participants.length === 0) return setProblem({ title: 'Choose at least one eligible bank', status: 400 });
    setBusy(true);
    const result = await send<Auction>(
      'POST',
      '/v1/auctions',
      {
        trancheId: text('trancheId'),
        settlementDate: text('settlementDate'),
        targetNominal,
        windowStart: wibInstant(text('windowStart')),
        windowEnd: wibInstant(text('windowEnd')),
        method: text('method'),
        quote: text('quote'),
        participants,
      },
      session.csrfToken,
    );
    setBusy(false);
    if (result.problem) setProblem(result.problem);
    else onDone(result.data);
  };

  return (
    <form className="card form" onSubmit={submit}>
      <h2>New Auction</h2>
      {tranches.problem && <ProblemNotice problem={tranches.problem} />}
      <label>
        Tranche
        <select name="trancheId" required>
          {tranches.data?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.trancheReference} · cap {formatNominal(t.cap)}
            </option>
          ))}
        </select>
      </label>
      {tranches.data?.length === 0 && <p className="helper">No approved Tranche yet: approve one under Products & series first.</p>}
      <label>
        Target Nominal (Rp)
        <input name="targetNominal" inputMode="numeric" required autoComplete="off" />
      </label>
      <label>
        Bid window opens (WIB)
        <input name="windowStart" type="datetime-local" required />
      </label>
      <label>
        Bid window closes (WIB)
        <input name="windowEnd" type="datetime-local" required />
      </label>
      <label>
        Settlement date
        <input name="settlementDate" type="date" required />
      </label>
      <label>
        Pricing method
        <select name="method">
          {(Object.keys(methodNames) as Auction['method'][]).map((m) => (
            <option key={m} value={m}>
              {methodNames[m]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Bids name
        <select name="quote">
          {(Object.keys(quoteNames) as Auction['quote'][]).map((q) => (
            <option key={q} value={q}>
              {q === 'PRICE' ? 'A price' : 'A yield'}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>Eligible banks</legend>
        {banks.map(([id, name]) => (
          <label key={id} className="check">
            <input type="checkbox" name="participants" value={id} defaultChecked /> {name}
          </label>
        ))}
      </fieldset>
      {problem && <ProblemNotice problem={problem} />}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !tranches.data?.length}>
          Create Auction
        </button>
        <button type="button" className="quiet" onClick={() => onDone()}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function BiAuctionDetail({ id, session, onChanged }: { id: string; session: Session; onChanged: () => void }) {
  const auction = usePoll<Auction>(`/v1/auctions/${id}`);
  const bids = usePoll<RankedBid[]>(`/v1/auctions/${id}/bids`);
  const awards = usePoll<Awards>(`/v1/auctions/${id}/awards`);
  const names = useOrganizationNames();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  // The Awards form: the top N ranked bids, an optional partial fill on the last, and each awarded bid's price.
  const [count, setCount] = useState('');
  const [lastNominal, setLastNominal] = useState('');
  const [prices, setPrices] = useState<Record<string, string>>({});

  if (auction.problem) return <ProblemNotice problem={auction.problem} />;
  if (!auction.data) return <div className="skeleton" />;
  const a = auction.data;
  const settable = canSetAwards(a.status ?? '', session.user);
  const refresh = () => {
    auction.reload();
    awards.reload();
    onChanged();
  };
  const awarded = Number(count) || 0;
  const priceOf = (bid: RankedBid) => prices[bid.id] ?? bid.price ?? '';

  const propose = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = awardsFrom(bids.data ?? [], { count: awarded, lastNominal, prices }, a.quote);
    if ('problem' in built) return setProblem({ title: built.problem, status: 400 });
    setBusy(true);
    const result = await send('PUT', `/v1/auctions/${id}/awards`, built, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    refresh();
  };
  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true);
    const result = await send('POST', `/v1/auctions/${id}/awards/${decision}`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    refresh();
  };

  return (
    <>
      <section className="card">
        <h2>
          {a.seriesCode} Auction <StatusPill status={a.status ?? 'UNKNOWN'} />
        </h2>
        <AuctionFacts auction={a} />
      </section>
      <form className="card" aria-live="polite" onSubmit={propose}>
        <h2>Bids, ranked</h2>
        {bids.problem ? (
          <ProblemNotice problem={bids.problem} />
        ) : !bids.data ? (
          <div className="skeleton" />
        ) : bids.data.length === 0 ? (
          <Empty line="No bids yet" helper="Banks' bids appear here, best first, as Mock D-ETP ranks them." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Rank</th>
                <th scope="col">Bank</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col" className="num">{rateLabels[a.quote]}</th>
                <th scope="col" className="num">Received</th>
                {settable && <th scope="col">Award</th>}
                {settable && <th scope="col" className="num">Award price (%)</th>}
              </tr>
            </thead>
            <tbody>
              {bids.data.map((b, index) => (
                <tr key={b.id}>
                  <td className="num">{b.rank}</td>
                  <td>
                    <Bank id={b.bidder} names={names} />
                  </td>
                  <td className="num">{formatNominal(b.nominal)}</td>
                  <td className="num">{(a.quote === 'PRICE' ? b.price : b.yield) ?? '—'}%</td>
                  <td className="num">{time.format(new Date(b.receivedAt))}</td>
                  {settable && (
                    <td>{index >= awarded ? '—' : index === awarded - 1 && lastNominal.trim() ? 'Partial' : 'In full'}</td>
                  )}
                  {settable && (
                    <td className="num">
                      {index < awarded && (
                        <input
                          className="cell-input"
                          aria-label={`Award price for ${names[b.bidder] ?? b.bidder}, rank ${b.rank}`}
                          inputMode="decimal"
                          pattern={percentPattern}
                          required
                          autoComplete="off"
                          value={priceOf(b)}
                          onChange={(event) => setPrices({ ...prices, [b.id]: event.target.value })}
                        />
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {settable && bids.data && bids.data.length > 0 && (
          <div className="award-form">
            <label>
              Award the top bids
              <input type="number" min={1} max={bids.data.length} step={1} required value={count} onChange={(event) => setCount(event.target.value)} />
            </label>
            <label>
              Partial fill of the last, Award Nominal (Rp)
              <input inputMode="numeric" autoComplete="off" placeholder="In full" value={lastNominal} onChange={(event) => setLastNominal(event.target.value)} />
            </label>
            <button type="submit" className="quiet" disabled={busy}>
              {a.status === 'AWARDS_PROPOSED' ? 'Replace proposed Awards' : 'Propose Awards'}
            </button>
            <p className="helper">Awards follow the ranking: every awarded bid in full, only the last may be filled in part. Mock D-ETP checks the pricing method and limits.</p>
          </div>
        )}
      </form>
      <section className="card" aria-live="polite">
        <h2>Awards {awards.data?.status && <StatusPill status={awards.data.status} />}</h2>
        {awards.problem ? (
          <ProblemNotice problem={awards.problem} />
        ) : !awards.data ? (
          <div className="skeleton" />
        ) : awards.data.awards.length === 0 ? (
          <Empty line="No Awards yet" helper="Once the bid window ends a BI Operator sets the Awards; a BI Approver approves them." />
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Award</th>
                  <th scope="col">Bank</th>
                  <th scope="col" className="num">Nominal</th>
                  <th scope="col" className="num">Price</th>
                  {a.quote === 'YIELD' && <th scope="col" className="num">Yield</th>}
                  <th scope="col" className="num">Settlement amount</th>
                  <th scope="col" className="num">Settlement date</th>
                </tr>
              </thead>
              <tbody>
                {awards.data.awards.map((w) => (
                  <tr key={w.awardReference}>
                    <td className="mono" title={w.awardReference}>
                      {middleTruncate(w.awardReference)}
                    </td>
                    <td>
                      <Bank id={w.bidder} names={names} />
                    </td>
                    <td className="num">{formatNominal(w.nominal)}</td>
                    <td className="num">{w.price}%</td>
                    {a.quote === 'YIELD' && <td className="num">{w.yield ?? '—'}%</td>}
                    <td className="num">{formatRupiah(w.settlementAmount)}</td>
                    <td className="num">{formatDate(w.settlementDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="actions">
              {decidesAwards(awards.data, session.user) ? (
                <>
                  <button type="button" className="quiet" disabled={busy} onClick={() => decide('reject')}>
                    Reject Awards
                  </button>
                  <button type="button" className="quiet" disabled={busy} onClick={() => decide('approve')}>
                    Approve Awards
                  </button>
                </>
              ) : (
                awards.data.status === 'PROPOSED' && <span className="helper">Awaiting a BI Approver</span>
              )}
            </div>
          </>
        )}
        {problem && <ProblemNotice problem={problem} />}
      </section>
    </>
  );
}

/** A bank: the Auctions BI announced to it, its bids under its own maker-checker, and its own bids with BI's answer. */
function BankAuctions({ session, focus }: { session: Session; focus?: string }) {
  const auctions = usePoll<Auction[]>('/v1/auctions');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const bids = usePoll<OwnBid[]>('/v1/bids');
  const [selected, setSelected] = useState(focus);
  const [problem, setProblem] = useState<Problem>();
  const now = new Date();
  const seriesOf = (auctionId?: string) => auctions.data?.find((a) => a.id === auctionId)?.seriesCode ?? '—';
  // ponytail: the first 100 Instructions, as the other pending-request cards read them.
  const pending = instructions.data?.items.filter((i) => i.operation === 'auction.bid' && i.status === 'pending') ?? [];
  const chosen = auctions.data?.find((a) => a.id === selected);
  const rate = (r: { price?: string | null; yield?: string | null }) => (r.price ? `price ${r.price}%` : `yield ${r.yield}%`);

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
    bids.reload();
  };

  return (
    <>
      <PageHeader crumb="DFABI" title="Auctions" />
      <section className="card" aria-live="polite">
        <h2>Announced Auctions</h2>
        {auctions.problem ? (
          <ProblemNotice problem={auctions.problem} />
        ) : !auctions.data ? (
          <div className="skeleton" />
        ) : auctions.data.length === 0 ? (
          <Empty line="No Auctions announced" helper="Auctions BI makes this bank eligible for appear here." />
        ) : (
          <AuctionTable auctions={auctions.data} selected={selected} onSelect={setSelected} state={(a) => bidWindow(a, now)} />
        )}
      </section>
      {chosen && (
        <section className="card">
          <h2>
            {chosen.seriesCode} Auction <StatusPill status={bidWindow(chosen, now)} />
          </h2>
          <AuctionFacts auction={chosen} />
          {session.user.roles.includes('bank.operator') && bidWindow(chosen, now) === 'OPEN' && (
            <BidForm key={chosen.id} auction={chosen} session={session} onDone={instructions.reload} />
          )}
        </section>
      )}
      <section className="card" aria-live="polite">
        <h2>Bids awaiting approval</h2>
        {instructions.problem ? (
          <ProblemNotice problem={instructions.problem} />
        ) : pending.length === 0 ? (
          <Empty line="Nothing awaiting approval" helper="A bid waits here for a Bank Approver before it goes to BI." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Requested</th>
                <th scope="col">Series</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col">Bid</th>
                <th scope="col">
                  <span className="visually-hidden">Decision</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pending.map((i) => (
                <tr key={i.id}>
                  <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                  <td>{seriesOf(i.payload.auctionId)}</td>
                  <td className="num">{formatNominal(i.payload.nominal ?? '0')}</td>
                  <td>{rate(i.payload)}</td>
                  <td className="num">
                    {decidesInstruction(i, session.user) ? (
                      <>
                        <button type="button" className="quiet" onClick={() => decide(i.id, 'reject')}>
                          Reject
                        </button>
                        <button type="button" className="quiet" onClick={() => decide(i.id, 'approve')}>
                          Approve and send to BI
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
      <section className="card" aria-live="polite">
        <h2>Your bids</h2>
        {bids.problem ? (
          <ProblemNotice problem={bids.problem} />
        ) : !bids.data ? (
          <div className="skeleton" />
        ) : bids.data.length === 0 ? (
          <Empty line="No bids yet" helper="Approved bids appear here with Mock D-ETP's answer, through BI." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Sent</th>
                <th scope="col">Series</th>
                <th scope="col" className="num">Nominal</th>
                <th scope="col">Bid</th>
                <th scope="col">Status</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {bids.data.map((b) => (
                <tr key={b.id}>
                  <td className="num">{businessTime.format(new Date(b.createdAt))}</td>
                  <td>{seriesOf(b.auctionId)}</td>
                  <td className="num">{formatNominal(b.nominal)}</td>
                  <td>{rate(b)}</td>
                  <td>
                    <StatusPill status={b.status} />
                  </td>
                  <td>{b.reason ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

/** A Bank Operator's bid: an `auction.bid` Instruction a Bank Approver then approves, which sends it to BI signed. */
function BidForm({ auction, session, onDone }: { auction: Auction; session: Session; onDone: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const key = auction.quote === 'PRICE' ? 'price' : 'yield';

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const nominal = nominalFromText(String(data.get('nominal')));
    setSent(false);
    if (!nominal) return setProblem({ title: 'Enter the Nominal in whole rupiah', status: 400 });
    setBusy(true);
    const payload = { auctionId: auction.id, nominal, [key]: String(data.get('rate')).trim() };
    const result = await send('POST', '/v1/instructions', { operation: 'auction.bid', payload }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    if (!result.problem) {
      form.reset();
      setSent(true);
      onDone();
    }
  };

  return (
    <form className="request-form" onSubmit={submit}>
      <label>
        Nominal (Rp)
        <input name="nominal" inputMode="numeric" required autoComplete="off" placeholder={formatNominal(auction.denomination).replace('Rp ', '')} />
      </label>
      <label>
        {rateLabels[auction.quote]}
        <input name="rate" inputMode="decimal" required pattern={percentPattern} autoComplete="off" />
      </label>
      <p className="helper">A multiple of the Denomination, {formatNominal(auction.denomination)}.</p>
      {problem && <ProblemNotice problem={problem} />}
      {sent && <p className="helper">Sent for approval by a Bank Approver.</p>}
      <button type="submit" className="primary" disabled={busy}>
        Request bid
      </button>
    </form>
  );
}
