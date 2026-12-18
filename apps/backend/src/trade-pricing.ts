// Secondary DvP amounts (spec §5.8, §2.5, AC-09.1, AC-09.3): what both banks compute off-ledger, each from the Series terms
// it reads from its own IPFS node, in exact arithmetic. SBN: Settlement Amount = N × P_clean / 100 + AI, accrued interest
// ACT/ACT ICMA since the last (quasi-)coupon date, rounded half up to whole sen; SRBI: no accrued interest. The principal
// must be whole sen, never rounded (the §2.5 rule Mock D-ETP applies to Awards). Ledger scale 4 (ADR-0003).
import { addMonths } from './bdt.ts';
import { addBusinessDays, type CalendarVersion } from './business-calendar.ts';
import { fetchVerified, type IpfsAdapter } from './ipfs.ts';

/** What a trade needs of a Series' approved terms. */
export interface SeriesTerms {
  interestType: 'ZERO_COUPON' | 'FIXED';
  issueDate: string;
  maturityDate: string;
  /** Fixed coupon only: annual rate in percent, paid semi-annually from the first coupon date. */
  couponRate?: string;
  firstCouponDate?: string;
  recordDateOffsetBusinessDays: number;
}

const dayMs = 86_400_000;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / dayMs;

/** A decimal string as an integer of 10^-scale units. */
const units = (value: string, scale: number) => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
};
const roundHalfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);

/** Semi-annual quasi-coupon dates: back from the first coupon date to the period holding the Issue Date, then on to Maturity. */
function schedule(t: SeriesTerms): string[] {
  const first = t.firstCouponDate!;
  const before: string[] = [];
  for (let k = 1; before[0] === undefined || before[0] > t.issueDate; k++) before.unshift(addMonths(first, -6 * k));
  const after = [first];
  while (after.at(-1)! < t.maturityDate) after.push(addMonths(first, 6 * after.length));
  return [...before, ...after];
}

/** The ACT/ACT ICMA accrual fraction from `start` to `end`, exact: per quasi-period, its days in range over its length. */
function accrual(dates: string[], start: string, end: string): { n: bigint; d: bigint } {
  let [n, d] = [0n, 1n];
  for (let i = 1; i < dates.length; i++) {
    const [from, to] = [dates[i - 1]!, dates[i]!];
    const accrued = days(from > start ? from : start, to < end ? to : end);
    if (accrued <= 0) continue;
    const length = BigInt(days(from, to));
    [n, d] = [n * length + BigInt(accrued) * d, d * length];
  }
  return { n, d };
}

/**
 * Accrued interest and Settlement Amount in raw ledger units, as decimal strings; null when Nominal × clean price is not
 * whole sen. `nominal` in rupiah, `cleanPrice` in percent with at most four decimals.
 */
export function tradeAmounts(t: SeriesTerms, settlementDate: string, nominal: string, cleanPrice: string): { accruedInterest: string; settlementAmount: string } | null {
  const product = BigInt(nominal) * units(cleanPrice, 4); // rupiah × 10^-4 percent: whole sen needs a multiple of 10,000
  if (product % 10_000n !== 0n) return null;
  const principal = product / 100n;
  let accrued = 0n;
  if (t.interestType === 'FIXED') {
    const dates = schedule(t);
    const since = settlementDate < t.firstCouponDate! ? t.issueDate : dates.filter((x) => x >= t.firstCouponDate! && x <= settlementDate).at(-1)!;
    const { n, d } = accrual(dates, since, settlementDate);
    // AI in sen = N × rate / 100 / 2 × n / d × 100, the rate in 10^-6 percent.
    accrued = roundHalfUp(BigInt(nominal) * units(t.couponRate!, 6) * n, 2n * 10n ** 6n * d) * 100n;
  }
  return { accruedInterest: accrued.toString(), settlementAmount: (principal + accrued).toString() };
}

/**
 * How far a trade priced cum-coupon may run (spec §5.8 ex-coupon invariant 1): until the checkpoint of the next coupon's
 * Record Date, 00:00 WIB on the day after it. 'ex-coupon' when the settlement date is past that Record Date; null for a
 * Series without coupons.
 */
export function cumCouponBound(t: SeriesTerms, calendar: CalendarVersion, settlementDate: string): { checkpoint: Date } | 'ex-coupon' | null {
  if (t.interestType !== 'FIXED') return null;
  const coupon = schedule(t).find((x) => x >= t.firstCouponDate! && x >= settlementDate);
  if (!coupon) return 'ex-coupon';
  const recordDate = addBusinessDays(calendar, coupon, -t.recordDateOffsetBusinessDays);
  if (settlementDate > recordDate) return 'ex-coupon';
  return { checkpoint: new Date(Date.parse(`${recordDate}T00:00:00+07:00`) + dayMs) };
}

const element = (xml: string, path: string) => new RegExp(`<${path}>([^<]*)<`).exec(xml)?.[1];

/** A Series' terms from its Terms Manifest and BDT document, both fetched from this Organization's IPFS node and checked against their CIDs. */
export async function seriesTerms(ipfs: IpfsAdapter, termsManifestCid: string): Promise<SeriesTerms> {
  const read = async (cid: string) => new TextDecoder().decode(await fetchVerified(ipfs, cid));
  const manifest = JSON.parse(await read(termsManifestCid)) as { bdtCid?: string; extensionTerms?: { recordDateOffsetBusinessDays?: number } };
  if (!manifest.bdtCid) throw new Error('the Terms Manifest names no BDT document');
  const bdt = await read(manifest.bdtCid);
  const [interestType, issueDate, maturityDate] = [element(bdt, 'InterestType'), element(bdt, 'IssueDate'), element(bdt, 'MaturityDate')];
  if ((interestType !== 'ZERO_COUPON' && interestType !== 'FIXED') || !issueDate || !maturityDate) throw new Error('the BDT document lacks the interest type, Issue Date or Maturity');
  const terms: SeriesTerms = { interestType, issueDate, maturityDate, recordDateOffsetBusinessDays: manifest.extensionTerms?.recordDateOffsetBusinessDays ?? 0 };
  if (interestType === 'FIXED') {
    terms.couponRate = element(bdt, 'InterestRate');
    terms.firstCouponDate = element(bdt, 'FirstPayment><PaymentDate');
    if (!terms.couponRate || !terms.firstCouponDate) throw new Error('the BDT document lacks the coupon rate or first coupon date');
  }
  return terms;
}
