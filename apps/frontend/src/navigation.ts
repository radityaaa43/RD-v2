// The sidebar (DESIGN.md §4, Sidebar; navigation decision 2026-12-18): chosen by Organization, BI or bank, and filtered by
// Business Role. An item appears only when its module exists on the stack and the role may use it; the backend still
// refuses on its own. Each ticket adds its item when its feature lands.
import type { View } from './approvals.ts';

export interface NavGroup {
  label: string;
  items: { view: View; label: string }[];
}

interface Item {
  view: View;
  label: string;
  /** The Business Roles the backend lets read the page; absent: every signed-in User. */
  roles?: string[];
  /** A BI module the page needs, as GET /v1/organization reports it. */
  modules?: string[];
}

const biReaders = ['bi.operator', 'bi.approver', 'bi.supervisor'];
const bankReaders = ['bank.operator', 'bank.approver', 'bank.viewer'];
/** Who decides what the Approvals page queues. */
export const approvalRoles = { bi: ['bi.approver', 'bi.issuer-rep'], bank: ['bank.approver'] };

const stacks: Record<'bi' | 'bank', { label: string; items: Item[] }[]> = {
  bi: [
    {
      label: 'Workspace',
      items: [
        { view: 'dashboard', label: 'Dashboard' },
        { view: 'approvals', label: 'Approvals', roles: approvalRoles.bi },
      ],
    },
    {
      label: 'Rupiah Digital',
      items: [
        { view: 'conversions', label: 'Conversions', roles: biReaders },
        // Every bank's payment queue.
        { view: 'transfers', label: 'Transfers', roles: biReaders },
        { view: 'supply', label: 'Supply & backing', roles: biReaders, modules: ['product-series', 'mock-rtgs'] },
      ],
    },
    {
      label: 'DFABI',
      items: [
        { view: 'products', label: 'Products & series', roles: [...biReaders, 'bi.issuer-rep'], modules: ['product-series'] },
        { view: 'auctions', label: 'Auctions', roles: biReaders, modules: ['mock-detp'] },
        { view: 'secondary', label: 'Secondary market', roles: ['bi.supervisor'] },
        // The Issuer Representative decides Redemption Events there.
        { view: 'asset-servicing', label: 'Asset servicing', roles: [...biReaders, 'bi.issuer-rep'], modules: ['product-series'] },
      ],
    },
    {
      label: 'Operations',
      items: [
        { view: 'settlements', label: 'Settlements', roles: biReaders },
        { view: 'reconciliation', label: 'Reconciliation', roles: [...biReaders, 'bi.policy-admin'] },
        { view: 'recovery', label: 'Recovery Console', roles: biReaders },
      ],
    },
    {
      label: 'Governance',
      items: [
        { view: 'policy', label: 'Policies & limits', roles: ['bi.policy-admin', 'bi.supervisor', 'bi.approver'], modules: ['rd-policy'] },
        // What BI sees as notary: the BI Supervisor alone (spec §8.4, AC-15.1).
        { view: 'supervision', label: 'Supervision', roles: ['bi.supervisor'] },
      ],
    },
  ],
  bank: [
    {
      label: 'Workspace',
      items: [
        { view: 'dashboard', label: 'Dashboard' },
        { view: 'approvals', label: 'Approvals', roles: approvalRoles.bank },
      ],
    },
    {
      label: 'Rupiah Digital',
      items: [
        { view: 'wallet', label: 'RD wallet', roles: bankReaders },
        { view: 'conversions', label: 'Conversions', roles: bankReaders },
        { view: 'transfers', label: 'Transfers', roles: bankReaders },
      ],
    },
    {
      label: 'DFABI',
      items: [
        { view: 'auctions', label: 'Auctions', roles: bankReaders },
        { view: 'secondary', label: 'Secondary market', roles: bankReaders },
        { view: 'asset-servicing', label: 'Asset servicing', roles: bankReaders },
      ],
    },
    {
      label: 'Operations',
      items: [
        { view: 'settlements', label: 'Settlements', roles: bankReaders },
        { view: 'recovery', label: 'Recovery Console', roles: bankReaders },
      ],
    },
  ],
};

export function sidebar(organization: { role: 'bi' | 'bank'; modules: string[] }, roles: string[]): NavGroup[] {
  return stacks[organization.role]
    .map((group) => ({
      label: group.label,
      items: group.items
        .filter((i) => (!i.roles || i.roles.some((r) => roles.includes(r))) && (i.modules ?? []).every((m) => organization.modules.includes(m)))
        .map(({ view, label }) => ({ view, label })),
    }))
    .filter((group) => group.items.length > 0);
}
