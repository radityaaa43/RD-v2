import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import {
  send,
  usePoll,
  type AssetInstance,
  type Conversion,
  type ConversionPause,
  type Instruction,
  type Organization,
  type Page,
  type Problem,
  type Product,
  type RdLimits,
  type RdPolicy,
  type RdPolicyVersion,
  type ReconciliationRun,
  type RegistryInstance,
  type RtgsAccount,
  type RtgsEntry,
  type Series,
  type SeriesTerms,
  type Session,
  type TermsManifest,
} from './api.ts';
import { formatRupiah, limitToRaw, rupiahToRaw } from './format.ts';
import { nextStep } from './conversion-steps.ts';

type View = 'dashboard' | 'conversions' | 'asset-instances' | 'products' | 'rtgs' | 'reconciliation' | 'policy';

const businessDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Jakarta' });

export function App() {
  const { data: organization, problem } = usePoll<Organization>('/v1/organization');
  // Polled, so a revoked User or an expired session falls back to sign-in.
  const session = usePoll<Session>('/v1/session');
  const [view, setView] = useState<View>('dashboard');

  if (!organization || (!session.data && !session.problem)) {
    return <main className="boot">{problem ? <ProblemNotice problem={problem} /> : <div className="skeleton" />}</main>;
  }
  if (!session.data) {
    return (
      <>
        <TopBar organization={organization} />
        <SignIn onSignedIn={session.reload} />
      </>
    );
  }
  // The menu follows what the backend reports; the backend still refuses disabled modules on its own.
  const productsEnabled = organization.modules.includes('product-series');
  const rtgsEnabled = organization.modules.includes('mock-rtgs');
  const policyEnabled = organization.modules.includes('rd-policy');

  return (
    <>
      <TopBar organization={organization}>
        <UserPill session={session.data} onSignedOut={session.reload} />
      </TopBar>
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          <NavRow label="Dashboard" active={view === 'dashboard'} onClick={() => setView('dashboard')} />
          <p className="eyebrow">Rupiah Digital</p>
          <NavRow label="Conversions" active={view === 'conversions'} onClick={() => setView('conversions')} />
          <NavRow label="Asset Instance" active={view === 'asset-instances'} onClick={() => setView('asset-instances')} />
          {rtgsEnabled && <NavRow label="Mock RTGS" active={view === 'rtgs'} onClick={() => setView('rtgs')} />}
          {productsEnabled && (
            <>
              <p className="eyebrow">DFABI</p>
              <NavRow label="Products & series" active={view === 'products'} onClick={() => setView('products')} />
            </>
          )}
          {organization.role === 'bi' && (
            <>
              <p className="eyebrow">Operations</p>
              <NavRow label="Reconciliation" active={view === 'reconciliation'} onClick={() => setView('reconciliation')} />
            </>
          )}
          {policyEnabled && (
            <>
              <p className="eyebrow">Governance</p>
              <NavRow label="Policies & limits" active={view === 'policy'} onClick={() => setView('policy')} />
            </>
          )}
        </nav>
        <main className="content">
          {view === 'conversions' ? (
            <ConversionsPage organization={organization} session={session.data} />
          ) : view === 'products' && productsEnabled ? (
            <ProductsPage />
          ) : view === 'asset-instances' ? (
            <AssetInstancesPage deploymentEnabled={productsEnabled} />
          ) : view === 'rtgs' && rtgsEnabled ? (
            <RtgsPage />
          ) : view === 'reconciliation' && organization.role === 'bi' ? (
            <ReconciliationPage session={session.data} />
          ) : view === 'policy' && policyEnabled ? (
            <PolicyPage session={session.data} />
          ) : (
            <DashboardPage organization={organization} />
          )}
        </main>
      </div>
    </>
  );
}

function TopBar({ organization, children }: { organization: Organization; children?: ReactNode }) {
  return (
    <header className="topbar">
      <OrganizationMark organization={organization} />
      <span className="topbar-name">{organization.name}</span>
      <span className="sandbox-tag">Sandbox</span>
      {children}
    </header>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    const result = await send<Session>('POST', '/v1/session', { username: form.get('username'), password: form.get('password') });
    setBusy(false);
    if (result.problem) setProblem(result.problem);
    else onSignedIn();
  };

  return (
    <main className="sign-in">
      <form className="card" onSubmit={submit}>
        <h1>Sign in</h1>
        <label>
          Username
          <input name="username" autoComplete="username" required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        {problem && <ProblemNotice problem={problem} />}
        <button type="submit" className="primary" disabled={busy}>
          Sign in
        </button>
      </form>
    </main>
  );
}

function UserPill({ session, onSignedOut }: { session: Session; onSignedOut: () => void }) {
  const { displayName, roleNames } = session.user;
  const [open, setOpen] = useState(false);
  const initials = displayName
    .split(/\s+/)
    .map((word) => word[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const signOut = async () => {
    await send('DELETE', '/v1/session', undefined, session.csrfToken);
    onSignedOut();
  };

  return (
    <div className="user-menu">
      <button type="button" className="user-pill" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
        <span className="avatar" aria-hidden="true">
          {initials}
        </span>
        <span>
          <span className="user-name">{displayName}</span>
          <span className="user-role">{roleNames.join(', ')}</span>
        </span>
        <span className="chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <button type="button" role="menuitem" className="quiet" onClick={signOut}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function OrganizationMark({ organization }: { organization: Organization }) {
  if (organization.role === 'bi') return <span className="mark mark-bi">BI</span>;
  return <span className={`mark mark-bank mark-${organization.id}`}>{bankMarkLetters[organization.id] ?? organization.name.at(-1)}</span>;
}

/** The letter on each bank's mark (DESIGN.md, Organization marks): BRI and BCA share their first letter. */
const bankMarkLetters: Record<string, string> = { bri: 'R', mandiri: 'M', bca: 'C' };

function NavRow({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" className="nav-row" aria-current={active ? 'page' : undefined} onClick={onClick}>
      {label}
    </button>
  );
}

function PageHeader({ crumb, title }: { crumb: string; title: string }) {
  return (
    <div className="page-header">
      <p className="crumb">{crumb}</p>
      <h1>{title}</h1>
    </div>
  );
}

function DashboardPage({ organization }: { organization: Organization }) {
  return (
    <>
      <PageHeader crumb="Dashboard" title="Overview" />
      <section className="card">
        <h2>This Organization</h2>
        <dl className="facts">
          <dt>Organization</dt>
          <dd>{organization.name}</dd>
          <dt>Identifier</dt>
          <dd className="mono">{organization.id}</dd>
          <dt>Role</dt>
          <dd>{organization.role === 'bi' ? 'BI' : 'Bank'}</dd>
        </dl>
      </section>
    </>
  );
}

function ProductsPage() {
  // Cursors of the pages before the current one; cursor pagination has no page numbers.
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const { data: page, problem } = usePoll<Page<Product>>(
    `/v1/products?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
  );

  return (
    <>
      <PageHeader crumb="DFABI" title="Products & series" />
      <section className="card" aria-live="polite">
        {problem ? (
          <ProblemNotice problem={problem} />
        ) : !page ? (
          <div className="skeleton" />
        ) : page.items.length === 0 && cursors.length === 0 ? (
          <div className="empty">
            <p>No Products yet</p>
            <p className="helper">Products created by BI appear here.</p>
          </div>
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col">Contract Module</th>
                  <th scope="col">Issuer</th>
                  <th scope="col" className="num">Created</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>{p.contractModuleName}</td>
                    <td>{p.configuration.issuer === 'BI' ? 'Bank Indonesia' : 'Government (simulated)'}</td>
                    <td className="num">{businessDate.format(new Date(p.createdAt))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="table-footer">
              <span>Showing {page.items.length}</span>
              <span>
                <button type="button" className="quiet" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
                  Previous
                </button>
                <button
                  type="button"
                  className="quiet"
                  disabled={!page.nextCursor}
                  onClick={() => page.nextCursor && setCursors([...cursors, page.nextCursor])}
                >
                  Next
                </button>
              </span>
            </div>
          </>
        )}
      </section>
      <SeriesTable />
    </>
  );
}

/** Series with their terms version in force and its pinned Terms Manifest (spec §2.5). */
function SeriesTable() {
  const { data: page, problem } = usePoll<Page<Series>>('/v1/series?limit=50');
  return (
    <section className="card" aria-live="polite">
      <h2>Series</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !page ? (
        <div className="skeleton" />
      ) : page.items.length === 0 ? (
        <div className="empty">
          <p>No Series yet</p>
          <p className="helper">A BI Operator prepares a Series under a Product; a BI Approver approves its terms.</p>
        </div>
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
            {page.items.map((s) => (
              <tr key={s.id}>
                <td>
                  {s.terms.name}
                  <div className="helper mono">{s.seriesCode}</div>
                </td>
                <td>{s.productName}</td>
                <td className="num">{s.termsVersion}</td>
                <td>
                  <StatusPill status={s.status} />
                </td>
                <td className="mono" title={s.inForce?.termsManifestCid}>
                  {s.inForce ? middleTruncate(s.inForce.termsManifestCid) : 'Not yet approved'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const bankNames: Record<string, string> = { bri: 'Bank BRI', mandiri: 'Bank Mandiri', bca: 'Bank BCA' };

/**
 * RD Issuance (spec §5.2). A bank: its RD balance, read from the ledger by its backend; a request form for the Bank
 * Operator; requests awaiting a Bank Approver; its conversions with BI's outcome. BI: the conversions banks asked for.
 */
function ConversionsPage({ organization, session }: { organization: Organization; session: Session }) {
  const isBank = organization.role === 'bank';
  const roles = session.user.roles;
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const conversions = usePoll<Page<Conversion>>(`/v1/conversions?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);

  return (
    <>
      <PageHeader crumb="Rupiah Digital" title="Conversions" />
      {isBank && <RdBalanceCard />}
      {isBank && roles.includes('bank.operator') && <IssuanceRequestCard session={session} />}
      {isBank && (roles.includes('bank.approver') || roles.includes('bank.operator')) && <PendingIssuancesCard session={session} />}
      {!isBank && (roles.includes('bi.approver') || roles.includes('bi.operator')) && <PendingCompensationsCard session={session} />}
      <section className="card" aria-live="polite">
        <h2>RD Issuance</h2>
        {conversions.problem ? (
          <ProblemNotice problem={conversions.problem} />
        ) : !conversions.data ? (
          <div className="skeleton" />
        ) : conversions.data.items.length === 0 && cursors.length === 0 ? (
          <div className="empty">
            <p>No conversions yet</p>
            <p className="helper">{isBank ? 'An approved RD Issuance request appears here.' : 'RD Issuance requests from banks appear here.'}</p>
          </div>
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col" className="num">Date</th>
                  {!isBank && <th scope="col">Bank</th>}
                  <th scope="col">Conversion Reference</th>
                  <th scope="col">Wallet</th>
                  <th scope="col" className="num">Amount</th>
                  <th scope="col">Status</th>
                  {!isBank && <th scope="col">Settlement Attempt</th>}
                  <th scope="col">Next step</th>
                </tr>
              </thead>
              <tbody>
                {conversions.data.items.map((c) => (
                  <tr key={c.id} title={c.failure ?? undefined}>
                    <td className="num">{businessDate.format(new Date(c.createdAt))}</td>
                    {!isBank && (
                      <td>
                        <span className={`mark mark-bank mark-${c.organizationId}`}>{bankMarkLetters[c.organizationId] ?? '?'}</span>{' '}
                        {bankNames[c.organizationId] ?? c.organizationId}
                      </td>
                    )}
                    <td className="mono" title={c.conversionReference ?? undefined}>
                      {c.conversionReference ? middleTruncate(c.conversionReference) : '—'}
                    </td>
                    <td className="mono">{c.wallet}</td>
                    <td className="num">{formatRupiah(c.amount)}</td>
                    <td>
                      <StatusPill status={c.status} /> {c.overdueAt && <StatusPill status="OVERDUE" />}
                    </td>
                    {!isBank && <td>{c.attempt ? <StatusPill status={c.attempt.status} /> : '—'}</td>}
                    <td>
                      {nextStep(c, organization.role)}{' '}
                      {roles.includes('bi.operator') && c.actions.length > 0 && <CompensationButton conversion={c} session={session} onDone={conversions.reload} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="table-footer">
              <span>Showing {conversions.data.items.length}</span>
              <span>
                <button type="button" className="quiet" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
                  Previous
                </button>
                <button
                  type="button"
                  className="quiet"
                  disabled={!conversions.data.nextCursor}
                  onClick={() => conversions.data?.nextCursor && setCursors([...cursors, conversions.data.nextCursor])}
                >
                  Next
                </button>
              </span>
            </div>
          </>
        )}
      </section>
    </>
  );
}

function RdBalanceCard() {
  const { data, problem } = usePoll<{ wallet: string; balance: string }>('/v1/rd/balance');
  return (
    <section className="kpi" aria-live="polite">
      <p className="kpi-label">RD balance</p>
      {problem ? <ProblemNotice problem={problem} /> : !data ? <div className="skeleton" /> : <p className="kpi-value">{formatRupiah(data.balance)}</p>}
      <p className="helper">RD Settlement Wallet, read from the ledger</p>
    </section>
  );
}

function IssuanceRequestCard({ session }: { session: Session }) {
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const amount = rupiahToRaw(String(new FormData(form).get('amount')));
    setSent(false);
    if (!amount) {
      setProblem({ title: 'Enter a positive amount in rupiah, at most two decimals', status: 400 });
      return;
    }
    setBusy(true);
    const result = await send('POST', '/v1/instructions', { operation: 'rd.issuance', payload: { amount } }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    if (!result.problem) {
      form.reset();
      setSent(true);
    }
  };

  return (
    <form className="card request-form" onSubmit={submit}>
      <h2>Request RD issuance</h2>
      <label>
        Amount (Rp)
        <input name="amount" inputMode="decimal" placeholder="100.000" autoComplete="off" required />
      </label>
      {problem && <ProblemNotice problem={problem} />}
      {sent && <p className="helper">Sent for approval by a Bank Approver.</p>}
      <button type="submit" className="primary" disabled={busy}>
        Request RD issuance
      </button>
    </form>
  );
}

/** RD Issuance requests awaiting a Bank Approver; nobody is offered Approve on their own request. */
function PendingIssuancesCard({ session }: { session: Session }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const pending = instructions.data?.items.filter((i) => i.operation === 'rd.issuance' && i.status === 'pending') ?? [];
  const canDecide = session.user.roles.includes('bank.approver');

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };

  if (!instructions.data && !instructions.problem) return null;
  return (
    <section className="card" aria-live="polite">
      <h2>Awaiting approval</h2>
      {instructions.problem ? (
        <ProblemNotice problem={instructions.problem} />
      ) : pending.length === 0 ? (
        <div className="empty">
          <p>Nothing awaiting approval</p>
          <p className="helper">RD Issuance requests wait here for a Bank Approver.</p>
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col" className="num">Amount</th>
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
                <td className="num">{i.payload.amount ? formatRupiah(i.payload.amount) : '—'}</td>
                <td className="num">
                  {canDecide && i.makerId !== session.user.id ? (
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

const scopeNames: Record<ReconciliationRun['findings'][number]['scope'], string> = {
  RD_SUPPLY: 'RD supply against Mock RTGS',
  RD_MIRROR: 'Hook mirror against Noto',
};
const triggerNames: Record<ReconciliationRun['trigger'], string> = { RESTART: 'Backend start', INTERVAL: 'Interval' };
const organizationNames: Record<string, string> = { bi: 'Bank Indonesia', ...bankNames };

/** RD supply reconciliation (spec §5.4, §9.5) and the conversion pause, BI only. */
function ReconciliationPage({ session }: { session: Session }) {
  const runs = usePoll<Page<ReconciliationRun>>('/v1/reconciliation/runs?limit=20');
  const findings = runs.data?.items.flatMap((r) => r.findings.map((f, i) => ({ ...f, key: `${r.id}/${i}`, at: r.startedAt }))) ?? [];

  return (
    <>
      <PageHeader crumb="Operations" title="Reconciliation" />
      <ConversionPauseCard session={session} />
      <section className="card" aria-live="polite">
        <h2>Findings</h2>
        {runs.problem ? (
          <ProblemNotice problem={runs.problem} />
        ) : !runs.data ? (
          <div className="skeleton" />
        ) : findings.length === 0 ? (
          <div className="empty">
            <p>No findings in the latest runs</p>
            <p className="helper">Differences between Mock RTGS, Noto and the hook mirror appear here with their class.</p>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Time</th>
                <th scope="col">Scope</th>
                <th scope="col">Organization</th>
                <th scope="col">Conversion Reference</th>
                <th scope="col">Class</th>
                <th scope="col">Incident</th>
              </tr>
            </thead>
            <tbody>
              {findings.map((f) => (
                <tr key={f.key}>
                  <td className="num">{businessTime.format(new Date(f.at))}</td>
                  <td>{scopeNames[f.scope]}</td>
                  <td>{organizationNames[f.organizationId] ?? f.organizationId}</td>
                  <td className="mono" title={f.subject ?? undefined}>
                    {f.subject ? middleTruncate(f.subject) : '—'}
                  </td>
                  <td>
                    <StatusPill status={f.class} />
                  </td>
                  <td className="mono" title={f.incidentId ?? undefined}>
                    {f.incidentId ? middleTruncate(f.incidentId) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="card" aria-live="polite">
        <h2>Runs</h2>
        {runs.problem ? (
          <ProblemNotice problem={runs.problem} />
        ) : !runs.data ? (
          <div className="skeleton" />
        ) : runs.data.items.length === 0 ? (
          <div className="empty">
            <p>No runs yet</p>
            <p className="helper">Reconciliation runs when the backend starts and then on its interval.</p>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Time</th>
                <th scope="col">Trigger</th>
                <th scope="col" className="num">Checkpoint</th>
                <th scope="col" className="num">Mock RTGS (T)</th>
                <th scope="col" className="num">Noto supply (S)</th>
                <th scope="col" className="num">Awaiting mint (I_p)</th>
                <th scope="col" className="num">Awaiting credit (R_p)</th>
                <th scope="col" className="num">Findings</th>
              </tr>
            </thead>
            <tbody>
              {runs.data.items.map((r) => (
                <tr key={r.id} title={r.failure ?? undefined}>
                  <td className="num">{businessTime.format(new Date(r.startedAt))}</td>
                  <td>{triggerNames[r.trigger]}</td>
                  <td className="num">{r.checkpointBlock ?? '—'}</td>
                  <td className="num">{r.t ? formatRupiah(r.t) : '—'}</td>
                  <td className="num">{r.s ? formatRupiah(r.s) : '—'}</td>
                  <td className="num">{r.iP ? formatRupiah(r.iP) : '—'}</td>
                  <td className="num">{r.rP ? formatRupiah(r.rP) : '—'}</td>
                  <td className="num">{r.failure ? <StatusPill status="UNKNOWN" /> : r.findings.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

/**
 * The conversion pause: a BI Policy Administrator sets it or asks to lift it; a lift waits for a BI Approver, who is
 * never offered Approve on their own request.
 */
function ConversionPauseCard({ session }: { session: Session }) {
  const pause = usePoll<ConversionPause>('/v1/rd/conversion-pause');
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const roles = session.user.roles;
  const lifts = instructions.data?.items.filter((i) => i.operation === 'rd.conversion-pause.lift' && i.status === 'pending') ?? [];

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const reason = String(new FormData(form).get('reason')).trim();
    setBusy(true);
    const result = pause.data?.paused
      ? await send('POST', '/v1/instructions', { operation: 'rd.conversion-pause.lift', payload: { reason } }, session.csrfToken)
      : await send('POST', '/v1/rd/conversion-pause', { reason }, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    if (!result.problem) form.reset();
    pause.reload();
    instructions.reload();
  };
  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    pause.reload();
    instructions.reload();
  };

  return (
    <section className="card" aria-live="polite">
      <h2>Conversion pause</h2>
      {pause.problem ? (
        <ProblemNotice problem={pause.problem} />
      ) : !pause.data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          <dt>RD Issuance and RD Redemption</dt>
          <dd>{pause.data.paused ? 'Paused; transfers continue' : 'Open'}</dd>
          {pause.data.reason && (
            <>
              <dt>{pause.data.paused ? 'Reason' : 'Lifted because'}</dt>
              <dd>{pause.data.reason}</dd>
            </>
          )}
          {pause.data.changedAt && (
            <>
              <dt>Since</dt>
              <dd>{businessTime.format(new Date(pause.data.changedAt))}</dd>
            </>
          )}
          {pause.data.incidentId && (
            <>
              <dt>Incident</dt>
              <dd className="mono">{pause.data.incidentId}</dd>
            </>
          )}
          {!pause.data.appliedOnLedger && (
            <>
              <dt>Ledger</dt>
              <dd>Not yet on the RD core hook{pause.data.failure ? `: ${pause.data.failure}` : ''}</dd>
            </>
          )}
        </dl>
      )}
      {pause.data && roles.includes('bi.policy-admin') && (pause.data.paused ? lifts.length === 0 : true) && (
        <form className="request-form" onSubmit={submit}>
          <label>
            Reason
            <input name="reason" autoComplete="off" maxLength={500} required />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {pause.data.paused ? 'Request lift' : 'Pause RD conversions'}
          </button>
          {pause.data.paused && <p className="helper">A BI Approver must approve the lift.</p>}
        </form>
      )}
      {lifts.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Lift reason</th>
              <th scope="col">
                <span className="visually-hidden">Decision</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lifts.map((i) => (
              <tr key={i.id}>
                <td className="num">{businessTime.format(new Date(i.createdAt))}</td>
                <td>{i.payload.reason}</td>
                <td className="num">
                  {roles.includes('bi.approver') && i.makerId !== session.user.id ? (
                    <>
                      <button type="button" className="quiet" onClick={() => decide(i.id, 'reject')}>
                        Reject
                      </button>
                      <button type="button" className="quiet" onClick={() => decide(i.id, 'approve')}>
                        Approve
                      </button>
                    </>
                  ) : (
                    <span className="helper">Awaiting a BI Approver</span>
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

const compensations = {
  'request-void': { operation: 'rd.issuance.void', label: 'Request void' },
  'request-reversal': { operation: 'rd.issuance.reversal', label: 'Request reversal' },
} as const;

/** A BI Operator asks for the next void-before-compensate step; a BI Approver approves it below (spec §5.2). */
function CompensationButton({ conversion, session, onDone }: { conversion: Conversion; session: Session; onDone: () => void }) {
  const [problem, setProblem] = useState<Problem>();
  const { operation, label } = compensations[conversion.actions[0]!];
  const ask = async () => {
    const result = await send('POST', '/v1/instructions', { operation, payload: { conversionId: conversion.id } }, session.csrfToken);
    setProblem(result.problem);
    onDone();
  };
  return (
    <>
      <button type="button" className="quiet" onClick={ask}>
        {label}
      </button>
      {problem && <ProblemNotice problem={problem} />}
    </>
  );
}

const compensationNames: Record<string, string> = { 'rd.issuance.void': 'Void', 'rd.issuance.reversal': 'Reversal' };

/** Void and reversal requests awaiting a BI Approver; nobody is offered Approve on their own request. */
function PendingCompensationsCard({ session }: { session: Session }) {
  const instructions = usePoll<Page<Instruction>>('/v1/instructions?limit=100');
  const [problem, setProblem] = useState<Problem>();
  const pending = instructions.data?.items.filter((i) => i.operation in compensationNames && i.status === 'pending') ?? [];
  const canDecide = session.user.roles.includes('bi.approver');

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    const result = await send('POST', `/v1/instructions/${id}/${decision}`, undefined, session.csrfToken);
    setProblem(result.problem);
    instructions.reload();
  };

  if (!instructions.data && !instructions.problem) return null;
  return (
    <section className="card" aria-live="polite">
      <h2>Compensation awaiting approval</h2>
      {instructions.problem ? (
        <ProblemNotice problem={instructions.problem} />
      ) : pending.length === 0 ? (
        <div className="empty">
          <p>Nothing awaiting approval</p>
          <p className="helper">A void, and then a reversal, each wait here for a BI Approver.</p>
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Requested</th>
              <th scope="col">Step</th>
              <th scope="col">Conversion</th>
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
                <td>{compensationNames[i.operation]}</td>
                <td className="mono" title={i.payload.conversionId}>
                  {i.payload.conversionId ? middleTruncate(i.payload.conversionId) : '—'}
                </td>
                <td className="num">
                  {canDecide && i.makerId !== session.user.id ? (
                    <>
                      <button type="button" className="quiet" onClick={() => decide(i.id, 'reject')}>
                        Reject
                      </button>
                      <button type="button" className="quiet" onClick={() => decide(i.id, 'approve')}>
                        Approve
                      </button>
                    </>
                  ) : (
                    <span className="helper">Awaiting a BI Approver</span>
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

const accountKinds: Record<RtgsAccount['kind'], string> = {
  giro: 'Giro Account',
  'rd-technical': 'RD technical account',
  government: 'Government',
  'monetary-operations': 'Monetary operations',
};

const entryTypes: Record<RtgsEntry['type'], string> = { debit: 'Debit', credit: 'Credit', reversal: 'Reversal' };

/** Mock RTGS account balances and entries, BI only (spec §3.5); BI's backend reads them through its Mock RTGS adapter. */
function RtgsPage() {
  const accounts = usePoll<RtgsAccount[]>('/v1/rtgs/accounts');
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const entries = usePoll<Page<RtgsEntry>>(`/v1/rtgs/entries?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  const nameOf = (id: string) => accounts.data?.find((a) => a.id === id)?.name ?? id;

  return (
    <>
      <PageHeader crumb="Rupiah Digital" title="Mock RTGS" />
      <section className="card" aria-live="polite">
        <h2>Accounts</h2>
        {accounts.problem ? (
          <ProblemNotice problem={accounts.problem} />
        ) : !accounts.data ? (
          <div className="skeleton" />
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col">Kind</th>
                <th scope="col" className="num">Balance</th>
              </tr>
            </thead>
            <tbody>
              {accounts.data.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td>{accountKinds[a.kind]}</td>
                  <td className="num">{formatRupiah(a.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="card" aria-live="polite">
        <h2>Entries</h2>
        {entries.problem ? (
          <ProblemNotice problem={entries.problem} />
        ) : !entries.data ? (
          <div className="skeleton" />
        ) : entries.data.items.length === 0 && cursors.length === 0 ? (
          <div className="empty">
            <p>No entries yet</p>
            <p className="helper">Debits, credits and reversals keyed by a Conversion Reference appear here.</p>
          </div>
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th scope="col" className="num">Date</th>
                  <th scope="col" className="num">Time</th>
                  <th scope="col">Account</th>
                  <th scope="col">Conversion Reference</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="num">Amount</th>
                  <th scope="col" className="num">Balance after</th>
                </tr>
              </thead>
              <tbody>
                {entries.data.items.map((e) => (
                  <tr key={e.id}>
                    <td className="num">{businessDate.format(new Date(e.at))}</td>
                    <td className="num">{time.format(new Date(e.at))}</td>
                    <td>{nameOf(e.account)}</td>
                    <td className="mono" title={e.reference}>
                      {middleTruncate(e.reference)}
                    </td>
                    <td>{entryTypes[e.type]}</td>
                    <td className="num">{formatRupiah(e.amount)}</td>
                    <td className="num">{formatRupiah(e.balanceAfter)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="table-footer">
              <span>Showing {entries.data.items.length}</span>
              <span>
                <button type="button" className="quiet" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
                  Previous
                </button>
                <button
                  type="button"
                  className="quiet"
                  disabled={!entries.data.nextCursor}
                  onClick={() => entries.data?.nextCursor && setCursors([...cursors, entries.data.nextCursor])}
                >
                  Next
                </button>
              </span>
            </div>
          </>
        )}
      </section>
    </>
  );
}

/** One row of the Asset Instance table, from BI's deployment saga or from this backend's registry listener. */
interface InstanceRow {
  key: string;
  seriesCode: string;
  instanceId: string;
  status: string;
  termsManifestCid: string | null;
  failure: string | null;
  tradingCutoff?: string | null;
  maturityDate?: string | null;
}

/**
 * Asset Instances with their status and Terms Manifest. BI sees its deployments (spec §5.1); every Organization sees
 * what its backend discovered from AssetRegistry, so a bank needs no address entered by hand.
 */
function AssetInstancesPage({ deploymentEnabled }: { deploymentEnabled: boolean }) {
  const [selected, setSelected] = useState<InstanceRow>();
  return (
    <>
      <PageHeader crumb="Rupiah Digital" title="Asset Instance" />
      {deploymentEnabled ? <DeploymentsTable selected={selected} onSelect={setSelected} /> : <RegistryTable selected={selected} onSelect={setSelected} />}
      {selected && deploymentEnabled && <DeploymentSteps id={selected.key} />}
      {selected?.termsManifestCid && selected.seriesCode === 'RD' && <TermsManifestCard cid={selected.termsManifestCid} />}
      {selected?.termsManifestCid && selected.seriesCode !== 'RD' && <SeriesTermsCard row={selected} />}
    </>
  );
}

type Selection = { selected?: InstanceRow; onSelect: (row: InstanceRow) => void };

function DeploymentsTable(selection: Selection) {
  const { data, problem } = usePoll<Page<AssetInstance>>('/v1/asset-instances?limit=50');
  const rows = data?.items.map((i) => ({ key: i.id, seriesCode: i.seriesCode, instanceId: i.instanceId, status: i.status, termsManifestCid: i.termsManifestCid, failure: i.failure }));
  return <InstanceTable rows={rows} problem={problem} empty="No Asset Instance yet" helper="A BI Operator creates the Asset Instance of RD or of an approved Series; a BI Approver approves its deployment." {...selection} />;
}

function RegistryTable(selection: Selection) {
  const { data, problem } = usePoll<Page<RegistryInstance>>('/v1/asset-registry?limit=50');
  const rows = data?.items.map((i) => ({
    key: i.instanceId,
    seriesCode: i.seriesCode,
    instanceId: i.instanceId,
    status: i.status,
    termsManifestCid: i.termsManifestCid,
    failure: null,
    tradingCutoff: i.tradingCutoff,
    maturityDate: i.maturityDate,
  }));
  return <InstanceTable rows={rows} problem={problem} empty="No Asset Instance discovered yet" helper="Asset Instances appear here once BI registers them in AssetRegistry." {...selection} />;
}

function InstanceTable({ rows, problem, empty, helper, selected, onSelect }: Selection & { rows?: InstanceRow[]; problem?: Problem; empty: string; helper: string }) {
  return (
    <section className="card" aria-live="polite">
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !rows ? (
        <div className="skeleton" />
      ) : rows.length === 0 ? (
        <div className="empty">
          <p>{empty}</p>
          <p className="helper">{helper}</p>
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col">Asset Instance</th>
              <th scope="col">Terms Manifest</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.key}
                className="selectable"
                aria-selected={selected?.key === row.key}
                tabIndex={0}
                onClick={() => onSelect(row)}
                onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onSelect(row)}
              >
                <td>{row.seriesCode}</td>
                <td className="mono" title={row.instanceId}>
                  {middleTruncate(row.instanceId)}
                </td>
                <td className="mono" title={row.termsManifestCid ?? undefined}>
                  {row.termsManifestCid ? middleTruncate(row.termsManifestCid) : '—'}
                </td>
                <td>
                  <StatusPill status={row.status} />
                  {row.failure && <span className="helper"> Stopped at {row.failure.split(':')[0]}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const limitNames: [keyof RdLimits, string][] = [
  ['totalCirculation', 'Total circulation'],
  ['perIssuance', 'Per RD Issuance'],
  ['perRedemption', 'Per RD Redemption'],
  ['perTransfer', 'Per transfer'],
  ['maximumBalance', 'Maximum balance'],
  ['minimumBalance', 'Minimum balance'],
];

/** The Wallets that hold RD, by Organization (GLOSSARY.md): the ones a BI Policy Administrator may freeze. */
const rdWallets = [
  { organizationId: 'bri', wallet: 'bri.rd.settlement', name: 'Bank BRI · RD Settlement Wallet' },
  { organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', name: 'Bank Mandiri · RD Settlement Wallet' },
  { organizationId: 'bca', wallet: 'bca.rd.settlement', name: 'Bank BCA · RD Settlement Wallet' },
  { organizationId: 'bi', wallet: 'bi.rd.treasury', name: 'Bank Indonesia · Treasury Wallet' },
];
const walletName = (w: { organizationId: string; wallet: string }) =>
  rdWallets.find((r) => r.organizationId === w.organizationId && r.wallet === w.wallet)?.name ?? `${bankNames[w.organizationId] ?? w.organizationId} · ${w.wallet}`;
const formatLimit = (raw: string) => (raw === '0' ? 'Not active' : formatRupiah(raw));

/** One policy change in words, for the history. */
function describeChange(change: RdPolicyVersion['change']) {
  switch (change.change) {
    case 'initialize':
      return 'Policy initialized at deployment';
    case 'limits':
      return 'Garuda limits changed';
    case 'pause':
      return change.paused ? 'RD paused' : 'RD pause lifted';
    case 'market':
      return change.open ? 'Market opened' : 'Market closed';
    case 'freeze':
      return `${walletName(change as { organizationId: string; wallet: string })} ${change.frozen ? 'frozen' : 'unfrozen'}`;
    default:
      return change.change;
  }
}

/** RD policy (spec §6.2 to §6.4): the BI Policy Administrator changes it without redeploy; BI Supervisor reads it. */
function PolicyPage({ session }: { session: Session }) {
  const policy = usePoll<RdPolicy>('/v1/rd/policy');
  const canChange = session.user.roles.includes('bi.policy-admin');
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [historyReloads, setHistoryReloads] = useState(0);

  const change = async (body: object) => {
    setBusy(true);
    const result = await send('POST', '/v1/rd/policy/changes', body, session.csrfToken);
    setBusy(false);
    setProblem(result.problem);
    policy.reload();
    setHistoryReloads((n) => n + 1);
    return !result.problem;
  };

  return (
    <>
      <PageHeader crumb="Governance" title="Policies & limits" />
      {policy.problem ? (
        <section className="card">
          <ProblemNotice problem={policy.problem} />
        </section>
      ) : !policy.data ? (
        <section className="card">
          <div className="skeleton" />
        </section>
      ) : (
        <>
          <section className="card" aria-live="polite">
            <h2>Garuda limits</h2>
            <p className="helper">
              Policy version {policy.data.policyVersion}
              {policy.data.pending ? ' · a change awaits ledger confirmation' : ''}
            </p>
            <dl className="facts">
              {limitNames.map(([key, name]) => (
                <Fragment key={key}>
                  <dt>{name}</dt>
                  <dd className="tabular">{formatLimit(policy.data!.limits[key])}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
          {canChange && <LimitsForm key={policy.data.policyVersion} limits={policy.data.limits} busy={busy} onChange={change} onInvalid={setProblem} />}
          <section className="card" aria-live="polite">
            <h2>Controls</h2>
            <dl className="facts">
              <dt>RD</dt>
              <dd>
                <span className={`status status-${policy.data.paused ? 'danger' : 'success'}`}>{policy.data.paused ? 'Paused' : 'Running'}</span>
                {canChange && (
                  <button type="button" className="quiet" disabled={busy} onClick={() => change({ change: 'pause', paused: !policy.data!.paused })}>
                    {policy.data.paused ? 'Lift the pause' : 'Pause RD'}
                  </button>
                )}
              </dd>
              <dt>Market status</dt>
              <dd>
                <span className={`status status-${policy.data.marketOpen ? 'success' : 'neutral'}`}>{policy.data.marketOpen ? 'Open' : 'Closed'}</span>
                {canChange && (
                  <button type="button" className="quiet" disabled={busy} onClick={() => change({ change: 'market', open: !policy.data!.marketOpen })}>
                    {policy.data.marketOpen ? 'Close the market' : 'Open the market'}
                  </button>
                )}
              </dd>
              <dt>Frozen Wallets</dt>
              <dd>
                {policy.data.frozenWallets.length === 0
                  ? 'None'
                  : policy.data.frozenWallets.map((w) => (
                      <p key={`${w.organizationId}/${w.wallet}`} className="line">
                        {walletName(w)}
                        {canChange && (
                          <button type="button" className="quiet" disabled={busy} onClick={() => change({ change: 'freeze', ...w, frozen: false })}>
                            Unfreeze
                          </button>
                        )}
                      </p>
                    ))}
              </dd>
            </dl>
            <p className="helper">Pause, market close and freeze block new operations only; cancellation and the return of locked RD stay available.</p>
            {canChange && <FreezeForm busy={busy} onChange={change} frozen={policy.data.frozenWallets} />}
            {problem && <ProblemNotice problem={problem} />}
          </section>
          <PolicyHistory key={historyReloads} />
        </>
      )}
    </>
  );
}

function LimitsForm({
  limits,
  busy,
  onChange,
  onInvalid,
}: {
  limits: RdLimits;
  busy: boolean;
  onChange: (body: object) => Promise<boolean>;
  onInvalid: (problem: Problem) => void;
}) {
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next: Partial<RdLimits> = {};
    for (const [key, name] of limitNames) {
      const raw = limitToRaw(String(form.get(key)));
      if (!raw) return onInvalid({ title: `${name}: enter an amount in rupiah, at most two decimals, or leave it empty`, status: 400 });
      next[key] = raw;
    }
    await onChange({ change: 'limits', limits: next });
  };

  return (
    <form className="card request-form" onSubmit={submit}>
      <h2>Change limits</h2>
      <p className="helper">Leave a limit empty to make it not active. A change applies to the next operation, as the next policy version.</p>
      {limitNames.map(([key, name]) => (
        <label key={key}>
          {name} (Rp)
          <input name={key} inputMode="decimal" autoComplete="off" defaultValue={limits[key] === '0' ? '' : formatRupiah(limits[key]).replace('Rp ', '')} />
        </label>
      ))}
      <button type="submit" className="primary" disabled={busy}>
        Change limits
      </button>
    </form>
  );
}

function FreezeForm({ busy, onChange, frozen }: { busy: boolean; onChange: (body: object) => Promise<boolean>; frozen: RdPolicy['frozenWallets'] }) {
  const open = rdWallets.filter((w) => !frozen.some((f) => f.organizationId === w.organizationId && f.wallet === w.wallet));
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const chosen = rdWallets[Number(new FormData(event.currentTarget).get('wallet'))];
    if (chosen) await onChange({ change: 'freeze', organizationId: chosen.organizationId, wallet: chosen.wallet, frozen: true });
  };
  if (open.length === 0) return null;
  return (
    <form className="request-form freeze-form" onSubmit={submit}>
      <label>
        Wallet to freeze
        <select name="wallet">
          {open.map((w) => (
            <option key={w.wallet} value={rdWallets.indexOf(w)}>
              {w.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="quiet" disabled={busy}>
        Freeze Wallet
      </button>
    </form>
  );
}

function PolicyHistory() {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const versions = usePoll<Page<RdPolicyVersion>>(`/v1/rd/policy/versions?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  return (
    <section className="card" aria-live="polite">
      <h2>Policy history</h2>
      {versions.problem ? (
        <ProblemNotice problem={versions.problem} />
      ) : !versions.data ? (
        <div className="skeleton" />
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">Version</th>
                <th scope="col" className="num">Changed</th>
                <th scope="col">Change</th>
                <th scope="col">Changed by</th>
              </tr>
            </thead>
            <tbody>
              {versions.data.items.map((v) => (
                <tr key={v.version}>
                  <td className="num">{v.version}</td>
                  <td className="num">{businessTime.format(new Date(v.createdAt))}</td>
                  <td>{describeChange(v.change)}</td>
                  <td>{v.changedByName ?? 'Deployment'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="table-footer">
            <span>Showing {versions.data.items.length}</span>
            <span>
              <button type="button" className="quiet" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
                Previous
              </button>
              <button
                type="button"
                className="quiet"
                disabled={!versions.data.nextCursor}
                onClick={() => versions.data?.nextCursor && setCursors([...cursors, versions.data.nextCursor])}
              >
                Next
              </button>
            </span>
          </div>
        </>
      )}
    </section>
  );
}

const statusTone: Record<string, string> = {
  ACTIVE: 'success',
  ISSUED: 'success',
  REJECTED: 'danger',
  SETTLED: 'success',
  FAILED: 'danger',
  OVERDUE: 'pending',
  UNKNOWN: 'neutral',
  CANCELLED: 'neutral',
  VOIDED: 'neutral',
  COMPENSATED: 'neutral',
  DRAFT: 'neutral',
  APPROVED: 'success',
  ABANDONED: 'neutral',
  RETIRED: 'neutral',
  COMPROMISED: 'danger',
  VERIFIED: 'success',
  UNVERIFIED: 'danger',
  EXPECTED: 'success',
  MISMATCH: 'danger',
};

/** The backend's own status value, as dot and word (DESIGN.md §4, Status pills). */
function StatusPill({ status }: { status: string }) {
  return <span className={`status status-${statusTone[status] ?? 'pending'}`}>{status.replaceAll('_', ' ')}</span>;
}

function DeploymentSteps({ id }: { id: string }) {
  const { data, problem } = usePoll<AssetInstance>(`/v1/asset-instances/${id}`);
  return (
    <section className="card">
      <h2>Deployment</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col" className="num">Step</th>
              <th scope="col">Action</th>
              <th scope="col">Transaction</th>
              <th scope="col">Contract</th>
              <th scope="col" className="num">Completed</th>
            </tr>
          </thead>
          <tbody>
            {data.steps?.map((s) => (
              <tr key={s.step}>
                <td className="num">{s.position}</td>
                <td>{stepNames[s.step] ?? s.step}</td>
                <td className="mono" title={s.transactionId ?? undefined}>
                  {s.transactionId ? middleTruncate(s.transactionId) : '—'}
                </td>
                <td className="mono" title={s.contractAddress ?? undefined}>
                  {s.contractAddress ? middleTruncate(s.contractAddress) : '—'}
                </td>
                <td className="num">{businessTime.format(new Date(s.completedAt))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const stepNames: Record<string, string> = {
  'pin-terms-manifest': 'Pin the Terms Manifest',
  'resolve-signing-identities': 'Resolve Signing Identities',
  'create-hook-group': 'Create the hook group',
  'verify-terms-documents': 'Verify the BDT document and Terms Manifest',
  'deploy-module': 'Deploy the Contract Module',
  'deploy-core-hook': 'Deploy the core hook',
  'bind-module': 'Bind the Contract Module to the hook',
  'deploy-noto': 'Deploy Noto',
  'verify-noto': 'Verify Noto',
  'bind-noto': 'Bind Noto to the hook',
  'initialize-policy': 'Initialize policy',
  'register-instance': 'Register in AssetRegistry',
  'set-registry-metadata': 'Set the registry metadata',
  activate: 'Activate',
};

const businessTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });

/** The Terms Manifest by CID, as this Organization's backend fetched it from its own IPFS node and verified it. */
function TermsManifestCard({ cid }: { cid: string }) {
  const { data, problem } = usePoll<TermsManifest>(`/v1/terms-manifests/${cid}`);
  return (
    <section className="card">
      <h2>Terms Manifest</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          <dt>Token name</dt>
          <dd>{data.rdAttributes.tokenName}</dd>
          <dt>Symbol</dt>
          <dd>{data.rdAttributes.symbol}</dd>
          <dt>Currency</dt>
          <dd>{data.rdAttributes.currency}</dd>
          <dt>Ledger scale</dt>
          <dd>{data.rdAttributes.ledgerScale}</dd>
          <dt>Mock RTGS conversion account</dt>
          <dd className="mono">{data.rdAttributes.mockRtgsConversionAccount}</dd>
          <dt>Business Calendar</dt>
          <dd className="mono">{data.businessCalendar}</dd>
          <dt>Terms version</dt>
          <dd>{data.termsVersion}</dd>
          <dt>CID</dt>
          <dd className="mono">{cid}</dd>
        </dl>
      )}
    </section>
  );
}

/**
 * A Series' terms in force, fetched by this Organization's backend from its own IPFS node by the registry CID and checked
 * against the CIDs, the BDT XSDs and the registry; trading cutoff and Maturity from the registry, where discovered.
 */
function SeriesTermsCard({ row }: { row: InstanceRow }) {
  const { data, problem } = usePoll<SeriesTerms>(`/v1/asset-registry/${row.instanceId}/terms`);
  return (
    <section className="card">
      <h2>Series terms</h2>
      {problem ? (
        <ProblemNotice problem={problem} />
      ) : !data ? (
        <div className="skeleton" />
      ) : (
        <dl className="facts">
          <dt>Series</dt>
          <dd>{data.seriesCode}</dd>
          <dt>Token symbol</dt>
          <dd>{data.manifest.extensionTerms?.tokenSymbol ?? '—'}</dd>
          <dt>Terms version</dt>
          <dd>{data.termsVersion}</dd>
          {row.tradingCutoff && (
            <>
              <dt>Trading cutoff</dt>
              <dd>{businessTime.format(new Date(row.tradingCutoff))}</dd>
            </>
          )}
          {row.maturityDate && (
            <>
              <dt>Maturity</dt>
              <dd>{businessDate.format(new Date(row.maturityDate))}</dd>
            </>
          )}
          <dt>Documents</dt>
          <dd>
            <StatusPill status={data.verified ? 'VERIFIED' : 'UNVERIFIED'} />
            {data.problems.length > 0 && <span className="helper"> {data.problems.join('; ')}</span>}
          </dd>
          <dt>BDT document CID</dt>
          <dd className="mono">{data.bdtCid ?? '—'}</dd>
          <dt>Terms Manifest CID</dt>
          <dd className="mono">{data.termsManifestCid}</dd>
        </dl>
      )}
    </section>
  );
}

/** A reference shown as its start and end, the full value in the tooltip (DESIGN.md §4, Tables). */
function middleTruncate(reference: string) {
  return reference.length > 14 ? `${reference.slice(0, 8)}…${reference.slice(-4)}` : reference;
}

function ProblemNotice({ problem }: { problem: Problem }) {
  return (
    <div className="problem" role="alert">
      <p className="problem-title">{problem.title}</p>
      {problem.detail && <p>{problem.detail}</p>}
      {problem.correlationId && <p className="mono">{problem.correlationId}</p>}
    </div>
  );
}
