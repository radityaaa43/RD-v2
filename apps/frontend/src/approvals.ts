// The Approvals queue (DESIGN.md sidebar): every pending maker-checker decision the signed-in User may take, across
// modules, read from each module's own list. The rules are the ones the record pages offer; the backend still decides.
import {
  decidesAwards,
  decidesInstruction,
  decidesInventoryBurn,
  decidesMint,
  decidesSweep,
  decidesTranche,
  seriesActions,
  type User,
} from "./dfabi-actions.ts";
import { instanceActions } from "./asset-instance-actions.ts";
import { formatDate, formatNominal, formatRupiah } from "./format.ts";

export type View =
  | "dashboard"
  | "approvals"
  | "wallet"
  | "conversions"
  | "transfers"
  | "supply"
  | "products"
  | "auctions"
  | "secondary"
  | "settlements"
  | "asset-servicing"
  | "reconciliation"
  | "policy"
  | "supervision";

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
    reason?: string;
    nominal?: string;
    price?: string;
    yield?: string;
    seriesCode?: string;
    version?: number;
  };
  status: string;
  makerId: string;
  createdAt: string;
}

const instructionKinds: Record<
  string,
  {
    what: string;
    view?: View;
    subject: (p: PendingInstruction["payload"]) => string;
  }
> = {
  "rd.transfer": {
    what: "RD transfer",
    view: "transfers",
    subject: (p) => (p.amount ? formatRupiah(p.amount) : ""),
  },
  "rd.issuance": {
    what: "RD Issuance request",
    view: "conversions",
    subject: (p) => (p.amount ? formatRupiah(p.amount) : ""),
  },
  "rd.redemption": {
    what: "RD Redemption request",
    view: "conversions",
    subject: (p) => (p.amount ? formatRupiah(p.amount) : ""),
  },
  "auction.bid": {
    what: "Auction bid",
    view: "auctions",
    subject: (p) =>
      `Nominal ${formatNominal(p.nominal ?? "0")} at ${p.price ? `price ${p.price}%` : `yield ${p.yield}%`}`,
  },
  "trade.proposal": {
    what: "Trade Proposal",
    view: "secondary",
    subject: (p) =>
      `${p.seriesCode} · Nominal ${formatNominal(p.nominal ?? "0")}`,
  },
  "trade.acceptance": {
    what: "Trade Acceptance",
    view: "secondary",
    subject: (p) => `Version ${p.version}`,
  },
  "trade.rejection": {
    what: "Trade Rejection",
    view: "secondary",
    subject: (p) => `Version ${p.version}`,
  },
  "rd.conversion-pause.lift": {
    what: "Lift of the conversion pause",
    view: "reconciliation",
    subject: (p) => p.reason ?? "",
  },
  "rd.issuance.void": {
    what: "Void of an RD Issuance",
    view: "conversions",
    subject: () => "Compensation step",
  },
  "rd.issuance.reversal": {
    what: "Reversal of an RD Issuance",
    view: "conversions",
    subject: () => "Compensation step",
  },
  "coupon-event.retry": {
    what: "Release of a held Coupon Event",
    view: "asset-servicing",
    subject: () => "Manual payment override",
  },
};

/** Every item of a paged list. ponytail: walks every page on each poll; a sandbox holds few records, add a status filter if not. */
async function all<T>(get: Get, path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<T> = await get(
      `${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** The decisions awaiting `user`, oldest first. It reads only the lists its Business Roles may read. */
export async function pendingApprovals(
  get: Get,
  organization: { role: "bi" | "bank"; modules: string[] },
  user: User,
): Promise<Approval[]> {
  const has = (role: string) => user.roles.includes(role);
  const products = organization.modules.includes("product-series");
  const sources: Promise<Approval[]>[] = [];

  if (has("bi.approver") || has("bank.approver")) {
    sources.push(
      all<PendingInstruction>(get, "/v1/instructions").then((items) =>
        items
          .filter((i) => decidesInstruction(i, user))
          .map((i) => {
            const kind = instructionKinds[i.operation]!;
            return {
              key: `instruction/${i.id}`,
              what: kind.what,
              subject: kind.subject(i.payload),
              requestedAt: i.createdAt,
              view: kind.view ?? "dashboard",
            };
          }),
      ),
    );
  }

  if (products && (has("bi.approver") || has("bi.issuer-rep"))) {
    sources.push(
      all<{
        id: string;
        status: string;
        termsVersion: number;
        terms: { name: string };
      }>(get, "/v1/series").then(async (series) => {
        const open = series.filter(
          (s) =>
            (s.status === "PENDING_APPROVAL" && has("bi.approver")) ||
            (s.status === "PENDING_ISSUER_APPROVAL" && has("bi.issuer-rep")),
        );
        const queued = await Promise.all(
          open.map(async (s) => {
            const { versions } = await get<{
              versions: {
                termsVersion: number;
                makerId: string;
                checkerId: string | null;
                createdAt: string;
              }[];
            }>(`/v1/series/${s.id}`);
            const latest = versions.at(-1)!;
            const actions = seriesActions(
              {
                status: s.status,
                makerId: latest.makerId,
                checkerId: latest.checkerId,
              },
              user,
            );
            if (
              !actions.includes("approve") &&
              !actions.includes("issuer-approve")
            )
              return [];
            return [
              {
                key: `series/${s.id}/${s.termsVersion}`,
                what:
                  s.status === "PENDING_APPROVAL"
                    ? "Series terms"
                    : "Issuer's approval of Series terms",
                subject: `${s.terms.name} · terms version ${s.termsVersion}`,
                requestedAt: latest.createdAt,
                view: "products" as const,
                focus: s.id,
              },
            ];
          }),
        );
        return queued.flat();
      }),
    );
  }

  if (products && has("bi.approver")) {
    sources.push(
      all<{
        id: string;
        seriesId: string | null;
        seriesCode: string;
        status: string;
        makerId: string;
        createdAt: string;
      }>(get, "/v1/asset-instances").then(async (instances) => {
        const deployments = instances
          .filter((i) =>
            instanceActions({ ...i, failure: null }, user).includes("approve"),
          )
          .map((i) => ({
            key: `asset-instance/${i.id}`,
            what: "Asset Instance deployment",
            subject: i.seriesCode,
            requestedAt: i.createdAt,
            view: i.seriesId ? ("products" as const) : ("supply" as const),
            focus: i.seriesId ?? i.id,
          }));
        const active = instances.filter(
          (i) => i.seriesId && i.status === "ACTIVE",
        );
        const tranches = await Promise.all(
          active.map(async (i) =>
            (
              await all<{
                id: string;
                trancheReference: string;
                cap: string;
                status: string;
                makerId: string;
                createdAt: string;
              }>(get, `/v1/series/${i.seriesId}/tranches`)
            )
              .filter((t) => decidesTranche(t, user))
              .map((t) => ({
                key: `tranche/${t.id}`,
                what: "Tranche",
                subject: `${t.trancheReference} · cap ${formatNominal(t.cap)}`,
                requestedAt: t.createdAt,
                view: "products" as const,
                focus: i.seriesId!,
              })),
          ),
        );
        return [...deployments, ...tranches.flat()];
      }),
    );
  }

  if (organization.modules.includes("mock-detp") && has("bi.approver")) {
    sources.push(
      get<
        {
          id: string;
          seriesCode: string;
          settlementDate: string;
          status: string;
          createdAt: string;
        }[]
      >("/v1/auctions").then(async (auctions) => {
        const proposed = auctions.filter((a) => a.status === "AWARDS_PROPOSED");
        const queued = await Promise.all(
          proposed.map(async (a) => {
            const awards = await get<{
              status: string | null;
              makerId: string | null;
            }>(`/v1/auctions/${a.id}/awards`);
            if (!decidesAwards(awards, user)) return [];
            return [
              {
                key: `awards/${a.id}`,
                what: "Awards",
                subject: `${a.seriesCode} Auction of ${formatDate(a.settlementDate)}`,
                requestedAt: a.createdAt,
                view: "auctions" as const,
                focus: a.id,
              },
            ];
          }),
        );
        return queued.flat();
      }),
    );
  }

  if (
    products &&
    organization.modules.includes("mock-detp") &&
    has("bi.approver")
  ) {
    sources.push(
      get<
        {
          id: string;
          trancheReference: string;
          amount: string;
          status: string;
          makerId: string;
          createdAt: string;
        }[]
      >("/v1/mint-authorizations").then((mints) =>
        mints
          .filter((m) => decidesMint(m, user))
          .map((m) => ({
            key: `mint-authorization/${m.id}`,
            what: "Mint authorization",
            subject: `${m.trancheReference} · Nominal ${formatNominal(m.amount)}`,
            requestedAt: m.createdAt,
            view: "auctions" as const,
          })),
      ),
    );
    sources.push(
      get<
        {
          id: string;
          trancheReference: string;
          amount: string;
          status: string;
          makerId: string;
          createdAt: string;
        }[]
      >("/v1/inventory-burns").then((burns) =>
        burns
          .filter((b) => decidesInventoryBurn(b, user))
          .map((b) => ({
            key: `inventory-burn/${b.id}`,
            what: "Inventory burn",
            subject: `${b.trancheReference} · unsold Nominal ${formatNominal(b.amount)}`,
            requestedAt: b.createdAt,
            view: "auctions" as const,
          })),
      ),
    );
  }

  if (products && has("bi.approver")) {
    sources.push(
      get<
        {
          id: string;
          trancheReference: string;
          amount: string;
          status: string;
          makerId: string;
          createdAt: string;
        }[]
      >("/v1/proceeds-sweeps").then((sweeps) =>
        sweeps
          .filter((w) => decidesSweep(w, user))
          .map((w) => ({
            key: `proceeds-sweep/${w.id}`,
            what: "Proceeds sweep",
            subject: `${w.trancheReference} · ${formatRupiah(w.amount)}`,
            requestedAt: w.createdAt,
            view: "asset-servicing" as const,
          })),
      ),
    );
  }

  return (await Promise.all(sources))
    .flat()
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
