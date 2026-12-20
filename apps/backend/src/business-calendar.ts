/**
 * The Business Calendar (spec §6.6, §7.9) and the one business-day arithmetic every Organization computes dates with, so
 * that one calendar version yields one result everywhere. Business dates are WIB calendar dates, `YYYY-MM-DD`.
 */
export interface CalendarVersion {
  /** The calendar's business day center (spec §2.5). */
  identifier: 'IDJA';
  version: number;
  /** The first business date this version applies to. */
  effectiveDate: string;
  /** WIB. */
  timezone: 'Asia/Jakarta';
  /** ISO weekdays that are business days unless a holiday: 1 = Monday … 7 = Sunday. */
  businessDays: number[];
  holidays: { date: string; name: string }[];
  /** `HH:MM` WIB: when a settlement day's last warning starts, and with it the deadline of a Primary Award. */
  cutOffWarning: string;
}

const dayMs = 86_400_000;
const wibOffsetMs = 7 * 3_600_000; // WIB is UTC+7 all year

/** The WIB business date at an instant. */
export const wibDate = (at: Date) => new Date(at.getTime() + wibOffsetMs).toISOString().slice(0, 10);

export function isBusinessDay(calendar: CalendarVersion, date: string): boolean {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  return calendar.businessDays.includes(weekday) && !calendar.holidays.some((h) => h.date === date);
}

/**
 * The date `days` business days after `date`, or before it when negative: a T+2 settlement date is `addBusinessDays(c, trade, 2)`,
 * a Record Date two business days before a coupon is `addBusinessDays(c, coupon, -2)`. `date` itself need not be a business day.
 */
export function addBusinessDays(calendar: CalendarVersion, date: string, days: number): string {
  if (!calendar.businessDays.length) throw new Error('a calendar without business days has no business-day arithmetic');
  const step = Math.sign(days) * dayMs;
  let at = Date.parse(`${date}T00:00:00Z`);
  for (let left = Math.abs(days); left > 0; ) {
    at += step;
    if (isBusinessDay(calendar, new Date(at).toISOString().slice(0, 10))) left--;
  }
  return new Date(at).toISOString().slice(0, 10);
}

/** When a Primary Award that settles on `date` is dead: the start of that day's cut-off warning. */
export const settlementCutOff = (calendar: CalendarVersion, date: string) => new Date(`${date}T${calendar.cutOffWarning}:00+07:00`);

/** The version that applies on a business date: the latest one effective on or before it. */
export function versionInEffect(versions: readonly CalendarVersion[], date: string): CalendarVersion | undefined {
  return versions.filter((v) => v.effectiveDate <= date).reduce<CalendarVersion | undefined>((a, v) => (a && a.version > v.version ? a : v), undefined);
}
