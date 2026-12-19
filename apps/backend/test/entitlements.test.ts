// S1: the Coupon Entitlement calculation (spec §5.9, AC-10.2): exact arithmetic, aggregated per beneficiary Organization
// before rounding, whole rupiah per beneficiary per event (up to Rp0.50 down, above up). Worked by hand below.
import { describe, expect, it } from 'vitest';
import { couponEntitlements } from '../src/entitlements.ts';

/** Nominal in rupiah as raw DFABI ledger units (ADR-0003, scale 4). */
const nominal = (rupiah: number) => String(BigInt(rupiah) * 10_000n);
/** RD in whole rupiah as raw ledger units. */
const rd = (rupiah: number) => String(BigInt(rupiah) * 10_000n);

const terms = (couponRate: string, firstCouponDate = '2027-03-15') => ({
  issueDate: '2026-09-15',
  firstCouponDate,
  maturityDate: '2029-09-15',
  couponRate,
  couponFrequency: 'semi-annual',
  couponRounding: 'whole-rupiah-per-beneficiary-half-down',
});

describe('Coupon Entitlement calculation', () => {
  it("reads the payment frequency and rounding rule from the Product's terms, and refuses one it does not implement", () => {
    const holdings = [{ organizationId: 'bri', nominal: nominal(1_000_000) }];
    expect(() => couponEntitlements({ ...terms('6.5'), couponFrequency: 'quarterly' }, '2027-09-15', holdings)).toThrow(/quarterly/);
    expect(() => couponEntitlements({ ...terms('6.5'), couponRounding: 'half-up' }, '2027-09-15', holdings)).toThrow(/half-up/);
  });

  it('pays a regular period N × r / f to each beneficiary Organization', () => {
    // Rp3,000,000 × 6.5% / 2 = Rp97,500; Rp1,000,000 × 6.5% / 2 = Rp32,500.
    const result = couponEntitlements(terms('6.5'), '2027-09-15', [
      { organizationId: 'bri', nominal: nominal(3_000_000) },
      { organizationId: 'mandiri', nominal: nominal(1_000_000) },
    ]);
    expect(result.entitlements).toEqual([
      { organizationId: 'bri', nominal: nominal(3_000_000), amount: rd(97_500) },
      { organizationId: 'mandiri', nominal: nominal(1_000_000), amount: rd(32_500) },
    ]);
    expect(result.total).toBe(rd(130_000));
  });

  it('rounds Rp0.50 down and anything above it up', () => {
    // Rp1,000,000 × 6.1235% / 2 = Rp30,617.50 → Rp30,617; × 6.12351% / 2 = Rp30,617.55 → Rp30,618.
    expect(couponEntitlements(terms('6.1235'), '2027-09-15', [{ organizationId: 'bri', nominal: nominal(1_000_000) }]).total).toBe(rd(30_617));
    expect(couponEntitlements(terms('6.12351'), '2027-09-15', [{ organizationId: 'bri', nominal: nominal(1_000_000) }]).total).toBe(rd(30_618));
  });

  it('aggregates every holding of a beneficiary before rounding, and the total is the sum of the rounded amounts', () => {
    // Two holdings of Rp1,000,000 rounded apart would pay 2 × Rp30,618; aggregated, Rp2,000,000 × 6.12351% / 2 =
    // Rp61,235.10 → Rp61,235. Mandiri: Rp30,617.55 → Rp30,618. Total Rp91,853.
    const result = couponEntitlements(terms('6.12351'), '2027-09-15', [
      { organizationId: 'mandiri', nominal: nominal(1_000_000) },
      { organizationId: 'bri', nominal: nominal(1_000_000) },
      { organizationId: 'bri', nominal: nominal(1_000_000) },
    ]);
    expect(result.entitlements).toEqual([
      { organizationId: 'bri', nominal: nominal(2_000_000), amount: rd(61_235) },
      { organizationId: 'mandiri', nominal: nominal(1_000_000), amount: rd(30_618) },
    ]);
    expect(result.total).toBe(rd(91_853));
  });

  it('pays a long first coupon by ACT/ACT ICMA over its quasi-periods', () => {
    // Issue 2027-01-08, first coupon 2027-09-15: 66 of the 181 days of 2026-09-15 → 2027-03-15, then one full period.
    // Rp1,000,000 × 6% / 2 × (1 + 66/181) = Rp30,000 + Rp10,939.23 → Rp40,939.
    const long = { ...terms('6', '2027-09-15'), issueDate: '2027-01-08' };
    expect(couponEntitlements(long, '2027-09-15', [{ organizationId: 'bri', nominal: nominal(1_000_000) }]).total).toBe(rd(40_939));
    // The next coupon is a regular period again.
    expect(couponEntitlements(long, '2028-03-15', [{ organizationId: 'bri', nominal: nominal(1_000_000) }]).total).toBe(rd(30_000));
  });

  it('pays a short first coupon for its share of the period', () => {
    // Issue 2027-01-08, first coupon 2027-03-15: Rp30,000 × 66/181 = Rp10,939.23 → Rp10,939.
    const short = { ...terms('6', '2027-03-15'), issueDate: '2027-01-08' };
    expect(couponEntitlements(short, '2027-03-15', [{ organizationId: 'bri', nominal: nominal(1_000_000) }]).total).toBe(rd(10_939));
  });

  it('refuses a date that is not on the coupon schedule', () => {
    expect(() => couponEntitlements(terms('6'), '2027-06-15', [])).toThrow(/not a coupon date/);
  });

  it('owes nothing to a beneficiary without a holding', () => {
    expect(couponEntitlements(terms('6'), '2027-09-15', [])).toEqual({ entitlements: [], total: '0' });
  });

  it('leaves out an Entitlement that rounds to Rp0, which the Fixed Coupon Module would refuse', () => {
    // Rp10 × 6% / 2 = Rp0.30 → Rp0; Rp1,000,000 → Rp30,000. A zero rate owes nobody anything.
    const holdings = [
      { organizationId: 'bri', nominal: nominal(1_000_000) },
      { organizationId: 'mandiri', nominal: nominal(10) },
    ];
    expect(couponEntitlements(terms('6'), '2027-09-15', holdings)).toEqual({ entitlements: [{ organizationId: 'bri', nominal: nominal(1_000_000), amount: rd(30_000) }], total: rd(30_000) });
    expect(couponEntitlements(terms('0'), '2027-09-15', holdings)).toEqual({ entitlements: [], total: '0' });
  });
});
