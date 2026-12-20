// Secondary DvP amounts (spec §5.8, §2.5, AC-09.1, AC-09.3): what both banks compute off-ledger, each from the Series terms
// it reads from its own IPFS node, in exact arithmetic. SBN: Settlement Amount = N × P_clean / 100 + AI, accrued interest
// ACT/ACT ICMA since the last (quasi-)coupon date, rounded half up to whole sen; SRBI: no accrued interest. The principal
// must be whole sen, never rounded (the §2.5 rule Mock D-ETP applies to Awards). Ledger scale 4 (ADR-0003). The arithmetic is
// @rd-v2/convention's, the one Mock D-ETP prices Awards with.
import { settlementAmount, type Convention } from '@rd-v2/convention';
import { couponDates } from './bdt.ts';
import { addBusinessDays, type CalendarVersion } from './business-calendar.ts';
import { fetchVerified, type IpfsAdapter } from './ipfs.ts';

/** What a trade needs of a Series' approved terms. */
export interface SeriesTerms extends Omit<Convention, 'type'> {
  interestType: 'ZERO_COUPON' | 'FIXED';
  recordDateOffsetBusinessDays: number;
}

const dayMs = 86_400_000;
const conventionOf = (t: SeriesTerms): Convention => ({ ...t, type: t.interestType === 'FIXED' ? 'fixed-coupon-act-act-icma' : 'true-discount-act-360' });

/**
 * Accrued interest and Settlement Amount in raw ledger units, as decimal strings; null when Nominal × clean price is not
 * whole sen. `nominal` in rupiah, `cleanPrice` in percent with at most five decimals.
 */
export function tradeAmounts(t: SeriesTerms, settlementDate: string, nominal: string, cleanPrice: string): { accruedInterest: string; settlementAmount: string } | null {
  const amount = settlementAmount(conventionOf(t), settlementDate, nominal, cleanPrice);
  if (amount === null) return null;
  // The discount convention settles for the principal alone.
  const principal = settlementAmount({ ...conventionOf(t), type: 'true-discount-act-360' }, settlementDate, nominal, cleanPrice)!;
  return { accruedInterest: (amount - principal).toString(), settlementAmount: amount.toString() };
}

/**
 * How far a trade priced cum-coupon may run (spec §5.8 ex-coupon invariant 1): until the checkpoint of the next coupon's
 * Record Date, 00:00 WIB on the day after it. 'ex-coupon' when the settlement date is past that Record Date; null for a
 * Series without coupons.
 */
export function cumCouponBound(t: SeriesTerms, calendar: CalendarVersion, settlementDate: string): { checkpoint: Date } | 'ex-coupon' | null {
  if (t.interestType !== 'FIXED') return null;
  const coupon = couponDates(t.firstCouponDate!, t.maturityDate).find((x) => x >= settlementDate);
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
