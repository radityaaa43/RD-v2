// Secondary DvP amounts (spec §5.8, AC-09.1, AC-09.3): what both banks compute off-ledger, in exact arithmetic, from the
// Series terms each reads from its own IPFS node. Expected values are worked by hand from the spec formulas.
import { describe, expect, it } from 'vitest';
import { cumCouponBound, tradeAmounts, type SeriesTerms } from '../src/trade-pricing.ts';

const calendar = { identifier: 'IDJA' as const, version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta' as const, businessDays: [1, 2, 3, 4, 5], holidays: [] };
const srbi: SeriesTerms = { interestType: 'ZERO_COUPON', issueDate: '2027-01-08', maturityDate: '2027-07-09', recordDateOffsetBusinessDays: 1 };
const sbn: SeriesTerms = { interestType: 'FIXED', issueDate: '2027-01-15', maturityDate: '2032-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15', recordDateOffsetBusinessDays: 2 };

describe('Settlement Amount', () => {
  it('SRBI: Nominal × clean price / 100, no accrued interest', () => {
    // Rp1 bn at 98.5: Rp985,000,000, raw units at scale 4.
    expect(tradeAmounts(srbi, '2027-03-15', '1000000000', '98.5')).toEqual({ accruedInterest: '0', settlementAmount: '9850000000000' });
  });

  it('SBN: Nominal × clean price / 100 plus ACT/ACT ICMA accrued interest, rounded half up to whole sen', () => {
    // AI = 1,000,000,000 × 6.5% / 2 × 59 / 181 = Rp10,593,922.6519… → Rp10,593,922.65; principal at 99.25 = Rp992,500,000.
    expect(tradeAmounts(sbn, '2027-03-15', '1000000000', '99.25')).toEqual({ accruedInterest: '105939226500', settlementAmount: '10030939226500' });
  });

  it('SBN after the first coupon accrues from the last coupon date', () => {
    // 2027-07-15 → 2027-10-15 is 92 of the 184 days to 2028-01-15: AI = Rp32,500,000 × 92 / 184 = Rp16,250,000.
    expect(tradeAmounts(sbn, '2027-10-15', '1000000000', '100')).toEqual({ accruedInterest: '162500000000', settlementAmount: '10162500000000' });
  });

  it('refuses a clean price whose principal is not whole sen, never rounding it', () => {
    expect(tradeAmounts(srbi, '2027-03-15', '1', '98.1234')).toBeNull();
  });
});

describe('the Record Date checkpoint bounds a cum-coupon trade', () => {
  it('a coupon Series: the checkpoint after the Record Date of the next coupon', () => {
    // Coupon 2027-07-15 (Thursday), Record Date two business days before: 2027-07-13; checkpoint 00:00 WIB on 2027-07-14.
    expect(cumCouponBound(sbn, calendar, '2027-03-15')).toEqual({ checkpoint: new Date('2027-07-13T17:00:00Z') });
  });

  it('a settlement date after the Record Date is ex-coupon', () => {
    expect(cumCouponBound(sbn, calendar, '2027-07-14')).toBe('ex-coupon');
  });

  it('a discount Series has no coupon to cross', () => {
    expect(cumCouponBound(srbi, calendar, '2027-03-15')).toBeNull();
  });
});
