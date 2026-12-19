// The Coupon Entitlement calculation (spec §5.9, AC-10.2), off-ledger, per beneficiary Organization: C = N × r / f for a
// regular period, ACT/ACT ICMA for an irregular first coupon. Exact integer arithmetic: holdings are aggregated per
// beneficiary before rounding, each beneficiary's amount is rounded to whole rupiah (up to Rp0.50 down, above up), and the
// event total is the sum of the rounded amounts. Amounts are raw ledger units (ADR-0003, scale 4).
import { addMonths, couponDates } from './bdt.ts';

/** What the calculation reads of a fixed coupon Series' approved terms. */
export interface CouponTerms {
  issueDate: string;
  firstCouponDate: string;
  maturityDate: string;
  /** Annual rate in percent. */
  couponRate: string;
  /** The Product's payment frequency (its Terms Manifest / BDT document). */
  couponFrequency: string;
  /** The Product's rounding rule (Terms Manifest extension terms). */
  couponRounding: string;
}

// ponytail: the coupon schedule (bdt.ts couponDates) is semi-annual only; another frequency needs it generalized first.
const paymentsPerYearOf: Record<string, bigint> = { 'semi-annual': 2n };
/** Up to Rp0.50 down, above up, per beneficiary per event (spec §5.9). */
const implementedRounding = 'whole-rupiah-per-beneficiary-half-down';
const unitsPerRupiah = 10_000n;
const dayMs = 86_400_000;
const days = (from: string, to: string) => BigInt((Date.parse(to) - Date.parse(from)) / dayMs);

/**
 * The coupon of `couponDate` as a share of a regular period, n / d: 1 for a regular period; for the first coupon, the days
 * from the Issue Date over each quasi-period it spans (a long first coupon spans more than one).
 */
function periodShare(t: CouponTerms, couponDate: string): { n: bigint; d: bigint } {
  if (!couponDates(t.firstCouponDate, t.maturityDate).includes(couponDate)) throw new Error(`${couponDate} is not a coupon date of the Series`);
  if (couponDate !== t.firstCouponDate) return { n: 1n, d: 1n };
  let [n, d] = [0n, 1n];
  for (let k = 1; ; k++) {
    const [from, to] = [addMonths(t.firstCouponDate, -6 * k), addMonths(t.firstCouponDate, -6 * (k - 1))];
    if (to <= t.issueDate) break;
    const length = days(from, to);
    const accrued = days(from > t.issueDate ? from : t.issueDate, to);
    [n, d] = [n * length + accrued * d, d * length];
  }
  return { n, d };
}

/** Rate in percent as an integer of 10^-6 percent (the Series terms allow six decimals). */
const rateUnits = (rate: string) => {
  const [whole, fraction = ''] = rate.split('.');
  return BigInt(whole! + fraction.padEnd(6, '0'));
};

export interface Holding {
  organizationId: string;
  /** DFABI Nominal, raw ledger units. */
  nominal: string;
}

/** Each beneficiary Organization's Entitlement for one Coupon Event, by Organization id, and the event total. */
export function couponEntitlements(terms: CouponTerms, couponDate: string, holdings: Holding[]) {
  const paymentsPerYear = paymentsPerYearOf[terms.couponFrequency];
  if (!paymentsPerYear) throw new Error(`coupon frequency ${terms.couponFrequency} is not implemented`);
  if (terms.couponRounding !== implementedRounding) throw new Error(`coupon rounding ${terms.couponRounding} is not implemented`);
  const share = periodShare(terms, couponDate);
  const byOrganization = new Map<string, bigint>();
  for (const h of holdings) byOrganization.set(h.organizationId, (byOrganization.get(h.organizationId) ?? 0n) + BigInt(h.nominal));
  // Rupiah = raw / 10^4 × rate / (10^6 × 100) / f × n / d.
  const denominator = unitsPerRupiah * 100_000_000n * paymentsPerYear * share.d;
  const entitlements = [...byOrganization]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([organizationId, nominal]) => {
      const numerator = nominal * rateUnits(terms.couponRate) * share.n;
      const rupiah = numerator / denominator + (2n * (numerator % denominator) > denominator ? 1n : 0n);
      return { organizationId, nominal: String(nominal), amount: String(rupiah * unitsPerRupiah) };
    })
    // Rp0 is owed to nobody: the Fixed Coupon Module refuses a zero Entitlement.
    .filter((e) => e.amount !== '0');
  return { entitlements, total: String(entitlements.reduce((sum, e) => sum + BigInt(e.amount), 0n)) };
}
