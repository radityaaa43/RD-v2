import { useState, type FormEvent, type ReactNode } from 'react';
import { send, usePoll, type Organization, type Page, type Problem, type Product, type RtgsAccount, type RtgsEntry, type Session } from './api.ts';
import { formatRupiah } from './format.ts';

type View = 'dashboard' | 'products' | 'rtgs';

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

  return (
    <>
      <TopBar organization={organization}>
        <UserPill session={session.data} onSignedOut={session.reload} />
      </TopBar>
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          <NavRow label="Dashboard" active={view === 'dashboard'} onClick={() => setView('dashboard')} />
          {rtgsEnabled && (
            <>
              <p className="eyebrow">Rupiah Digital</p>
              <NavRow label="Mock RTGS" active={view === 'rtgs'} onClick={() => setView('rtgs')} />
            </>
          )}
          {productsEnabled && (
            <>
              <p className="eyebrow">DFABI</p>
              <NavRow label="Products & series" active={view === 'products'} onClick={() => setView('products')} />
            </>
          )}
        </nav>
        <main className="content">
          {view === 'products' && productsEnabled ? (
            <ProductsPage />
          ) : view === 'rtgs' && rtgsEnabled ? (
            <RtgsPage />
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
                  <th scope="col">Reference</th>
                  <th scope="col" className="num">Created</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td className="mono" title={p.id}>
                      {middleTruncate(p.id)}
                    </td>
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
    </>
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
