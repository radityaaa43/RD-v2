import { describe, expect, it } from 'vitest';
import { addBusinessDays, versionInEffect, wibDate, type CalendarVersion } from '../src/business-calendar.ts';

const calendar = (version: number, effectiveDate: string, holidays: string[] = []): CalendarVersion => ({
  identifier: 'IDJA',
  version,
  effectiveDate,
  timezone: 'Asia/Jakarta',
  businessDays: [1, 2, 3, 4, 5],
  cutOffWarning: '23:59',
  holidays: holidays.map((date) => ({ date, name: 'Holiday' })),
});

// Worked examples on the real 2026/2027 calendar: 2026-12-25 and 2027-01-01 are Fridays.
const yearEnd = calendar(1, '2026-01-02', ['2026-12-25', '2027-01-01']);

describe('business-day arithmetic', () => {
  it('puts a T+2 settlement date past a holiday and a weekend', () => {
    expect(addBusinessDays(yearEnd, '2026-12-24', 2)).toBe('2026-12-29');
  });

  it('puts a Record Date two business days before a coupon, past a weekend and a holiday', () => {
    expect(addBusinessDays(yearEnd, '2027-01-04', -2)).toBe('2026-12-30');
  });

  it('counts from a day that is not a business day', () => {
    expect(addBusinessDays(yearEnd, '2026-12-26', 1)).toBe('2026-12-28');
  });

  it('gives another result under a calendar without those holidays', () => {
    expect(addBusinessDays(calendar(1, '2026-01-02'), '2026-12-24', 2)).toBe('2026-12-28');
  });

  it('honours the business days of the week a version names', () => {
    const sixDays = { ...yearEnd, businessDays: [1, 2, 3, 4, 5, 6] };

    expect(addBusinessDays(sixDays, '2026-12-24', 2)).toBe('2026-12-28');
  });
});

describe('the version in effect', () => {
  const versions = [calendar(1, '2026-01-02'), calendar(2, '2026-12-21'), calendar(3, '2026-12-21')];

  it('is the latest version effective on or before the date', () => {
    expect(versionInEffect(versions, '2026-12-18')?.version).toBe(1);
    expect(versionInEffect(versions, '2026-12-21')?.version).toBe(3);
  });

  it('does not exist before the first version takes effect', () => {
    expect(versionInEffect(versions, '2026-01-01')).toBeUndefined();
  });
});

describe('the WIB business date', () => {
  it('is the date in Jakarta, seven hours ahead of UTC', () => {
    expect(wibDate(new Date('2026-12-18T16:59:59Z'))).toBe('2026-12-18');
    expect(wibDate(new Date('2026-12-18T17:00:00Z'))).toBe('2026-12-19');
  });
});
