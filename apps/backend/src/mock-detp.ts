// The Mock D-ETP adapter (spec §3.5): the only code in BI's backend that calls Mock D-ETP. It speaks Mock D-ETP's API contract
// (services/mock-detp), so a real D-ETP can replace the mock behind this interface.

import type { Convention } from '@rd-v2/convention';

export type PricingMethod = 'MULTIPLE_PRICE' | 'UNIFORM_PRICE';
export type Quote = 'PRICE' | 'YIELD';

/** The Series' approved calculation convention (Terms Manifest), against which Mock D-ETP checks prices and amounts. */
export type { Convention };

export interface NewAuction {
  seriesCode: string;
  trancheReference: string;
  /** The settlement date of its Awards, YYYY-MM-DD, distinct from the bid window. */
  settlementDate: string;
  /** Rupiah. */
  targetNominal: string;
  /** The Tranche's approved cap, rupiah. */
  supplyCap: string;
  denomination: string;
  windowStart: string;
  windowEnd: string;
  method: PricingMethod;
  quote: Quote;
  convention: Convention;
  /** The eligible banks. */
  participants: string[];
  /** The BI User creating it. */
  actor: string;
}

export interface Auction extends Omit<NewAuction, 'actor'> {
  id: string;
  status: 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'AWARDS_PROPOSED' | 'AWARDED';
  createdBy: string;
  createdAt: string;
}

export interface NewBid {
  /** The Organization BI's backend authenticated, never a field the bank chose. */
  bidder: string;
  /** The bidder's idempotency key. */
  bidReference: string;
  nominal: string;
  price?: string;
  yield?: string;
}

export interface Bid {
  id: string;
  auctionId: string;
  bidder: string;
  bidReference: string;
  nominal: string;
  price: string | null;
  yield: string | null;
  receivedAt: string;
  /** 1 is the best bid; null in a bidder's own view. */
  rank: number | null;
}

export interface AwardInput {
  bidId: string;
  nominal: string;
  price: string;
  yield?: string;
}

/** An Award as Mock D-ETP holds it; approved, it is the instruction of its Primary Award settlement (spec §5.6). */
export interface Award {
  awardReference: string;
  bidId: string;
  bidder: string;
  seriesCode: string;
  trancheReference: string;
  nominal: string;
  price: string;
  yield: string | null;
  /** Raw ledger units (scale 4), whole sen: Nominal × price / 100, plus accrued interest for a fixed coupon Series. */
  settlementAmount: string;
  settlementDate: string;
}

export interface Awards {
  status: 'PROPOSED' | 'APPROVED' | null;
  makerId: string | null;
  checkerId: string | null;
  awards: Award[];
}

export interface MockDetpAdapter {
  createAuction(auction: NewAuction): Promise<Auction>;
  auctions(): Promise<Auction[]>;
  auction(id: string): Promise<Auction>;
  /** Records the bid once; the same bidder and reference again answers the original bid. */
  bid(auctionId: string, bid: NewBid): Promise<Bid>;
  /** Ranked best first; with a bidder, only its own bids, unranked. */
  bids(auctionId: string, bidder?: string): Promise<Bid[]>;
  awards(auctionId: string): Promise<Awards>;
  proposeAwards(auctionId: string, actor: string, awards: AwardInput[]): Promise<Awards>;
  approveAwards(auctionId: string, actor: string): Promise<Awards>;
  rejectAwards(auctionId: string, actor: string): Promise<Awards>;
}

/** Mock D-ETP answered and refused: nothing changed there. Not a lost reply, which is never read as a refusal. */
export class MockDetpRefusal extends Error {
  readonly status: number;
  /** The Problem Details type, such as `urn:rd-v2:problem:outside-bid-window`. */
  readonly problemType: string;
  /** Mock D-ETP's title: a rule, never business data. */
  readonly title: string;

  constructor(status: number, problemType: string, title: string) {
    super(`Mock D-ETP refused: ${status} ${problemType}`);
    this.name = 'MockDetpRefusal';
    this.status = status;
    this.problemType = problemType;
    this.title = title;
  }
}

/** A request without an answer by then has an unknown outcome. */
const timeoutMs = 10_000;

export function mockDetpAdapter(url: string, token: string, requestTimeoutMs = timeoutMs): MockDetpAdapter {
  const call = async <T>(path: string, init: { method?: string; body?: object } = {}): Promise<T> => {
    const res = await fetch(new URL(path, url), {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(init.body && { 'content-type': 'application/json' }) },
      body: init.body && JSON.stringify(init.body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!res.ok) {
      const problem = (await res.json().catch(() => ({}))) as { type?: string; title?: string };
      throw new MockDetpRefusal(res.status, problem.type ?? '', problem.title ?? '');
    }
    return (await res.json()) as T;
  };
  const auctionPath = (id: string) => `/v1/auctions/${encodeURIComponent(id)}`;

  return {
    createAuction: (auction) => call('/v1/auctions', { method: 'POST', body: auction }),
    auctions: () => call('/v1/auctions'),
    auction: (id) => call(auctionPath(id)),
    bid: (auctionId, bid) => call(`${auctionPath(auctionId)}/bids`, { method: 'POST', body: bid }),
    bids: (auctionId, bidder) => call(`${auctionPath(auctionId)}/bids${bidder ? `?bidder=${encodeURIComponent(bidder)}` : ''}`),
    awards: (auctionId) => call(`${auctionPath(auctionId)}/awards`),
    proposeAwards: (auctionId, actor, awards) => call(`${auctionPath(auctionId)}/awards`, { method: 'PUT', body: { actor, awards } }),
    approveAwards: (auctionId, actor) => call(`${auctionPath(auctionId)}/awards/approve`, { method: 'POST', body: { actor } }),
    rejectAwards: (auctionId, actor) => call(`${auctionPath(auctionId)}/awards/reject`, { method: 'POST', body: { actor } }),
  };
}
