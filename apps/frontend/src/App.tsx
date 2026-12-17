import { useState } from 'react';
import { usePoll, type Organization, type Page, type Problem, type Product } from './api.ts';

type View = 'dashboard' | 'products';

const businessDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });

export function App() {
  const { data: organization, problem } = usePoll<Organization>('/v1/organization');
  const [view, setView] = useState<View>('dashboard');

  if (!organization) {
    return <main className="boot">{problem ? <ProblemNotice problem={problem} /> : <div className="skeleton" />}</main>;
  }
  // The menu follows what the backend reports; the backend still refuses disabled modules on its own.
  const productsEnabled = organization.modules.includes('product-series');

  return (
    <>
      <header className="topbar">
        <OrganizationMark organization={organization} />
        <span className="topbar-name">{organization.name}</span>
        <span className="sandbox-tag">Sandbox</span>
      </header>
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          <NavRow label="Dashboard" active={view === 'dashboard'} onClick={() => setView('dashboard')} />
          {productsEnabled && (
            <>
              <p className="eyebrow">DFABI</p>
              <NavRow label="Products & series" active={view === 'products'} onClick={() => setView('products')} />
            </>
          )}
        </nav>
        <main className="content">
          {view === 'products' && productsEnabled ? <ProductsPage /> : <DashboardPage organization={organization} />}
        </main>
      </div>
    </>
  );
}

function OrganizationMark({ organization }: { organization: Organization }) {
  if (organization.role === 'bi') return <span className="mark mark-bi">BI</span>;
  return <span className={`mark mark-bank mark-${organization.id}`}>{organization.name.at(-1)}</span>;
}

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
