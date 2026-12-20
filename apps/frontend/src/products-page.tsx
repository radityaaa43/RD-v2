// Products & series (DESIGN.md sidebar, DFABI): Products, Series terms under maker-checker (spec §2.5, §5.1 steps 2-3), the
// documents of the terms in force, the Series' Asset Instance deployment and its Tranche (spec §2.1, §4.3).
import { Fragment, useState, type FormEvent } from 'react';
import { send, usePoll, type AssetInstance, type Page, type Problem, type Product, type Series, type SeriesTermsInput, type Session, type Tranche } from './api.ts';
import { InstanceDetail } from './asset-instance.tsx';
import { canDeploySeries, canProposeTranche, decidesProduct, decidesTranche, seriesActions, type SeriesAction } from './dfabi-actions.ts';
import { formatNominal, nominalFromText } from './format.ts';
import { businessDate, businessTime, Empty, formatDate, middleTruncate, PageHeader, ProblemNotice, StatusPill } from './ui.tsx';

/** The approved Contract Modules each preset is compatible with (apps/backend/src/products.ts); the backend refuses any other. */
const contractModules: Record<Product['preset'], { version: string; name: string }[]> = {
  SRBI: [{ version: 'cashflow-module/1.0.0', name: 'Cashflow Module' }],
  SBN: [{ version: 'cashflow-module/1.0.0', name: 'Cashflow Module' }],
};
const presetNames: Record<Product['preset'], string> = { SRBI: 'SRBI (discount, issued by BI)', SBN: 'SBN (fixed coupon, government, simulated)' };

export function ProductsPage({ session, focus }: { session: Session; focus?: string }) {
  const roles = session.user.roles;
  const [creating, setCreating] = useState<'product' | 'series' | null>(null);
  const [selected, setSelected] = useState(focus);
  // Cursors of the pages before the current one; cursor pagination has no page numbers.
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const products = usePoll<Page<Product>>(`/v1/products?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  // ponytail: the first 100 Products feed the Series form; page through them if a sandbox ever holds more.
  const catalog = usePoll<Page<Product>>('/v1/products?limit=100');
  const series = usePoll<Page<Series>>('/v1/series?limit=100');
  const isOperator = roles.includes('bi.operator');

  return (
    <>
      <PageHeader crumb="DFABI" title="Products & series">
        {isOperator && !creating && (
          <span className="actions">
            <button type="button" className="quiet" onClick={() => setCreating('product')}>
              Create Product
            </button>
            <button type="button" className="primary" onClick={() => setCreating('series')}>
              Create Series
            </button>
          </span>
        )}
      </PageHeader>
      {creating === 'product' && (
        <ProductForm
          session={session}
          onDone={() => {
            setCreating(null);
            products.reload();
            catalog.reload();
          }}
        />
      )}
      {creating === 'series' && (
        <SeriesTermsForm
          session={session}
          products={catalog.data?.items.filter((p) => p.status === 'APPROVED') ?? []}
          onDone={(created) => {
            setCreating(null);
            series.reload();
            if (created) setSelected(created.id);
          }}
        />
      )}
      <section className="card" aria-live="polite">
        <h2>Products</h2>
        {products.problem ? (
          <ProblemNotice problem={products.problem} />
        ) : !products.data ? (
          <div className="skeleton" />
        ) : products.data.items.length === 0 && cursors.length === 0 ? (
          <Empty line="No Products yet" helper="A BI Operator submits a Product from a preset and an approved Contract Module; a BI Approver approves it." />
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col">Contract Module</th>
                  <th scope="col">Issuer</th>
                  <th scope="col" className="num">Created</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {products.data.items.map((p) => (
                  <Fragment key={p.id}>
                    <tr>
                      <td>{p.name}</td>
                      <td>{p.contractModuleName}</td>
                      <td>{p.configuration.issuer === 'BI' ? 'Bank Indonesia' : 'Government (simulated)'}</td>
                      <td className="num">{businessDate.format(new Date(p.createdAt))}</td>
                      <td>
                        <StatusPill status={p.status} />
                      </td>
                    </tr>
                    {p.rejectionReason && (
                      <tr>
                        <td colSpan={5} className="note">
                          Rejected: {p.rejectionReason}
                        </td>
                      </tr>
                    )}
                    {decidesProduct(p, session.user) && (
                      <tr>
                        <td colSpan={5}>
                          <ProductDecision
                            product={p}
                            session={session}
                            onDecided={() => {
                              products.reload();
                              catalog.reload();
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
            <div className="table-footer">
              <span>Showing {products.data.items.length}</span>
              <span>
                <button type="button" className="quiet" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
                  Previous
                </button>
                <button
                  type="button"
                  className="quiet"
                  disabled={!products.data.nextCursor}
                  onClick={() => products.data?.nextCursor && setCursors([...cursors, products.data.nextCursor])}
                >
                  Next
                </button>
              </span>
            </div>
          </>
        )}
      </section>
      <section className="card" aria-live="polite">
        <h2>Series</h2>
        {series.problem ? (
          <ProblemNotice problem={series.problem} />
        ) : !series.data ? (
          <div className="skeleton" />
        ) : series.data.items.length === 0 ? (
          <Empty line="No Series yet" helper="A BI Operator prepares a Series under a Product; a BI Approver approves its terms." />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Series</th>
                <th scope="col">Product</th>
                <th scope="col" className="num">Terms version</th>
                <th scope="col">Status</th>
                <th scope="col">Terms Manifest</th>
              </tr>
            </thead>
            <tbody>
              {series.data.items.map((s) => (
                <tr
                  key={s.id}
                  className="selectable"
                  aria-selected={selected === s.id}
                  tabIndex={0}
                  onClick={() => setSelected(s.id)}
                  onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && setSelected(s.id)}
                >
                  <td>
                    {s.terms.name}
                    <div className="helper mono">{s.seriesCode}</div>
                  </td>
                  <td>{s.productName}</td>
                  <td className="num">{s.termsVersion}</td>
                  <td>
                    <StatusPill status={s.status} />
                  </td>
                  <td className={s.inForce ? 'mono' : undefined} title={s.inForce?.termsManifestCid}>
                    {s.inForce ? middleTruncate(s.inForce.termsManifestCid) : 'Not yet approved'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {selected && <SeriesDetail key={selected} id={selected} session={session} products={catalog.data?.items ?? []} onChanged={series.reload} />}
    </>
  );
}

/** A BI Approver, never the maker, approves a Product, or rejects it with a reason. */
function ProductDecision({ product, session, onDecided }: { product: Product; session: Session; onDecided: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const decide = async (decision: 'approve' | 'reject', body?: object) => {
    setBusy(true);
    const result = await send('POST', `/v1/products/${product.id}/${decision}`, body, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    if (!result.problem) onDecided();
  };
  const reject = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void decide('reject', { reason: String(new FormData(event.currentTarget).get('reason')).trim() });
  };

  return (
    <form className="actions" onSubmit={reject}>
      <button type="button" className="quiet" disabled={busy} onClick={() => decide('approve')}>
        Approve
      </button>
      <input name="reason" aria-label={`Reason to reject ${product.name}`} placeholder="Reason to reject" autoComplete="off" maxLength={500} pattern=".*\S.*" required />
      <button type="submit" className="quiet" disabled={busy}>
        Reject
      </button>
      {problem && <ProblemNotice problem={problem} />}
    </form>
  );
}

/** A BI Operator submits a Product from a preset and an approved Contract Module; nothing is deployed (spec §2.2). */
function ProductForm({ session, onDone }: { session: Session; onDone: () => void }) {
  const [preset, setPreset] = useState<Product['preset']>('SRBI');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    const body = { name: String(form.get('name')).trim(), preset, contractModule: form.get('contractModule'), recordDateFreezeWindow: preset === 'SBN' && form.get('recordDateFreezeWindow') === 'on' };
    const result = await send('POST', '/v1/products', body, session.csrfToken);
    setBusy(false);
    if (result.problem) setProblem(result.problem);
    else onDone();
  };

  return (
    <form className="card form" onSubmit={submit}>
      <h2>New Product</h2>
      <label>
        Name
        <input name="name" required maxLength={100} placeholder="SBN Simulasi" autoComplete="off" />
      </label>
      <label>
        Preset
        <select name="preset" value={preset} onChange={(event) => setPreset(event.target.value as Product['preset'])}>
          {(Object.keys(presetNames) as Product['preset'][]).map((p) => (
            <option key={p} value={p}>
              {presetNames[p]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Contract Module
        <select name="contractModule" key={preset} required>
          {contractModules[preset].map((m) => (
            <option key={m.version} value={m.version}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <p className="helper">Only approved Contract Modules compatible with the preset are offered.</p>
      {preset === 'SBN' && (
        <>
          <label className="check">
            <input type="checkbox" name="recordDateFreezeWindow" /> Record Date freeze window
          </label>
          <p className="helper">Trades are refused from each Record Date Checkpoint to its coupon payment date. Off by default.</p>
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>
          Submit for approval
        </button>
        <button type="button" className="quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * The terms a BI Operator enters: a new Series' first terms version, or a change of terms as a new draft version. The
 * Product supplies everything else; its default Denomination applies when none is entered.
 */
function SeriesTermsForm({ session, products, series, onDone }: { session: Session; products: Product[]; series?: Series; onDone: (saved?: Series) => void }) {
  const [productId, setProductId] = useState(series?.productId ?? products[0]?.id ?? '');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const product = products.find((p) => p.id === productId);
  const fixed = product?.configuration.interestType === 'FIXED';
  const terms = series?.terms;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const denomination = text('denomination') ? nominalFromText(text('denomination')) : undefined;
    if (denomination === null) {
      setProblem({ title: 'Enter the Denomination in whole rupiah', status: 400 });
      return;
    }
    const input: SeriesTermsInput = {
      name: text('name'),
      tokenSymbol: text('tokenSymbol'),
      issueDate: text('issueDate'),
      maturityDate: text('maturityDate'),
      ...(denomination ? { denomination } : {}),
      ...(fixed ? { couponRate: text('couponRate'), firstCouponDate: text('firstCouponDate') } : {}),
    };
    setBusy(true);
    const result = series
      ? await send<Series>('POST', `/v1/series/${series.id}/terms`, { terms: input }, session.csrfToken)
      : await send<Series>('POST', '/v1/series', { productId, terms: input }, session.csrfToken);
    setBusy(false);
    if (result.problem) setProblem(result.problem);
    else onDone(result.data);
  };

  return (
    <form className="card form" onSubmit={submit}>
      <h2>{series ? `Change terms of ${series.terms.name}` : 'New Series'}</h2>
      {!series && (
        <label>
          Product
          <select name="productId" required value={productId} onChange={(event) => setProductId(event.target.value)}>
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Name
        <input name="name" required maxLength={100} defaultValue={terms?.name} autoComplete="off" />
      </label>
      <label>
        Token symbol
        <input name="tokenSymbol" required pattern="[A-Z0-9]{1,11}" defaultValue={terms?.tokenSymbol} autoComplete="off" />
      </label>
      <label>
        Issue date
        <input name="issueDate" type="date" required defaultValue={terms?.issueDate} />
      </label>
      <label>
        Maturity date
        <input name="maturityDate" type="date" required defaultValue={terms?.maturityDate} />
      </label>
      <label>
        Denomination (Rp)
        <input
          name="denomination"
          inputMode="numeric"
          autoComplete="off"
          defaultValue={terms ? formatNominal(terms.denomination).replace('Rp ', '') : undefined}
          placeholder={product ? formatNominal(product.configuration.defaultDenomination).replace('Rp ', '') : undefined}
        />
      </label>
      {fixed && (
        <>
          <label>
            Coupon rate (% per year)
            <input name="couponRate" required pattern="[0-9]{1,3}(\.[0-9]{1,6})?" inputMode="decimal" defaultValue={terms?.couponRate} autoComplete="off" />
          </label>
          <label>
            First coupon date
            <input name="firstCouponDate" type="date" required defaultValue={terms?.firstCouponDate} />
          </label>
        </>
      )}
      <p className="helper">{series ? 'The change becomes a new draft terms version; the version in force stays until it is approved.' : 'The Series starts as a draft; submit it for approval.'}</p>
      {problem && <ProblemNotice problem={problem} />}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !product}>
          Save draft
        </button>
        <button type="button" className="quiet" onClick={() => onDone()}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const seriesActionLabels: Record<Exclude<SeriesAction, 'change-terms'>, string> = {
  submit: 'Submit for approval',
  approve: 'Approve terms',
  'issuer-approve': "Give the Issuer's approval",
  reject: 'Reject',
};
const deploymentReaders = ['bi.operator', 'bi.approver', 'bi.supervisor'];

/** One Series: its latest terms version with the decisions this User may take, every version, and what is in force. */
function SeriesDetail({ id, session, products, onChanged }: { id: string; session: Session; products: Product[]; onChanged: () => void }) {
  const { data, problem, reload } = usePoll<Series>(`/v1/series/${id}`);
  const [changing, setChanging] = useState(false);
  const [actionProblem, setActionProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  if (problem) return <ProblemNotice problem={problem} />;
  if (!data) return <div className="skeleton" />;
  const latest = data.versions?.at(-1);
  const actions = latest ? seriesActions({ status: latest.status, makerId: latest.makerId, checkerId: latest.checkerId }, session.user) : [];

  const act = async (action: Exclude<SeriesAction, 'change-terms'>) => {
    setBusy(true);
    const result = await send<Series>('POST', `/v1/series/${id}/${action}`, undefined, session.csrfToken);
    setBusy(false);
    setActionProblem(result.problem);
    reload();
    onChanged();
  };
  const t = data.terms;

  return (
    <>
      <section className="card">
        <h2>{t.name}</h2>
        <dl className="facts">
          <dt>Series code</dt>
          <dd>{data.seriesCode}</dd>
          <dt>Product</dt>
          <dd>{data.productName}</dd>
          <dt>Terms version</dt>
          <dd>
            {data.termsVersion} <StatusPill status={data.status} />
          </dd>
          <dt>Token symbol</dt>
          <dd>{t.tokenSymbol}</dd>
          <dt>Denomination</dt>
          <dd>{formatNominal(t.denomination)}</dd>
          <dt>Issue date</dt>
          <dd>{formatDate(t.issueDate)}</dd>
          <dt>Maturity</dt>
          <dd>{formatDate(t.maturityDate)}</dd>
          {t.couponRate && (
            <>
              <dt>Coupon rate</dt>
              <dd>{t.couponRate}% per year</dd>
              <dt>First coupon date</dt>
              <dd>{t.firstCouponDate ? formatDate(t.firstCouponDate) : '—'}</dd>
            </>
          )}
        </dl>
        <div className="actions">
          {actions.map((action) =>
            action === 'change-terms' ? (
              !changing && (
                <button key={action} type="button" className="quiet" onClick={() => setChanging(true)}>
                  Change terms
                </button>
              )
            ) : (
              <button key={action} type="button" className="quiet" disabled={busy} onClick={() => act(action)}>
                {seriesActionLabels[action]}
              </button>
            ),
          )}
          {data.status === 'PENDING_ISSUER_APPROVAL' && actions.length === 0 && <span className="helper">Awaiting the Issuer Representative</span>}
          {data.status === 'PENDING_APPROVAL' && actions.length === 0 && <span className="helper">Awaiting a BI Approver</span>}
        </div>
        {actionProblem && <ProblemNotice problem={actionProblem} />}
        {data.versions && data.versions.length > 1 && (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Version</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">Prepared</th>
                <th scope="col" className="num">Decided</th>
                <th scope="col">Terms Manifest</th>
              </tr>
            </thead>
            <tbody>
              {data.versions.map((v) => (
                <tr key={v.termsVersion}>
                  <td className="num">{v.termsVersion}</td>
                  <td>
                    <StatusPill status={v.status} />
                  </td>
                  <td className="num">{businessTime.format(new Date(v.createdAt))}</td>
                  <td className="num">{v.decidedAt ? businessTime.format(new Date(v.decidedAt)) : '—'}</td>
                  <td className="mono" title={v.termsManifestCid ?? undefined}>
                    {v.termsManifestCid ? middleTruncate(v.termsManifestCid) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {changing && (
        <SeriesTermsForm
          session={session}
          products={products}
          series={data}
          onDone={() => {
            setChanging(false);
            reload();
            onChanged();
          }}
        />
      )}
      {data.inForce && <TermsInForce inForce={data.inForce} />}
      {session.user.roles.some((r) => deploymentReaders.includes(r)) && <SeriesDeployment series={data} session={session} />}
    </>
  );
}

interface DfabiManifest {
  product?: { name?: string };
  seriesCode?: string;
  termsVersion?: string;
  bdtCid?: string;
  businessCalendar?: string;
  extensionTerms?: { tokenSymbol?: string; ledgerScale?: number; recordDateOffsetBusinessDays?: number };
}

/** The Terms Manifest of the version in force, fetched by its CID from this Organization's IPFS node and verified against it. */
function TermsInForce({ inForce }: { inForce: NonNullable<Series['inForce']> }) {
  const { data, problem } = usePoll<DfabiManifest>(`/v1/terms-manifests/${inForce.termsManifestCid}`);
  return (
    <section className="card">
      <h2>Terms in force</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          <dt>Terms version</dt>
          <dd>{data.termsVersion}</dd>
          <dt>Product</dt>
          <dd>{data.product?.name ?? '—'}</dd>
          <dt>Series code</dt>
          <dd>{data.seriesCode}</dd>
          <dt>Token symbol</dt>
          <dd>{data.extensionTerms?.tokenSymbol ?? '—'}</dd>
          <dt>Ledger scale</dt>
          <dd>{data.extensionTerms?.ledgerScale ?? '—'}</dd>
          <dt>Record Date offset</dt>
          <dd>
            {data.extensionTerms?.recordDateOffsetBusinessDays === undefined
              ? '—'
              : `${data.extensionTerms.recordDateOffsetBusinessDays} business day${data.extensionTerms.recordDateOffsetBusinessDays === 1 ? '' : 's'} before`}
          </dd>
          <dt>Business Calendar</dt>
          <dd>{data.businessCalendar ?? '—'}</dd>
          <dt>BDT document CID</dt>
          <dd className="mono">{inForce.bdtCid}</dd>
          <dt>Terms Manifest CID</dt>
          <dd className="mono">{inForce.termsManifestCid}</dd>
          <dt>Documents</dt>
          <dd>
            <StatusPill status={data.bdtCid === inForce.bdtCid ? 'VERIFIED' : 'MISMATCH'} />
            <span className="helper"> {data.bdtCid === inForce.bdtCid ? 'The manifest references this BDT document' : 'The manifest references another BDT document'}</span>
          </dd>
        </dl>
      )}
    </section>
  );
}

/** The Series' Asset Instance under maker-checker and the deployment saga (spec §5.1), then its Tranche once active. */
function SeriesDeployment({ series, session }: { series: Series; session: Session }) {
  // ponytail: the first 100 Asset Instances; page through them if a sandbox ever holds more.
  const instances = usePoll<Page<AssetInstance>>('/v1/asset-instances?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const own = instances.data?.items.filter((i) => i.seriesId === series.id) ?? [];
  const latest = own.at(-1);

  const create = async () => {
    setBusy(true);
    const result = await send<AssetInstance>('POST', '/v1/asset-instances', { seriesId: series.id }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    instances.reload();
  };

  if (instances.problem) return <ProblemNotice problem={instances.problem} />;
  if (!instances.data) return <div className="skeleton" />;
  return (
    <>
      {!latest && (
        <section className="card">
          <h2>Asset Instance</h2>
          <Empty
            line="Not deployed"
            helper={series.inForce ? 'A BI Operator creates its Asset Instance; a BI Approver approves the deployment.' : 'A Series deploys once its terms are approved.'}
          />
        </section>
      )}
      {canDeploySeries(series, own, session.user) && (
        <div className="actions">
          <button type="button" className="quiet" disabled={busy} onClick={create}>
            Create Asset Instance
          </button>
          {problem && <ProblemNotice problem={problem} />}
        </div>
      )}
      {latest && <InstanceDetail key={latest.id} id={latest.id} session={session} nameOf={(id) => id} onChanged={instances.reload} />}
      {latest?.status === 'ACTIVE' && <TrancheCard series={series} instance={latest} session={session} />}
    </>
  );
}

/** The Tranche: a BI Operator proposes its cap, a different BI Approver approves it onto the Series' hook (spec §2.1, §6.2). */
function TrancheCard({ series, instance, session }: { series: Series; instance: AssetInstance; session: Session }) {
  const tranches = usePoll<Page<Tranche>>(`/v1/series/${series.id}/tranches?limit=100`);
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const items = tranches.data?.items.filter((t) => t.assetInstanceId === instance.id) ?? [];

  const propose = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cap = nominalFromText(String(new FormData(event.currentTarget).get('cap')));
    if (!cap) {
      setProblem({ title: 'Enter the cap in whole rupiah, a multiple of the Denomination', status: 400 });
      return;
    }
    setBusy(true);
    const result = await send('POST', `/v1/series/${series.id}/tranches`, { cap }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    tranches.reload();
  };
  const decide = async (id: string, decision: 'approve' | 'reject') => {
    setBusy(true);
    const result = await send('POST', `/v1/tranches/${id}/${decision}`, undefined, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    tranches.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Tranche</h2>
      {tranches.problem ? (
        <ProblemNotice problem={tranches.problem} />
      ) : !tranches.data ? (
        <div className="skeleton" />
      ) : (
        <>
          {items.length === 0 ? (
            <Empty line="No Tranche yet" helper="A BI Operator proposes the first Tranche with its cap; a BI Approver approves it." />
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Tranche Reference</th>
                  <th scope="col" className="num">Cap (Nominal)</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="visually-hidden">Decision</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((t) => (
                  <tr key={t.id}>
                    <td>{t.trancheReference}</td>
                    <td className="num">{formatNominal(t.cap)}</td>
                    <td>
                      <StatusPill status={t.status} />
                    </td>
                    <td className="num">
                      {decidesTranche(t, session.user) ? (
                        <>
                          <button type="button" className="quiet" disabled={busy} onClick={() => decide(t.id, 'reject')}>
                            Reject
                          </button>
                          <button type="button" className="quiet" disabled={busy} onClick={() => decide(t.id, 'approve')}>
                            Approve
                          </button>
                        </>
                      ) : (
                        t.status === 'PENDING_APPROVAL' && <span className="helper">Awaiting a BI Approver</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {canProposeTranche(instance.status, items, session.user) && (
            <form className="request-form" onSubmit={propose}>
              <label>
                Cap (Nominal, Rp)
                <input name="cap" inputMode="numeric" required autoComplete="off" placeholder={formatNominal(series.terms.denomination).replace('Rp ', '')} />
              </label>
              <p className="helper">A multiple of the Denomination, {formatNominal(series.terms.denomination)}.</p>
              <button type="submit" className="quiet" disabled={busy}>
                Propose Tranche
              </button>
            </form>
          )}
        </>
      )}
      {problem && <ProblemNotice problem={problem} />}
    </section>
  );
}
