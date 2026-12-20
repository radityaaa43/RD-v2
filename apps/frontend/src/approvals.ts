// The Approvals queue (DESIGN.md sidebar): every pending maker-checker decision the signed-in User may take, across
// modules, read from each module's own list. The rules are the ones the record pages offer; the backend still decides.
import { operationNames, decidesAwards, decidesInstruction, decidesMint, decidesProduct, decidesSweep, decidesTranche, redemptionEventActions, retirementActions, seriesActions, type User } from './dfabi-actions.ts';
import { instanceActions } from './asset-instance-actions.ts';
import { formatDate, formatNominal, formatPlace, formatRupiah } from './format.ts';
import { flowName } from './recovery-console.ts';
import { walletName } from './supervision.ts';

export type View =
  | 'dashboard'
  | 'approvals'
  | 'wallet'
  | 'conversions'
  | 'transfers'
  | 'supply'
  | 'products'
  | 'auctions'
  | 'secondary'
  | 'settlements'
  | 'asset-servicing'
  | 'reconciliation'
  | 'recovery'
  | 'policy'
  | 'supervision';

export interface Approval {
  key: string;
  /** What awaits a decision, as people name it. */
  what: string;
  subject: string;
  requestedAt: string;
  /** Where the record is decided. */
  view: View;
  /** The record to open there. */
  focus?: string;
}

export type Get = <T>(path: string) => Promise<T>;

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

interface PendingInstruction {
  id: string;
  operation: string;
  payload: {
    amount?: string;
    urgent?: boolean;
    priority?: number;
    reason?: string;
    nominal?: string;
    price?: string;
    yield?: string;
    seriesCode?: string;
    version?: number;
    change?: string;
    paused?: boolean;
    open?: boolean;
    wallet?: string;
    frozen?: boolean;
    suspended?: boolean;
    organizationId?: string;
    eligible?: boolean;
    attemptId?: string;
    instanceId?: string;
    status?: string;
    note?: string;
  };
  status: string;
  makerId: string;
  createdAt: string;
}

/** What a subject may need besides the payload: Organization names, and the Settlement Attempt a recovery names. */
interface Context {
  names: Record<string, string>;
  attempt?: { operationType: string; businessReference: string };
}

const organizationName = (names: Record<string, string>, id: string) => names[id] ?? 'Unknown Organization';

/** A bank's Wallet as people name it: `bri.rd.settlement` is Bank BRI · RD Settlement Wallet. */
const wallet = (p: PendingInstruction['payload'], { names }: Context) =>
  `${organizationName(names, p.organizationId ?? '')} · ${walletName({ owner: '', organizationId: p.organizationId ?? null, wallet: p.wallet ?? null }) || 'Unknown Wallet'}`;

function policyChange(p: PendingInstruction['payload'], context: Context) {
  switch (p.change) {
    case 'limits':
      return 'New Garuda limits';
    case 'pause':
      return p.paused ? 'Pause RD' : 'Lift the RD pause';
    case 'market':
      return p.open ? 'Open the market' : 'Close the market';
    case 'freeze':
      return `${p.frozen ? 'Freeze' : 'Unfreeze'} ${wallet(p, context)}`;
    case 'suspension':
      return `${p.suspended ? 'Suspend' : 'End the suspension of'} ${wallet(p, context)}`;
    default:
      return `${p.eligible ? 'Make' : 'Stop'} ${wallet(p, context)} ${p.eligible ? 'eligible' : 'being eligible'} for RD transfers`;
  }
}

const instructionKinds: Record<string, { view?: View; subject: (p: PendingInstruction['payload'], context: Context) => string }> = {
  'rd.transfer': { view: 'transfers', subject: (p) => (p.amount ? formatRupiah(p.amount) : '') },
  'rd.transfer.reorder': { view: 'transfers', subject: formatPlace },
  'rd.transfer.cancel': { view: 'transfers', subject: (p) => p.reason ?? '' },
  'rd.issuance': { view: 'conversions', subject: (p) => (p.amount ? formatRupiah(p.amount) : '') },
  'rd.redemption': { view: 'conversions', subject: (p) => (p.amount ? formatRupiah(p.amount) : '') },
  'auction.bid': {
    view: 'auctions',
    subject: (p) => `Nominal ${formatNominal(p.nominal ?? '0')} at ${p.price ? `price ${p.price}%` : `yield ${p.yield}%`}`,
  },
  'trade.proposal': { view: 'secondary', subject: (p) => `${p.seriesCode} · Nominal ${formatNominal(p.nominal ?? '0')}` },
  'trade.acceptance': { view: 'secondary', subject: (p) => `Version ${p.version}` },
  'trade.rejection': { view: 'secondary', subject: (p) => `Version ${p.version}` },
  'dfabi.market-status': { view: 'policy', subject: (p) => `${p.seriesCode} · ${p.open ? 'open the market' : 'close the market'}` },
  'dfabi.eligibility': {
    view: 'policy',
    subject: (p, { names }) => `${p.seriesCode} · ${organizationName(names, p.organizationId ?? '')} DFABI Holding Wallet ${p.eligible ? 'eligible' : 'not eligible'}`,
  },
  'dfabi.freeze': {
    view: 'policy',
    subject: (p, { names }) => `${p.seriesCode} · ${p.frozen ? 'freeze' : 'release'} ${organizationName(names, p.organizationId ?? '')} DFABI Holding Wallet`,
  },
  'dfabi.suspension': {
    view: 'policy',
    subject: (p, { names }) => `${p.seriesCode} · ${p.suspended ? 'suspend' : 'end the suspension of'} ${organizationName(names, p.organizationId ?? '')} DFABI Holding Wallet`,
  },
  'dfabi.pause': { view: 'policy', subject: (p) => `${p.seriesCode} · ${p.reason}` },
  'rd.conversion-pause.lift': { view: 'reconciliation', subject: (p) => p.reason ?? '' },
  // The BI Approver cannot open Policies & limits: the subject names the whole change.
  'rd.policy.change': { view: 'approvals', subject: policyChange },
  'rd.module.replace': { view: 'policy', subject: (p) => p.reason ?? '' },
  'rd.module.cancel': { view: 'policy', subject: (p) => p.reason ?? '' },
  'rd.issuance.void': { view: 'conversions', subject: () => 'Compensation step' },
  'rd.issuance.reversal': { view: 'conversions', subject: () => 'Compensation step' },
  'coupon-event.retry': { view: 'asset-servicing', subject: () => 'Manual payment override' },
  'mirror.correction': { view: 'reconciliation', subject: (p) => `${p.seriesCode} · ${p.reason}` },
  'dfabi.pause.lift': { view: 'reconciliation', subject: (p) => `${p.seriesCode} · ${p.reason}` },
  'instance.declare-compromised': { view: 'reconciliation', subject: (p) => `Asset Instance ${p.instanceId}, for good` },
  'instance.clear': { view: 'reconciliation', subject: (p) => `Asset Instance ${p.instanceId} · ${p.reason}` },
  'settlement-attempt.recover': { view: 'recovery', subject: (_, { attempt }) => (attempt ? `${flowName(attempt.operationType)} · ${attempt.businessReference}` : 'Settlement Attempt') },
  'incident.update': { view: 'recovery', subject: (p) => `${p.status === 'RESOLVED' ? 'Resolve' : 'Investigate'} · ${p.note}` },
};

/** Every item of a paged list. ponytail: walks every page on each poll; a sandbox holds few records, add a status filter if not. */
async function all<T>(get: Get, path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<T> = await get(`${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** The decisions awaiting `user`, oldest first. It reads only the lists its Business Roles may read. */
export async function pendingApprovals(get: Get, organization: { role: 'bi' | 'bank'; modules: string[] }, user: User): Promise<Approval[]> {
  const has = (role: string) => user.roles.includes(role);
  const products = organization.modules.includes('product-series');
  const sources: Promise<Approval[]>[] = [];

  if (has('bi.approver') || has('bank.approver')) {
    sources.push(
      all<PendingInstruction>(get, '/v1/instructions').then(async (items) => {
        const mine = items.filter((i) => decidesInstruction(i, user));
        const names = mine.some((i) => i.payload.organizationId)
          ? Object.fromEntries((await get<{ id: string; name: string }[]>('/v1/organizations')).map((o) => [o.id, o.name]))
          : {};
        return Promise.all(
          mine.map(async (i) => {
            const kind = instructionKinds[i.operation]!;
            const attempt = i.payload.attemptId ? await get<Context['attempt']>(`/v1/settlement-attempts/${i.payload.attemptId}`) : undefined;
            return { key: `instruction/${i.id}`, what: operationNames[i.operation]!, subject: kind.subject(i.payload, { names, attempt }), requestedAt: i.createdAt, view: kind.view ?? 'dashboard' };
          }),
        );
      }),
    );
  }

  if (products && has('bi.approver')) {
    sources.push(
      all<{ id: string; name: string; preset: string; status: string; makerId: string; createdAt: string }>(get, '/v1/products').then((items) =>
        items
          .filter((p) => decidesProduct(p, user))
          .map((p) => ({ key: `product/${p.id}`, what: 'Product', subject: `${p.name} · ${p.preset}`, requestedAt: p.createdAt, view: 'products' as const })),
      ),
    );
  }

  if (products && (has('bi.approver') || has('bi.issuer-rep'))) {
    sources.push(
      all<{ id: string; status: string; termsVersion: number; terms: { name: string } }>(get, '/v1/series').then(async (series) => {
        const open = series.filter((s) => (s.status === 'PENDING_APPROVAL' && has('bi.approver')) || (s.status === 'PENDING_ISSUER_APPROVAL' && has('bi.issuer-rep')));
        const queued = await Promise.all(
          open.map(async (s) => {
            const { versions } = await get<{ versions: { termsVersion: number; makerId: string; checkerId: string | null; createdAt: string }[] }>(`/v1/series/${s.id}`);
            const latest = versions.at(-1)!;
            const actions = seriesActions({ status: s.status, makerId: latest.makerId, checkerId: latest.checkerId }, user);
            if (!actions.includes('approve') && !actions.includes('issuer-approve')) return [];
            return [
              {
                key: `series/${s.id}/${s.termsVersion}`,
                what: s.status === 'PENDING_APPROVAL' ? 'Series terms' : "Issuer's approval of Series terms",
                subject: `${s.terms.name} · terms version ${s.termsVersion}`,
                requestedAt: latest.createdAt,
                view: 'products' as const,
                focus: s.id,
              },
            ];
          }),
        );
        return queued.flat();
      }),
    );
  }

  if (products && has('bi.approver')) {
    sources.push(
      all<{ id: string; seriesId: string | null; seriesCode: string; status: string; makerId: string; createdAt: string }>(get, '/v1/asset-instances').then(
        async (instances) => {
          const deployments = instances
            .filter((i) => instanceActions({ ...i, failure: null }, user).includes('approve'))
            .map((i) => ({
              key: `asset-instance/${i.id}`,
              what: 'Asset Instance deployment',
              subject: i.seriesCode,
              requestedAt: i.createdAt,
              view: i.seriesId ? ('products' as const) : ('supply' as const),
              focus: i.seriesId ?? i.id,
            }));
          const active = instances.filter((i) => i.seriesId && i.status === 'ACTIVE');
          const tranches = await Promise.all(
            active.map(async (i) =>
              (await all<{ id: string; trancheReference: string; cap: string; status: string; makerId: string; createdAt: string }>(get, `/v1/series/${i.seriesId}/tranches`))
                .filter((t) => decidesTranche(t, user))
                .map((t) => ({
                  key: `tranche/${t.id}`,
                  what: 'Tranche',
                  subject: `${t.trancheReference} · cap ${formatNominal(t.cap)}`,
                  requestedAt: t.createdAt,
                  view: 'products' as const,
                  focus: i.seriesId!,
                })),
            ),
          );
          return [...deployments, ...tranches.flat()];
        },
      ),
    );
  }

  if (organization.modules.includes('mock-detp') && has('bi.approver')) {
    sources.push(
      get<{ id: string; seriesCode: string; settlementDate: string; status: string; createdAt: string }[]>('/v1/auctions').then(async (auctions) => {
        const proposed = auctions.filter((a) => a.status === 'AWARDS_PROPOSED');
        const queued = await Promise.all(
          proposed.map(async (a) => {
            const awards = await get<{ status: string | null; makerId: string | null }>(`/v1/auctions/${a.id}/awards`);
            if (!decidesAwards(awards, user)) return [];
            return [{ key: `awards/${a.id}`, what: 'Awards', subject: `${a.seriesCode} Auction of ${formatDate(a.settlementDate)}`, requestedAt: a.createdAt, view: 'auctions' as const, focus: a.id }];
          }),
        );
        return queued.flat();
      }),
    );
  }

  if (products && organization.modules.includes('mock-detp') && has('bi.approver')) {
    sources.push(
      get<{ id: string; trancheReference: string; amount: string; status: string; makerId: string; createdAt: string }[]>('/v1/mint-authorizations').then((mints) =>
        mints
          .filter((m) => decidesMint(m, user))
          .map((m) => ({
            key: `mint-authorization/${m.id}`,
            what: 'Mint authorization',
            subject: `${m.trancheReference} · Nominal ${formatNominal(m.amount)}`,
            requestedAt: m.createdAt,
            view: 'auctions' as const,
          })),
      ),
    );
  }

  if (products && (has('bi.approver') || has('bi.issuer-rep'))) {
    sources.push(
      get<{ id: string; seriesCode: string; total: string | null; status: string; makerId: string | null; checkerId: string | null; createdAt: string; decidedAt: string | null }[]>('/v1/redemption-events').then((events) =>
        events
          .filter((e) => redemptionEventActions(e, user).length > 0)
          .map((e) => ({
            key: `redemption-event/${e.id}`,
            what: e.status === 'PENDING_ISSUER_APPROVAL' ? "Issuer's approval of Redemption Entitlements" : 'Redemption Entitlements',
            subject: `${e.seriesCode} Redemption · ${formatRupiah(e.total ?? '0')}`,
            requestedAt: e.decidedAt ?? e.createdAt,
            view: 'asset-servicing' as const,
            focus: e.id,
          })),
      ),
    );
  }

  if (products && (has('bi.approver') || has('bi.issuer-rep'))) {
    sources.push(
      get<{ id: string; seriesCode: string; status: string; makerId: string; checkerId: string | null; createdAt: string; decidedAt: string | null }[]>('/v1/retirements').then((retirements) =>
        retirements
          .filter((r) => retirementActions(r, user).length > 0)
          .map((r) => ({
            key: `retirement/${r.id}`,
            what: r.status === 'PENDING_ISSUER_APPROVAL' ? "Issuer's approval of a Retirement" : 'Retirement',
            subject: `${r.seriesCode} Retirement`,
            requestedAt: r.decidedAt ?? r.createdAt,
            view: 'asset-servicing' as const,
            focus: r.id,
          })),
      ),
    );
  }

  if (products && has('bi.approver')) {
    sources.push(
      get<{ id: string; trancheReference: string; amount: string; status: string; makerId: string; createdAt: string }[]>('/v1/proceeds-sweeps').then((sweeps) =>
        sweeps
          .filter((w) => decidesSweep(w, user))
          .map((w) => ({
            key: `proceeds-sweep/${w.id}`,
            what: 'Proceeds Sweep',
            subject: `${w.trancheReference} · ${formatRupiah(w.amount)}`,
            requestedAt: w.createdAt,
            view: 'asset-servicing' as const,
          })),
      ),
    );
  }

  return (await Promise.all(sources)).flat().sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
