import { nominalFromText } from './format.ts';

/** What a User may do with DFABI records, as BI's backend and Mock D-ETP enforce it (spec §5.1, §5.5, maker-checker). */
export interface User {
  id: string;
  roles: string[];
}

export type SeriesAction = 'submit' | 'approve' | 'issuer-approve' | 'reject' | 'change-terms';

/**
 * The actions on a Series' latest terms version: its maker submits a draft; a BI Approver who is not the maker decides it;
 * for a Product that needs it, the Issuer Representative, neither maker nor checker, decides it next; once no version is
 * open a BI Operator prepares a change of terms. The backend still decides.
 */
export function seriesActions(latest: { status: string; makerId: string; checkerId: string | null }, user: User): SeriesAction[] {
  const has = (role: string) => user.roles.includes(role);
  switch (latest.status) {
    case 'DRAFT':
      return has('bi.operator') && latest.makerId === user.id ? ['submit'] : [];
    case 'PENDING_APPROVAL':
      return has('bi.approver') && latest.makerId !== user.id ? ['approve', 'reject'] : [];
    case 'PENDING_ISSUER_APPROVAL':
      return has('bi.issuer-rep') && ![latest.makerId, latest.checkerId].includes(user.id) ? ['issuer-approve', 'reject'] : [];
    case 'APPROVED':
    case 'REJECTED':
      return has('bi.operator') ? ['change-terms'] : [];
    default:
      return [];
  }
}

/** A BI Operator creates the Asset Instance of an approved Series while none of its instances is live or in preparation. */
export function canDeploySeries(series: { inForce: object | null }, instances: { status: string }[], user: User): boolean {
  return user.roles.includes('bi.operator') && series.inForce !== null && instances.every((i) => i.status === 'ABANDONED');
}

/** A BI Operator proposes the one Tranche of an active Series; after a rejection, again (spec §2.1, reopening is Extended). */
export function canProposeTranche(instanceStatus: string, tranches: { status: string }[], user: User): boolean {
  return user.roles.includes('bi.operator') && instanceStatus === 'ACTIVE' && tranches.every((t) => t.status === 'REJECTED');
}

export function decidesTranche(tranche: { status: string; makerId: string }, user: User): boolean {
  return user.roles.includes('bi.approver') && tranche.status === 'PENDING_APPROVAL' && tranche.makerId !== user.id;
}

export function decidesAwards(awards: { status: string | null; makerId: string | null }, user: User): boolean {
  return user.roles.includes('bi.approver') && awards.status === 'PROPOSED' && awards.makerId !== user.id;
}

/**
 * A BI Operator proposes a Tranche's mint authorization once every Auction of it has approved Awards, while none of its
 * authorizations is pending or approved (spec §5.6); after a rejection, again. The backend still decides.
 */
export function canProposeMint(auctionStatuses: string[], authorizations: { status: string }[], user: User): boolean {
  return (
    user.roles.includes('bi.operator') &&
    auctionStatuses.length > 0 &&
    auctionStatuses.every((s) => s === 'AWARDED') &&
    authorizations.every((m) => m.status === 'REJECTED')
  );
}

/** A BI Approver decides a pending mint authorization, never its maker. */
export function decidesMint(authorization: { status: string; makerId: string }, user: User): boolean {
  return user.roles.includes('bi.approver') && authorization.status === 'PENDING_APPROVAL' && authorization.makerId !== user.id;
}

/**
 * A BI Operator proposes burning a Tranche's unsold inventory once its mint is final and every Award of it is terminal,
 * while none of its burns is pending or approved (spec §5.6); after a rejection, again. The backend checks the ledger.
 */
export function canProposeInventoryBurn(mint: { status: string; minted: object | null }, awardStatuses: string[], burns: { status: string }[], user: User): boolean {
  return (
    user.roles.includes('bi.operator') &&
    mint.status === 'APPROVED' &&
    !!mint.minted &&
    awardStatuses.length > 0 &&
    awardStatuses.every((s) => s === 'SETTLED' || s === 'CANCELLED' || s === 'FAILED') &&
    burns.every((b) => b.status === 'REJECTED')
  );
}

/** A BI Approver decides a pending inventory burn, never its maker. */
export function decidesInventoryBurn(burn: { status: string; makerId: string }, user: User): boolean {
  return user.roles.includes('bi.approver') && burn.status === 'PENDING_APPROVAL' && burn.makerId !== user.id;
}

/**
 * The proceeds sweep (spec §5.11) is proposed by a BI Operator once the mint is final, every Award of the Tranche is terminal
 * with at least one settled, and the unsold inventory (minted − settled Nominal) is burned on the ledger.
 */
export function canProposeSweep(
  mint: { status: string; amount: string; minted: object | null },
  awards: { status: string; nominal: string }[],
  burns: { status: string; amount: string; burned: object | null }[],
  sweeps: { status: string }[],
  user: User,
): boolean {
  const terminal = awards.length > 0 && awards.every((w) => w.status === 'SETTLED' || w.status === 'CANCELLED' || w.status === 'FAILED');
  const settled = awards.filter((w) => w.status === 'SETTLED').reduce((sum, w) => sum + BigInt(w.nominal), 0n);
  const unsold = BigInt(mint.amount) - settled;
  const burned = burns.filter((b) => b.burned).reduce((sum, b) => sum + BigInt(b.amount), 0n);
  return user.roles.includes('bi.operator') && mint.status === 'APPROVED' && !!mint.minted && terminal && settled > 0n && burned === unsold && sweeps.every((w) => w.status === 'REJECTED');
}

/** A BI Approver decides a pending proceeds sweep, never its maker. */
export function decidesSweep(sweep: { status: string; makerId: string }, user: User): boolean {
  return user.roles.includes('bi.approver') && sweep.status === 'PENDING_APPROVAL' && sweep.makerId !== user.id;
}

/** A Bank Operator cancels its Primary Award while its atom is not final and it is not already stopping (T16-B). */
export function cancelsAward(award: { status: string }, user: User): boolean {
  return user.roles.includes('bank.operator') && ['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'RECOVERY_PENDING'].includes(award.status);
}

/** Awards are set once the bid window has ended, and changed until a BI Approver approves them. */
export function canSetAwards(auctionStatus: string, user: User): boolean {
  return user.roles.includes('bi.operator') && (auctionStatus === 'CLOSED' || auctionStatus === 'AWARDS_PROPOSED');
}

/** Where an Auction's bid window stands at `now`; Mock D-ETP takes bids from its start until, not at, its end. */
export function bidWindow(auction: { windowStart: string; windowEnd: string }, now: Date): 'SCHEDULED' | 'OPEN' | 'CLOSED' {
  if (now < new Date(auction.windowStart)) return 'SCHEDULED';
  return now < new Date(auction.windowEnd) ? 'OPEN' : 'CLOSED';
}

/** The checker roles of each Instruction operation (apps/backend/src/operations.ts). */
export const instructionCheckers: Record<string, string | string[]> = {
  'rd.transfer': 'bank.approver',
  'rd.issuance': 'bank.approver',
  'rd.redemption': 'bank.approver',
  'dfabi.redemption': 'bank.approver',
  'auction.bid': 'bank.approver',
  'trade.proposal': 'bank.approver',
  'trade.acceptance': 'bank.approver',
  'trade.rejection': 'bank.approver',
  'dfabi.market-status': 'bi.approver',
  'dfabi.eligibility': 'bi.approver',
  'rd.conversion-pause.lift': 'bi.approver',
  'rd.policy.change': 'bi.approver',
  'rd.issuance.void': 'bi.approver',
  'rd.issuance.reversal': 'bi.approver',
  'coupon-event.retry': 'bi.approver',
  'mirror.correction': 'bi.approver',
  'dfabi.pause.lift': 'bi.approver',
  // Recovery Console actions: each Organization's own Approver.
  'settlement-attempt.recover': ['bi.approver', 'bank.approver'],
  'incident.update': ['bi.approver', 'bank.approver'],
};

/** Each Instruction operation as people name it (GLOSSARY.md). */
export const operationNames: Record<string, string> = {
  'rd.transfer': 'RD transfer',
  'rd.issuance': 'RD Issuance',
  'rd.redemption': 'RD Redemption',
  'dfabi.redemption': 'Redemption',
  'auction.bid': 'Auction bid',
  'trade.proposal': 'Trade Proposal',
  'trade.acceptance': 'Trade Acceptance',
  'trade.rejection': 'Trade rejection',
  'dfabi.market-status': 'DFABI market status',
  'dfabi.eligibility': 'DFABI DvP eligibility',
  'rd.conversion-pause.lift': 'Lift of the conversion pause',
  'rd.policy.change': 'RD policy change',
  'rd.issuance.void': 'Void of an RD Issuance',
  'rd.issuance.reversal': 'Reversal of an RD Issuance',
  'coupon-event.retry': 'Release of a held Coupon Event',
  'mirror.correction': 'Mirror correction',
  'dfabi.pause.lift': 'Lift of a Series pause',
  'settlement-attempt.recover': 'Recovery of a Settlement Attempt',
  'incident.update': 'Incident step',
};

export type TradeAction = 'accept' | 'reject' | 'revise' | 'cancel';

/** DvP (spec §5.8): what either bank may still cancel; the atom is cancelled and every lock returns to its owner. */
const cancellableDvp = ['ACCEPTED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'RECOVERY_PENDING'];

/**
 * What a Bank Operator may start on a secondary trade (spec §5.8): as buyer, accept or reject the proposal's current version
 * before its deadline; as seller, propose a new version until the transfer exists. A Bank Approver then decides it.
 */
export function tradeActions(trade: { side: 'SELL' | 'BUY'; status: string; deadline: string; settlementMode?: string }, user: User, now: Date): TradeAction[] {
  if (!user.roles.includes('bank.operator')) return [];
  const actions: TradeAction[] = [];
  if (trade.side === 'BUY' && trade.status === 'PROPOSED' && new Date(trade.deadline) > now) actions.push('accept', 'reject');
  if (trade.side === 'SELL' && ['PROPOSED', 'ACCEPTED', 'REJECTED'].includes(trade.status)) actions.push('revise');
  if (trade.settlementMode === 'DVP' && cancellableDvp.includes(trade.status)) actions.push('cancel');
  return actions;
}

export function decidesInstruction(instruction: { operation: string; status: string; makerId: string }, user: User): boolean {
  const checker = instructionCheckers[instruction.operation];
  return instruction.status === 'pending' && checker !== undefined && [checker].flat().some((r) => user.roles.includes(r)) && instruction.makerId !== user.id;
}

export interface AwardInput {
  bidId: string;
  nominal: string;
  price: string;
  yield?: string;
}

/**
 * The Awards a BI Operator sets: the top `count` bids in Mock D-ETP's ranking, each in full but the last, which may be
 * filled in part; each at the price entered (else its bid's price); in a yield Auction each carries its bid's yield.
 * Mock D-ETP checks the rest (ranking, Denomination, limits, pricing method).
 */
export function awardsFrom(
  ranked: { id: string; nominal: string; price: string | null; yield: string | null }[],
  { count, lastNominal, prices }: { count: number; lastNominal: string; prices: Record<string, string | undefined> },
  quote: 'PRICE' | 'YIELD',
): { awards: AwardInput[] } | { problem: string } {
  if (!Number.isInteger(count) || count < 1 || count > ranked.length) return { problem: `Award between 1 and ${ranked.length} of the ranked bids` };
  const last = ranked[count - 1]!;
  let partial: string | null = null;
  if (lastNominal.trim()) {
    partial = nominalFromText(lastNominal);
    if (!partial) return { problem: "Enter the last bid's Award Nominal in whole rupiah" };
    if (BigInt(partial) >= BigInt(last.nominal)) return { problem: "A partial fill stays below the last bid's Nominal" };
  }
  return {
    awards: ranked.slice(0, count).map((bid) => ({
      bidId: bid.id,
      nominal: bid === last && partial ? partial : bid.nominal,
      price: (prices[bid.id] ?? bid.price ?? '').trim(),
      ...(quote === 'YIELD' && bid.yield ? { yield: bid.yield } : {}),
    })),
  };
}

/**
 * A BI Operator asks for the maker-checker override of a held Coupon Event (spec §5.9): a failed snapshot, a refused funding
 * step or a reverted Coupon Payment. A blocked beneficiary is not held for an override: it is a correction.
 */
export function canRequestCouponOverride(
  event: { status: string; paymentStatus: string | null; paymentFailure: string | null; entitlements: { status: string }[] },
  user: User,
): boolean {
  if (!user.roles.includes('bi.operator')) return false;
  if (event.status === 'SNAPSHOT_FAILED') return true;
  const funding = event.paymentStatus === 'FUNDED' || event.paymentStatus === 'MINT_PENDING' || event.paymentStatus === 'AUTHORIZATION_PENDING';
  return event.entitlements.some((n) => n.status === 'RETRY_PENDING') || (funding && /refused|reverted/.test(event.paymentFailure ?? ''));
}

/**
 * The decision a User may take on a Redemption Event: a BI Approver, never its maker, approves or rejects it first; for a
 * Series that needs it, the Issuer Representative, neither maker nor checker, then decides. The backend still decides.
 */
export function redemptionEventActions(event: { status: string; makerId: string | null; checkerId: string | null }, user: User): ('approve' | 'issuer-approve' | 'reject')[] {
  const has = (role: string) => user.roles.includes(role);
  if (event.status === 'PENDING_APPROVAL') return has('bi.approver') && event.makerId !== user.id ? ['approve', 'reject'] : [];
  if (event.status === 'PENDING_ISSUER_APPROVAL') return has('bi.issuer-rep') && ![event.makerId, event.checkerId].includes(user.id) ? ['issuer-approve', 'reject'] : [];
  return [];
}

/** A Retirement is decided like a Redemption Event: a BI Approver, never its maker, then for SBN the Issuer Representative. */
export const retirementActions = redemptionEventActions;

/**
 * A BI Operator requests a Series' Retirement (spec §5.11) once it is MATURED, or COMPROMISED with supply proven zero, and
 * every condition holds. The backend checks them all again.
 */
export function requestsRetirement(check: { status: string; conditions: { met: boolean }[] }, user: User): boolean {
  return user.roles.includes('bi.operator') && (check.status === 'MATURED' || check.status === 'COMPROMISED') && check.conditions.every((c) => c.met);
}

/** A Bank Operator redeems its bank's open Redemption: its own holding is burn-locked for one Settlement Attempt. */
export function redeems(redemption: { status: string }, user: User): boolean {
  return user.roles.includes('bank.operator') && redemption.status === 'OPEN';
}
