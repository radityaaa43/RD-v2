/** What an Auction carries of its Series' terms: the convention, its dates and, for a fixed coupon Series, the coupon. */
export interface Convention {
  type: 'true-discount-act-360' | 'fixed-coupon-act-act-icma';
  issueDate: string;
  maturityDate: string;
  /** Fixed coupon only: annual rate in percent, paid semi-annually from the first coupon date. */
  couponRate?: string;
  firstCouponDate?: string;
}

/** Why the convention cannot hold, or null. */
export function conventionProblem(c: Convention): string | null;

/** A price or yield in percent as an integer of hundred-thousandths (five decimals); throws on more decimals. */
export function percentUnits(value: string): bigint;

/** Hundred-thousandths of a percent back to a percent string. */
export function formatPercent(value: bigint): string;

/** The clean price in percent, in hundred-thousandths (five decimals, half up), that `yieldValue` gives on `settlement`. */
export function priceFromYield(c: Convention, settlement: string, yieldValue: string): bigint;

/**
 * The RD an Award settles for, in raw ledger units (scale 4): Nominal × price / 100, plus for a fixed coupon Series the
 * accrued interest to the settlement date rounded half up to whole sen; null when Nominal × price is not whole sen.
 */
export function settlementAmount(c: Convention, settlement: string, nominal: string, price: string): bigint | null;
