import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detpClock, startMockDetp } from './stack.ts';

const hour = 3_600_000;
/** Mock D-ETP's "now" in every test: Monday 11 January 2027, 09:00 WIB. */
const t0 = Date.parse('2027-01-11T02:00:00Z');
const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
/** True discount, ACT/360: settlement on 13 January 2027, Maturity 90 days later. */
const discount = { type: 'true-discount-act-360', issueDate: '2027-01-13', maturityDate: '2027-04-13' };
const biOperator = 'a0000000-0000-4000-8000-000000000001';
const biApprover = 'a0000000-0000-4000-8000-000000000002';

describe('Mock D-ETP', () => {
  let detp: Awaited<ReturnType<typeof startMockDetp>>;
  beforeAll(async () => {
    detp = await startMockDetp();
  });
  afterAll(() => detp.stop());
  const openClock = () => {
    detpClock.offsetMs = t0 - Date.now();
  };
  beforeEach(openClock);
  afterEach(() => {
    detpClock.offsetMs = 0;
  });

  const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => detp.app.inject({ method, url, headers: detp.auth, payload });

  /** An Auction of Rp10 bn on a Tranche capped at Rp12 bn, Denomination Rp1 m, its window open for the next hour. */
  const auction = async (overrides: object = {}) => {
    const res = await call('POST', '/v1/auctions', {
      seriesCode: 'SRBI-001',
      trancheReference: `SRBI-001-T${randomUUID().slice(0, 8)}`,
      settlementDate: '2027-01-13',
      targetNominal: '10000000000',
      supplyCap: '12000000000',
      denomination: '1000000',
      windowStart: at(-60_000),
      windowEnd: at(hour),
      method: 'MULTIPLE_PRICE',
      quote: 'PRICE',
      convention: discount,
      participants: ['bri', 'mandiri'],
      actor: biOperator,
      ...overrides,
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; trancheReference: string; status: string };
  };
  const bid = (auctionId: string, bidder: string, nominal: string, quote: { price?: string; yield?: string } = { price: '98.5' }, bidReference = randomUUID()) =>
    call('POST', `/v1/auctions/${auctionId}/bids`, { bidder, bidReference, nominal, ...quote });
  const accepted = async (auctionId: string, bidder: string, nominal: string, quote?: { price?: string; yield?: string }) => {
    const res = await bid(auctionId, bidder, nominal, quote);
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string };
  };
  const closeWindow = () => {
    detpClock.offsetMs = t0 + 2 * hour - Date.now();
  };
  const propose = (auctionId: string, awards: object[], actor = biOperator) => call('PUT', `/v1/auctions/${auctionId}/awards`, { actor, awards });

  it('refuses a caller without the API token: only BI backend holds it', async () => {
    const res = await detp.app.inject({ method: 'GET', url: '/v1/auctions', headers: { authorization: 'Bearer wrong' } });

    expect(res.statusCode).toBe(401);
  });

  it('creates an Auction with its Series, Tranche, settlement date, target Nominal, bid window, pricing method and convention', async () => {
    const start = at(hour);
    const end = at(2 * hour);

    const created = await auction({ windowStart: start, windowEnd: end, method: 'UNIFORM_PRICE' });

    expect(created).toMatchObject({
      seriesCode: 'SRBI-001',
      settlementDate: '2027-01-13',
      targetNominal: '10000000000',
      supplyCap: '12000000000',
      denomination: '1000000',
      windowStart: start,
      windowEnd: end,
      method: 'UNIFORM_PRICE',
      quote: 'PRICE',
      convention: discount,
      participants: ['bri', 'mandiri'],
      status: 'SCHEDULED',
    });
    expect((await call('GET', `/v1/auctions/${created.id}`)).json().status).toBe('SCHEDULED');
  });

  it('refuses an Auction whose window has already ended or whose target is not a multiple of the Denomination', async () => {
    const ended = await call('POST', '/v1/auctions', { ...(await auctionBody()), windowEnd: at(-1000) });
    const odd = await call('POST', '/v1/auctions', { ...(await auctionBody()), targetNominal: '10000500000' });

    expect(ended.statusCode).toBe(422);
    expect(odd.json().type).toBe('urn:rd-v2:problem:not-denomination-multiple');
  });

  it('takes a bid inside the window from a participant; the same bid again has one effect, reused with other content it is refused', async () => {
    const { id } = await auction();
    const reference = randomUUID();

    const first = await bid(id, 'bri', '3000000000', { price: '98.5' }, reference);
    const again = await bid(id, 'bri', '3000000000', { price: '98.5' }, reference);
    const reused = await bid(id, 'bri', '4000000000', { price: '98.5' }, reference);

    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ auctionId: id, bidder: 'bri', bidReference: reference, nominal: '3000000000', price: '98.5', yield: null });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(reused.statusCode).toBe(409);
    expect((await call('GET', `/v1/auctions/${id}/bids`)).json()).toHaveLength(1);
  });

  it('AC-06.1: refuses a bid before the window opens and after it ends', async () => {
    const later = await auction({ windowStart: at(hour), windowEnd: at(2 * hour) });
    const open = await auction();

    const early = await bid(later.id, 'bri', '1000000');
    closeWindow();
    const late = await bid(open.id, 'bri', '1000000');

    expect(early.statusCode).toBe(409);
    expect(early.json().type).toBe('urn:rd-v2:problem:outside-bid-window');
    expect(late.json().type).toBe('urn:rd-v2:problem:outside-bid-window');
    expect((await call('GET', `/v1/auctions/${open.id}`)).json().status).toBe('CLOSED');
  });

  it('AC-06.1: refuses a bid from a bank that is not an eligible participant of the Auction', async () => {
    const { id } = await auction();

    const res = await bid(id, 'bca', '1000000000');

    expect(res.statusCode).toBe(403);
    expect(res.json().type).toBe('urn:rd-v2:problem:not-eligible');
  });

  it('AC-06.1: refuses a bid Nominal that is not a multiple of the Denomination, and a bid quoted on the wrong basis', async () => {
    const { id } = await auction();

    const odd = await bid(id, 'bri', '1500000');
    const byYield = await bid(id, 'bri', '1000000', { yield: '6.25' });

    expect(odd.statusCode).toBe(422);
    expect(odd.json().type).toBe('urn:rd-v2:problem:not-denomination-multiple');
    expect(byYield.json().type).toBe('urn:rd-v2:problem:wrong-quote');
  });

  it('ranks the bids for BI, best price first; a bidder is shown only its own bids', async () => {
    const { id } = await auction();
    await accepted(id, 'bri', '2000000000', { price: '98.1' });
    await accepted(id, 'mandiri', '3000000000', { price: '98.9' });
    await accepted(id, 'bri', '1000000000', { price: '98.5' });

    const ranked = (await call('GET', `/v1/auctions/${id}/bids`)).json();
    const own = (await call('GET', `/v1/auctions/${id}/bids?bidder=bri`)).json();

    expect(ranked.map((b: { rank: number; bidder: string; price: string }) => [b.rank, b.bidder, b.price])).toEqual([
      [1, 'mandiri', '98.9'],
      [2, 'bri', '98.5'],
      [3, 'bri', '98.1'],
    ]);
    expect(own.map((b: { bidder: string }) => b.bidder)).toEqual(['bri', 'bri']);
  });

  it('ranks yield bids lowest yield first', async () => {
    const { id } = await auction({ quote: 'YIELD' });
    await accepted(id, 'bri', '1000000000', { yield: '6.5' });
    await accepted(id, 'mandiri', '1000000000', { yield: '6.25' });

    const ranked = (await call('GET', `/v1/auctions/${id}/bids`)).json();

    expect(ranked.map((b: { bidder: string; yield: string }) => [b.bidder, b.yield])).toEqual([
      ['mandiri', '6.25'],
      ['bri', '6.5'],
    ]);
  });

  it('Awards follow the ranking (price highest, then earlier receipt): no better bid passed over, only the last Award partial', async () => {
    const { id } = await auction();
    const best = await accepted(id, 'mandiri', '2000000000', { price: '98.9' });
    const tieEarlier = await accepted(id, 'bri', '2000000000', { price: '98.5' });
    const tieLater = await accepted(id, 'mandiri', '2000000000', { price: '98.5' });
    closeWindow();

    const skipsBest = await propose(id, [{ bidId: tieEarlier.id, nominal: '2000000000', price: '98.5' }]);
    const skipsEarlierTie = await propose(id, [
      { bidId: best.id, nominal: '2000000000', price: '98.9' },
      { bidId: tieLater.id, nominal: '2000000000', price: '98.5' },
    ]);
    const partialBeforeLast = await propose(id, [
      { bidId: best.id, nominal: '1000000000', price: '98.9' },
      { bidId: tieEarlier.id, nominal: '2000000000', price: '98.5' },
    ]);
    const prefix = await propose(id, [
      { bidId: tieEarlier.id, nominal: '1000000000', price: '98.5' },
      { bidId: best.id, nominal: '2000000000', price: '98.9' },
    ]);

    for (const refused of [skipsBest, skipsEarlierTie, partialBeforeLast]) {
      expect(refused.statusCode).toBe(422);
      expect(refused.json().type).toBe('urn:rd-v2:problem:award-out-of-rank');
    }
    expect(prefix.statusCode).toBe(200);
    expect((await call('GET', `/v1/auctions/${id}/bids`)).json().map((b: { id: string; rank: number }) => [b.rank, b.id])).toEqual([
      [1, best.id],
      [2, tieEarlier.id],
      [3, tieLater.id],
    ]);
  });

  it('yield Awards follow the ranking lowest yield first; BI may award none', async () => {
    const { id } = await auction({ quote: 'YIELD' });
    const higher = await accepted(id, 'bri', '1000000000', { yield: '6.5' });
    await accepted(id, 'mandiri', '1000000000', { yield: '6.25' });
    closeWindow();

    const skipsLowest = await propose(id, [{ bidId: higher.id, nominal: '1000000000', yield: '6.5', price: '98.40098' }]);
    const none = await propose(id, []);
    const approved = await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biApprover });

    expect(skipsLowest.json().type).toBe('urn:rd-v2:problem:award-out-of-rank');
    expect(none.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'APPROVED', awards: [] });
    expect((await call('GET', `/v1/auctions/${id}`)).json().status).toBe('AWARDED');
  });

  it('refuses Awards while the window is open: the Auction closes when the window ends', async () => {
    const { id } = await auction();
    const b = await accepted(id, 'bri', '1000000000');

    const res = await propose(id, [{ bidId: b.id, nominal: '1000000000', price: '98.5' }]);

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('urn:rd-v2:problem:auction-not-closed');
  });

  it('AC-06.1: an Award is a Denomination multiple and never above its bid, the Auction target or the supply cap', async () => {
    const { id, trancheReference } = await auction({ targetNominal: '10000000000', supplyCap: '12000000000' });
    const bri = await accepted(id, 'bri', '6000000000', { price: '98.5' });
    const mandiri = await accepted(id, 'mandiri', '6000000000', { price: '98.5' });
    closeWindow();

    const aboveBid = await propose(id, [{ bidId: bri.id, nominal: '7000000000', price: '98.5' }]);
    const odd = await propose(id, [{ bidId: bri.id, nominal: '1500000', price: '98.5' }]);
    const aboveTarget = await propose(id, [
      { bidId: bri.id, nominal: '6000000000', price: '98.5' },
      { bidId: mandiri.id, nominal: '5000000000', price: '98.5' },
    ]);

    expect(aboveBid.json().type).toBe('urn:rd-v2:problem:award-above-bid');
    expect(odd.json().type).toBe('urn:rd-v2:problem:not-denomination-multiple');
    expect(aboveTarget.json().type).toBe('urn:rd-v2:problem:award-above-target');
    expect([aboveBid.statusCode, odd.statusCode, aboveTarget.statusCode]).toEqual([422, 422, 422]);

    // The supply cap is the Tranche's: Awards approved in an earlier Auction of the same Tranche count against it.
    openClock();
    const second = await auction({ trancheReference, targetNominal: '10000000000', supplyCap: '12000000000' });
    const later = await accepted(second.id, 'bri', '5000000000', { price: '98.5' });
    closeWindow();
    expect((await propose(id, [{ bidId: bri.id, nominal: '6000000000', price: '98.5' }, { bidId: mandiri.id, nominal: '4000000000', price: '98.5' }])).statusCode).toBe(200);
    expect((await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biApprover })).statusCode).toBe(200);

    const aboveCap = await propose(second.id, [{ bidId: later.id, nominal: '3000000000', price: '98.5' }]);
    const withinCap = await propose(second.id, [{ bidId: later.id, nominal: '2000000000', price: '98.5' }]);

    expect(aboveCap.json().type).toBe('urn:rd-v2:problem:award-above-supply-cap');
    expect(withinCap.statusCode).toBe(200);
  });

  it('refuses an Award for a bid of another Auction, and two Awards for one bid', async () => {
    const { id } = await auction();
    const other = await auction();
    const b = await accepted(id, 'bri', '2000000000');
    const foreign = await accepted(other.id, 'bri', '2000000000');
    closeWindow();

    const res = await propose(id, [{ bidId: foreign.id, nominal: '1000000000', price: '98.5' }]);
    const twice = await propose(id, [
      { bidId: b.id, nominal: '1000000000', price: '98.5' },
      { bidId: b.id, nominal: '1000000000', price: '98.5' },
    ]);

    expect(res.json().type).toBe('urn:rd-v2:problem:bid-not-found');
    expect(twice.json().type).toBe('urn:rd-v2:problem:duplicate-award');
  });

  it('MULTIPLE_PRICE: each winner pays its own bid price', async () => {
    const { id } = await auction({ method: 'MULTIPLE_PRICE' });
    const bri = await accepted(id, 'bri', '2000000000', { price: '98.5' });
    const mandiri = await accepted(id, 'mandiri', '2000000000', { price: '98.9' });
    closeWindow();

    const uniform = await propose(id, [
      { bidId: bri.id, nominal: '2000000000', price: '98.5' },
      { bidId: mandiri.id, nominal: '2000000000', price: '98.5' },
    ]);
    const own = await propose(id, [
      { bidId: bri.id, nominal: '2000000000', price: '98.5' },
      { bidId: mandiri.id, nominal: '2000000000', price: '98.9' },
    ]);

    expect(uniform.statusCode).toBe(422);
    expect(uniform.json().type).toBe('urn:rd-v2:problem:price-not-method');
    expect(own.statusCode).toBe(200);
  });

  it('UNIFORM_PRICE: every winner pays the lowest accepted price', async () => {
    const { id } = await auction({ method: 'UNIFORM_PRICE' });
    const bri = await accepted(id, 'bri', '2000000000', { price: '98.5' });
    const mandiri = await accepted(id, 'mandiri', '2000000000', { price: '98.9' });
    closeWindow();

    const own = await propose(id, [
      { bidId: bri.id, nominal: '2000000000', price: '98.5' },
      { bidId: mandiri.id, nominal: '2000000000', price: '98.9' },
    ]);
    const aboveStopOut = await propose(id, [{ bidId: bri.id, nominal: '2000000000', price: '98.9' }, { bidId: mandiri.id, nominal: '2000000000', price: '98.9' }]);
    const stopOut = await propose(id, [
      { bidId: bri.id, nominal: '1000000000', price: '98.5' },
      { bidId: mandiri.id, nominal: '2000000000', price: '98.5' },
    ]);

    expect(own.json().type).toBe('urn:rd-v2:problem:price-not-method');
    expect(aboveStopOut.json().type).toBe('urn:rd-v2:problem:price-not-method');
    expect(stopOut.statusCode).toBe(200);
  });

  it('yield Auctions: MULTIPLE_PRICE keeps each bid yield, UNIFORM_PRICE takes the highest accepted yield; the Award carries its price', async () => {
    const multiple = await auction({ quote: 'YIELD', method: 'MULTIPLE_PRICE' });
    const uniform = await auction({ quote: 'YIELD', method: 'UNIFORM_PRICE' });
    const m1 = await accepted(multiple.id, 'bri', '1000000000', { yield: '6.25' });
    const u1 = await accepted(uniform.id, 'bri', '1000000000', { yield: '6.25' });
    const u2 = await accepted(uniform.id, 'mandiri', '1000000000', { yield: '6.5' });
    closeWindow();

    const wrongYield = await propose(multiple.id, [{ bidId: m1.id, nominal: '1000000000', yield: '6.5', price: '98.40098' }]);
    const noPrice = await propose(multiple.id, [{ bidId: m1.id, nominal: '1000000000', yield: '6.25' }]);
    const ownYield = await propose(multiple.id, [{ bidId: m1.id, nominal: '1000000000', yield: '6.25', price: '98.46154' }]);
    const lowYield = await propose(uniform.id, [
      { bidId: u1.id, nominal: '1000000000', yield: '6.25', price: '98.46154' },
      { bidId: u2.id, nominal: '1000000000', yield: '6.25', price: '98.46154' },
    ]);
    const stopOut = await propose(uniform.id, [
      { bidId: u1.id, nominal: '1000000000', yield: '6.5', price: '98.40098' },
      { bidId: u2.id, nominal: '1000000000', yield: '6.5', price: '98.40098' },
    ]);

    expect(wrongYield.json().type).toBe('urn:rd-v2:problem:price-not-method');
    expect(noPrice.statusCode).toBe(400);
    expect(ownYield.statusCode).toBe(200);
    expect(lowYield.json().type).toBe('urn:rd-v2:problem:price-not-method');
    expect(stopOut.statusCode).toBe(200);
  });

  it('refuses a settlement date before the bid window ends, before the Issue Date or from Maturity on', async () => {
    const duringWindow = await call('POST', '/v1/auctions', { ...(await auctionBody()), windowEnd: at(3 * 24 * hour), settlementDate: '2027-01-13' });
    const beforeIssue = await call('POST', '/v1/auctions', { ...(await auctionBody()), settlementDate: '2027-01-12' });
    const atMaturity = await call('POST', '/v1/auctions', { ...(await auctionBody()), settlementDate: '2027-04-13' });

    for (const refused of [duringWindow, beforeIssue, atMaturity]) {
      expect(refused.statusCode).toBe(422);
      expect(refused.json().type).toBe('urn:rd-v2:problem:invalid-settlement-date');
    }
  });

  it('true discount, ACT/360: a yield Award is priced 100 / (1 + yield × days / 360), to five decimals', async () => {
    const { id } = await auction({ quote: 'YIELD' });
    const b = await accepted(id, 'bri', '1000000000', { yield: '6.25' });
    closeWindow();

    // 90 days at 6.25 %: 100 / 1.015625 = 98.461538…
    const wrong = await propose(id, [{ bidId: b.id, nominal: '1000000000', yield: '6.25', price: '98.46155' }]);
    const right = await propose(id, [{ bidId: b.id, nominal: '1000000000', yield: '6.25', price: '98.46154' }]);

    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().type).toBe('urn:rd-v2:problem:price-not-convention');
    expect(right.json().awards[0]).toMatchObject({ price: '98.46154', yield: '6.25', settlementAmount: '9846154000000' });
  });

  it('fixed coupon, ACT/ACT ICMA: the clean price follows from the yield and the settlement amount adds accrued interest in whole sen', async () => {
    const sbn = { type: 'fixed-coupon-act-act-icma', issueDate: '2027-01-13', maturityDate: '2029-01-13', couponRate: '6.5', firstCouponDate: '2027-07-13' };
    const atIssue = await auction({ quote: 'YIELD', convention: sbn, settlementDate: '2027-01-13' });
    const later = await auction({ quote: 'YIELD', convention: sbn, settlementDate: '2027-02-12' });
    const par = await accepted(atIssue.id, 'bri', '1000000000', { yield: '6.5' });
    const b = await accepted(later.id, 'bri', '1000000000', { yield: '7' });
    closeWindow();

    const atPar = await propose(atIssue.id, [{ bidId: par.id, nominal: '1000000000', yield: '6.5', price: '100' }]);
    const off = await propose(later.id, [{ bidId: b.id, nominal: '1000000000', yield: '7', price: '99.10963' }]);
    const right = await propose(later.id, [{ bidId: b.id, nominal: '1000000000', yield: '7', price: '99.10962' }]);

    // At the yield equal to the coupon on the Issue Date the price is par and nothing has accrued.
    expect(atPar.json().awards[0]).toMatchObject({ price: '100', settlementAmount: '10000000000000' });
    expect(off.json().type).toBe('urn:rd-v2:problem:price-not-convention');
    // 30 of the 181 days of the first period at 6.5 %: Rp991,096,200 + accrued Rp5,386,740.33 (from 5,386,740.3315).
    expect(right.json().awards[0]).toMatchObject({ price: '99.10962', settlementAmount: '9964829403300' });
  });

  it('refuses a price bid whose settlement amount would not be whole sen', async () => {
    const { id } = await auction({ denomination: '1', targetNominal: '10' });

    const res = await bid(id, 'bri', '1', { price: '98.5' });

    expect(res.statusCode).toBe(422);
    expect(res.json().type).toBe('urn:rd-v2:problem:settlement-not-whole-sen');
  });

  it('refuses a yield bid whose settlement amount, at the price its yield gives, would not be whole sen', async () => {
    const { id } = await auction({ quote: 'YIELD', denomination: '1', targetNominal: '10' });

    const res = await bid(id, 'bri', '1', { yield: '6.5' });

    expect(res.statusCode).toBe(422);
    expect(res.json().type).toBe('urn:rd-v2:problem:settlement-not-whole-sen');
  });

  it('AC-06.1: a BI Approver approves the Awards, never their maker; each approved Award carries its exact RD settlement amount and date', async () => {
    const { id } = await auction();
    const b = await accepted(id, 'bri', '6000000000', { price: '98.7654' });
    closeWindow();
    await propose(id, [{ bidId: b.id, nominal: '5000000000', price: '98.7654' }]);

    const byMaker = await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biOperator });
    const approved = await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biApprover });
    const again = await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biApprover });

    expect(byMaker.statusCode).toBe(403);
    expect(byMaker.json().type).toBe('urn:rd-v2:problem:own-awards');
    expect(approved.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(approved.json());
    const awards = (await call('GET', `/v1/auctions/${id}/awards`)).json();
    // Rp5 bn at 98.7654 % = Rp4,938,270,000, in raw ledger units (scale 4).
    expect(awards).toEqual({
      status: 'APPROVED',
      makerId: biOperator,
      checkerId: biApprover,
      awards: [
        {
          awardReference: expect.stringMatching(/^AW-/),
          bidId: b.id,
          bidder: 'bri',
          seriesCode: 'SRBI-001',
          trancheReference: expect.any(String),
          nominal: '5000000000',
          price: '98.7654',
          yield: null,
          settlementAmount: '49382700000000',
          settlementDate: '2027-01-13',
        },
      ],
    });
    expect((await call('GET', `/v1/auctions/${id}`)).json().status).toBe('AWARDED');
  });

  it('AC-06.3: an approved Award cannot be edited directly, nor its approval rejected', async () => {
    const { id } = await auction();
    const b = await accepted(id, 'bri', '2000000000');
    closeWindow();
    await propose(id, [{ bidId: b.id, nominal: '2000000000', price: '98.5' }]);
    await call('POST', `/v1/auctions/${id}/awards/approve`, { actor: biApprover });

    const edit = await propose(id, [{ bidId: b.id, nominal: '1000000000', price: '98.5' }]);
    const reject = await call('POST', `/v1/auctions/${id}/awards/reject`, { actor: biApprover });

    expect(edit.statusCode).toBe(409);
    expect(edit.json().type).toBe('urn:rd-v2:problem:awards-approved');
    expect(reject.statusCode).toBe(409);
    expect((await call('GET', `/v1/auctions/${id}/awards`)).json().awards[0].nominal).toBe('2000000000');
  });

  it('a rejected proposal returns the Auction to CLOSED; the BI Operator proposes again', async () => {
    const { id } = await auction();
    const b = await accepted(id, 'bri', '2000000000');
    closeWindow();
    await propose(id, [{ bidId: b.id, nominal: '2000000000', price: '98.5' }]);

    const byMaker = await call('POST', `/v1/auctions/${id}/awards/reject`, { actor: biOperator });
    const rejected = await call('POST', `/v1/auctions/${id}/awards/reject`, { actor: biApprover });

    expect(byMaker.statusCode).toBe(403);
    expect(rejected.statusCode).toBe(200);
    expect((await call('GET', `/v1/auctions/${id}`)).json().status).toBe('CLOSED');
    expect((await call('GET', `/v1/auctions/${id}/awards`)).json()).toEqual({ status: null, makerId: null, checkerId: null, awards: [] });
    expect((await propose(id, [{ bidId: b.id, nominal: '1000000000', price: '98.5' }])).statusCode).toBe(200);
    expect((await call('GET', `/v1/auctions/${id}`)).json().status).toBe('AWARDS_PROPOSED');
  });
});

async function auctionBody() {
  return {
    seriesCode: 'SRBI-001',
    trancheReference: 'SRBI-001-T1',
    settlementDate: '2027-01-13',
    targetNominal: '10000000000',
    supplyCap: '12000000000',
    denomination: '1000000',
    windowStart: at(-60_000),
    windowEnd: at(hour),
    method: 'MULTIPLE_PRICE',
    quote: 'PRICE',
    convention: discount,
    participants: ['bri'],
    actor: biOperator,
  };
}
