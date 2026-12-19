// The Series' approved calculation convention (spec §2.5, Terms Manifest; decisions of 2026-12-18): the price a yield
// gives on the settlement date, and the cash an Award settles for. Ledger scale 4, whole sen (ADR-0003). Shared by
// Mock D-ETP and the bank that checks an Award against its own bid; plain JavaScript (types in convention.d.ts) so it
// runs from node_modules in a deployed image, where Node does not strip types.

const dayMs = 86_400_000;
const days = (from, to) => (Date.parse(to) - Date.parse(from)) / dayMs;

function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

/** A decimal string as an integer of 10^-scale units; more decimals than the scale holds are refused, never cut. */
const units = (value, scale) => {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > scale) throw new RangeError(`${value} has more than ${scale} decimals`);
  return BigInt(whole + fraction.padEnd(scale, '0'));
};

/** A price or yield in percent as an integer of hundred-thousandths (five decimals), compared and multiplied exactly. */
export const percentUnits = (value) => units(value, 5);

/** Hundred-thousandths of a percent back to a percent string. */
export const formatPercent = (value) => `${value / 100_000n}.${(value % 100_000n).toString().padStart(5, '0')}`;

/** n / d rounded half up, for non-negative n and positive d. */
const roundHalfUp = (n, d) => (2n * n + d) / (2n * d);

/** Why the convention cannot hold, or null. */
export function conventionProblem(c) {
  const coupon = c.type === 'fixed-coupon-act-act-icma';
  if (coupon !== (c.couponRate !== undefined && c.firstCouponDate !== undefined)) return 'Only a fixed coupon convention names its coupon rate and first coupon date';
  if (!(c.maturityDate > c.issueDate)) return 'Maturity must be after the Issue Date';
  if (coupon && !(c.firstCouponDate > c.issueDate && c.firstCouponDate <= c.maturityDate)) return 'The first coupon date must fall after the Issue Date';
  return null;
}

/**
 * The quasi-coupon schedule of a fixed coupon Series: semi-annual dates back from the first coupon date to the period
 * holding the Issue Date (a long first coupon spans more than one), then forward to Maturity.
 */
function schedule(c) {
  const first = c.firstCouponDate;
  const before = [];
  for (let k = 1; before[0] === undefined || before[0] > c.issueDate; k++) before.unshift(addMonths(first, -6 * k));
  const after = [first];
  while (after.at(-1) < c.maturityDate) after.push(addMonths(first, 6 * after.length));
  return [...before, ...after];
}

/**
 * The accrual fraction ACT/ACT ICMA from `start` to `end`, exact: over each quasi-period, the days of it between the two
 * over its length. A full regular period is 1; a long first coupon is more.
 */
function accrual(dates, start, end) {
  let n = 0n;
  let d = 1n;
  for (let i = 1; i < dates.length; i++) {
    const [from, to] = [dates[i - 1], dates[i]];
    const accrued = days(from > start ? from : start, to < end ? to : end);
    if (accrued <= 0) continue;
    const length = BigInt(days(from, to));
    [n, d] = [n * length + BigInt(accrued) * d, d * length];
  }
  return { n, d };
}

/** Accrued interest runs from the Issue Date until the first coupon, then from the last coupon date. */
const accruedSince = (c, dates, settlement) =>
  settlement < c.firstCouponDate ? c.issueDate : dates.filter((t) => t >= c.firstCouponDate && t <= settlement).at(-1);

/** The clean price in percent, in hundred-thousandths (five decimals, half up), that `yieldValue` gives on `settlement`. */
export function priceFromYield(c, settlement, yieldValue) {
  const y = percentUnits(yieldValue);
  if (c.type === 'true-discount-act-360') {
    // P = 100 / (1 + y × d / 360): exact, P × 10^5 = 36 × 10^15 / (36 × 10^8 + y × d).
    return roundHalfUp(36n * 10n ** 15n, 36n * 10n ** 8n + y * BigInt(days(settlement, c.maturityDate)));
  }
  // ICMA: the cash flows discounted at y / 2 per quasi-period, the first from the fraction of the period to come.
  // ponytail: binary floating point for the fractional power, then rounded to five decimals; exact rationals cannot express it.
  const dates = schedule(c);
  const next = dates.findIndex((t) => t > settlement);
  const w = days(settlement, dates[next]) / days(dates[next - 1], dates[next]);
  const rate = Number(c.couponRate) / 2;
  const v = 1 / (1 + Number(yieldValue) / 200);
  const share = ({ n, d }) => Number(n) / Number(d);
  const firstCoupon = dates.indexOf(c.firstCouponDate);
  let dirty = 0;
  for (let i = Math.max(next, firstCoupon); i < dates.length; i++) {
    const flow = i === firstCoupon ? rate * share(accrual(dates, c.issueDate, c.firstCouponDate)) : rate;
    dirty += (flow + (i === dates.length - 1 ? 100 : 0)) * v ** (w + i - next);
  }
  const accrued = rate * share(accrual(dates, accruedSince(c, dates, settlement), settlement));
  return BigInt(Math.round((dirty - accrued) * 100_000));
}

/**
 * The RD an Award settles for, in raw ledger units (scale 4): Nominal × price / 100, plus for a fixed coupon Series the
 * accrued interest to the settlement date rounded half up to whole sen; null when Nominal × price is not whole sen.
 */
export function settlementAmount(c, settlement, nominal, price) {
  // Rupiah × hundred-thousandths of a percent: whole sen of RD (100 raw units) needs a multiple of 100,000.
  const product = BigInt(nominal) * percentUnits(price);
  if (product % 100_000n !== 0n) return null;
  const principal = product / 1_000n;
  if (c.type !== 'fixed-coupon-act-act-icma') return principal;
  const dates = schedule(c);
  const { n, d } = accrual(dates, accruedSince(c, dates, settlement), settlement);
  // AI in sen = Nominal × rate / 100 / 2 × n / d × 100, the rate in 10^-6 percent.
  const sen = roundHalfUp(BigInt(nominal) * units(c.couponRate, 6) * n, 2n * 10n ** 6n * d);
  return principal + sen * 100n;
}
