// The Series' approved calculation convention (spec §2.5, Terms Manifest; decisions of 2026-12-18): the price a yield
// gives on the settlement date, and the cash an Award settles for. Ledger scale 4, whole sen (ADR-0003).

/** What an Auction carries of its Series' terms: the convention, its dates and, for a fixed coupon Series, the coupon. */
export interface Convention {
  type: 'true-discount-act-360' | 'fixed-coupon-act-act-icma';
  issueDate: string;
  maturityDate: string;
  /** Fixed coupon only: annual rate in percent, paid semi-annually from the first coupon date. */
  couponRate?: string;
  firstCouponDate?: string;
}

const dayMs = 86_400_000;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / dayMs;

function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

/** A decimal string as an integer of 10^-scale units. */
const units = (value: string, scale: number) => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
};

/** n / d rounded half up, for non-negative n and positive d. */
const roundHalfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);

/** Why the convention cannot hold, or null. */
export function conventionProblem(c: Convention): string | null {
  const coupon = c.type === 'fixed-coupon-act-act-icma';
  if (coupon !== (c.couponRate !== undefined && c.firstCouponDate !== undefined)) return 'Only a fixed coupon convention names its coupon rate and first coupon date';
  if (!(c.maturityDate > c.issueDate)) return 'Maturity must be after the Issue Date';
  if (coupon && !(c.firstCouponDate! > c.issueDate && c.firstCouponDate! <= c.maturityDate)) return 'The first coupon date must fall after the Issue Date';
  return null;
}

/**
 * The quasi-coupon schedule of a fixed coupon Series: semi-annual dates back from the first coupon date to the period
 * holding the Issue Date (a long first coupon spans more than one), then forward to Maturity.
 */
function schedule(c: Convention): string[] {
  const first = c.firstCouponDate!;
  const before: string[] = [];
  for (let k = 1; before[0] === undefined || before[0] > c.issueDate; k++) before.unshift(addMonths(first, -6 * k));
  const after = [first];
  while (after.at(-1)! < c.maturityDate) after.push(addMonths(first, 6 * after.length));
  return [...before, ...after];
}

/**
 * The accrual fraction ACT/ACT ICMA from `start` to `end`, exact: over each quasi-period, the days of it between the two
 * over its length. A full regular period is 1; a long first coupon is more.
 */
function accrual(dates: string[], start: string, end: string): { n: bigint; d: bigint } {
  let n = 0n;
  let d = 1n;
  for (let i = 1; i < dates.length; i++) {
    const [from, to] = [dates[i - 1]!, dates[i]!];
    const accrued = days(from > start ? from : start, to < end ? to : end);
    if (accrued <= 0) continue;
    const length = BigInt(days(from, to));
    [n, d] = [n * length + BigInt(accrued) * d, d * length];
  }
  return { n, d };
}

/** Accrued interest runs from the Issue Date until the first coupon, then from the last coupon date. */
const accruedSince = (c: Convention, dates: string[], settlement: string) =>
  settlement < c.firstCouponDate! ? c.issueDate : dates.filter((t) => t >= c.firstCouponDate! && t <= settlement).at(-1)!;

/** The clean price in percent, in ten-thousandths (scale 4, half up), that `yieldValue` gives on `settlement`. */
export function priceFromYield(c: Convention, settlement: string, yieldValue: string): bigint {
  const y = units(yieldValue, 4); // ten-thousandths of a percent
  if (c.type === 'true-discount-act-360') {
    // P = 100 / (1 + y × d / 360): exact, P × 10^4 = 36 × 10^13 / (36 × 10^7 + y × d).
    return roundHalfUp(36n * 10n ** 13n, 36n * 10n ** 7n + y * BigInt(days(settlement, c.maturityDate)));
  }
  // ICMA: the cash flows discounted at y / 2 per quasi-period, the first from the fraction of the period to come.
  // ponytail: binary floating point for the fractional power, then rounded to scale 4; exact rationals cannot express it.
  const dates = schedule(c);
  const next = dates.findIndex((t) => t > settlement);
  const w = days(settlement, dates[next]!) / days(dates[next - 1]!, dates[next]!);
  const rate = Number(c.couponRate) / 2;
  const v = 1 / (1 + Number(yieldValue) / 200);
  const share = ({ n, d }: { n: bigint; d: bigint }) => Number(n) / Number(d);
  const firstCoupon = dates.indexOf(c.firstCouponDate!);
  let dirty = 0;
  for (let i = Math.max(next, firstCoupon); i < dates.length; i++) {
    const flow = i === firstCoupon ? rate * share(accrual(dates, c.issueDate, c.firstCouponDate!)) : rate;
    dirty += (flow + (i === dates.length - 1 ? 100 : 0)) * v ** (w + i - next);
  }
  const accrued = rate * share(accrual(dates, accruedSince(c, dates, settlement), settlement));
  return BigInt(Math.round((dirty - accrued) * 10_000));
}

/**
 * The RD an Award settles for, in raw ledger units (scale 4): Nominal × price / 100, plus for a fixed coupon Series the
 * accrued interest to the settlement date rounded half up to whole sen; null when Nominal × price is not whole sen.
 */
export function settlementAmount(c: Convention, settlement: string, nominal: string, price: string): bigint | null {
  // Rupiah × ten-thousandths of a percent: whole sen of RD (100 raw units) needs a multiple of 10,000.
  const product = BigInt(nominal) * units(price, 4);
  if (product % 10_000n !== 0n) return null;
  const principal = product / 100n;
  if (c.type !== 'fixed-coupon-act-act-icma') return principal;
  const dates = schedule(c);
  const { n, d } = accrual(dates, accruedSince(c, dates, settlement), settlement);
  // AI in sen = Nominal × rate / 100 / 2 × n / d × 100, the rate in 10^-6 percent.
  const sen = roundHalfUp(BigInt(nominal) * units(c.couponRate!, 6) * n, 2n * 10n ** 6n * d);
  return principal + sen * 100n;
}
