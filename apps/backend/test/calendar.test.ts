import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addBusinessDays } from '../src/business-calendar.ts';
import { checkCalendarVersion } from '../src/calendar.ts';
import { call, clock, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { startStack, type Session } from './stack.ts';

const weekdays = [1, 2, 3, 4, 5];
const cutOffWarning = '16:00';
const christmas = { date: '2026-12-25', name: 'Hari Raya Natal' };
const newYear = { date: '2027-01-01', name: 'Tahun Baru Masehi' };

// BI's Business Calendar under maker-checker (spec §7.9, #85).
describe("BI's Business Calendar", () => {
  const clock = { at: new Date('2026-12-18T03:00:00Z'), now: () => clock.at }; // Friday 10:00 WIB
  let bi: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  beforeAll(async () => {
    bi = await startStack('bi', { now: () => clock.now() });
    [operator, approver] = await Promise.all([bi.signIn('bi.operator'), bi.signIn('bi.approver')]);
  });
  afterAll(() => bi?.stop());

  const propose = (body: object = { businessDays: weekdays, holidays: [christmas], cutOffWarning }, session = operator) =>
    bi.app.inject({ method: 'POST', url: '/v1/calendar-changes', ...session, payload: body });
  const decide = (id: string, decision: 'approve' | 'reject', session = approver) =>
    bi.app.inject({ method: 'POST', url: `/v1/calendar-changes/${id}/${decision}`, ...session });
  const read = (url: string, session = operator) => bi.app.inject({ method: 'GET', url, cookies: session.cookies });
  const approved = async (body?: object) => (await decide((await propose(body)).json().id, 'approve')).json();

  it('lets a BI Operator propose a change and a BI Approver approve it into a version that takes effect the next business day', async () => {
    const proposed = await propose();
    expect(proposed.statusCode).toBe(201);
    expect(proposed.json()).toMatchObject({ status: 'pending', makerId: operator.user.id, version: null, businessDays: weekdays, holidays: [christmas], cutOffWarning });

    const res = await decide(proposed.json().id, 'approve');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'approved', checkerId: approver.user.id, version: 1 });
    expect((await read('/v1/calendar-versions/1')).json()).toEqual({
      identifier: 'IDJA',
      version: 1,
      effectiveDate: '2026-12-21', // the Monday after Friday 18 December
      timezone: 'Asia/Jakarta',
      businessDays: weekdays,
      holidays: [christmas],
      cutOffWarning: '16:00',
      acknowledgedBy: [],
    });
  });

  it('takes the business date in WIB: approved on Saturday morning in Jakarta, still effective on Monday', async () => {
    clock.at = new Date('2026-12-18T20:00:00Z'); // Saturday 03:00 WIB, still Friday in UTC
    try {
      const { version } = await approved();

      expect((await read(`/v1/calendar-versions/${version}`)).json().effectiveDate).toBe('2026-12-21');
    } finally {
      clock.at = new Date('2026-12-18T03:00:00Z');
    }
  });

  it('counts the next business day with the version in effect, skipping its holidays', async () => {
    clock.at = new Date('2026-12-24T03:00:00Z'); // Thursday; Friday 25 December is a holiday in force
    try {
      const { version } = await approved({ businessDays: weekdays, holidays: [christmas, newYear], cutOffWarning });

      expect((await read(`/v1/calendar-versions/${version}`)).json().effectiveDate).toBe('2026-12-28');
      expect((await read('/v1/calendar-versions/current')).json().version).toBe(version - 1); // not yet in effect
    } finally {
      clock.at = new Date('2026-12-18T03:00:00Z');
    }
  });

  it('serves the current version and every historical one', async () => {
    clock.at = new Date('2026-12-28T03:00:00Z');
    try {
      const current = (await read('/v1/calendar-versions/current')).json();
      const all = (await read('/v1/calendar-versions?limit=100')).json().items.map((v: { version: number }) => v.version);

      expect(current).toMatchObject({ effectiveDate: '2026-12-28', holidays: [christmas, newYear] });
      expect(all).toEqual([...Array(current.version).keys()].map((i) => i + 1));
      expect((await read('/v1/calendar-versions/1')).json().holidays).toEqual([christmas]);
    } finally {
      clock.at = new Date('2026-12-18T03:00:00Z');
    }
  });

  it('lets a BI Approver reject a change, which creates no version', async () => {
    const before = (await read('/v1/calendar-versions?limit=100')).json().items.length;

    const res = await decide((await propose()).json().id, 'reject');

    expect(res.json()).toMatchObject({ status: 'rejected', version: null });
    expect((await read('/v1/calendar-versions?limit=100')).json().items).toHaveLength(before);
  });

  it('binds a decision to one change: a decided change cannot be decided again', async () => {
    const { id } = (await propose()).json();
    await decide(id, 'reject');

    expect((await decide(id, 'approve')).json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:calendar-change-decided' });
  });

  it('refuses a proposal to a checker and a decision to a maker', async () => {
    const { id } = (await propose()).json();

    expect((await propose(undefined, approver)).statusCode).toBe(403);
    expect((await decide(id, 'approve', operator)).statusCode).toBe(403);
  });

  it('never lets a User approve their own proposal, even holding both roles', async () => {
    await bi.pool.query(`INSERT INTO user_role VALUES ($1, 'bi.approver')`, [operator.user.id]);
    try {
      const both = await bi.signIn('bi.operator');
      const { id } = (await propose(undefined, both)).json();

      expect((await decide(id, 'approve', both)).json()).toMatchObject({ status: 403, type: 'urn:rd-v2:problem:own-instruction' });
    } finally {
      await bi.pool.query(`DELETE FROM user_role WHERE user_id = $1 AND role = 'bi.approver'`, [operator.user.id]);
    }
  });

  it('lists pending changes for the checker', async () => {
    const { id } = (await propose()).json();

    const items = (await read('/v1/calendar-changes?limit=100', approver)).json().items;

    expect(items).toContainEqual(expect.objectContaining({ id, status: 'pending' }));
  });

  it.each([
    ['a weekday outside 1–7', { businessDays: [0, 1], holidays: [], cutOffWarning }],
    ['a repeated weekday', { businessDays: [1, 1], holidays: [], cutOffWarning }],
    ['no business day', { businessDays: [], holidays: [], cutOffWarning }],
    ['a holiday that is not a date', { businessDays: weekdays, holidays: [{ date: '25-12-2026', name: 'Natal' }], cutOffWarning }],
    ['a holiday without a name', { businessDays: weekdays, holidays: [{ date: '2026-12-25' }], cutOffWarning }],
    ['no cut-off warning time', { businessDays: weekdays, holidays: [] }],
    ['a cut-off warning that is no time of day', { businessDays: weekdays, holidays: [], cutOffWarning: '24:00' }],
    ['an effective date chosen by the maker', { businessDays: weekdays, holidays: [], cutOffWarning, effectiveDate: '2026-12-19' }],
  ])('refuses a proposal with %s', async (_, body) => {
    expect((await propose(body)).statusCode).toBe(400);
  });

  it('refuses an unknown version', async () => {
    expect((await read('/v1/calendar-versions/999')).json()).toMatchObject({ status: 404, type: 'urn:rd-v2:problem:calendar-version-not-found' });
  });
});

// Distribution of each version from BI to every bank, and the shared calendarVersion check (spec §7.9, #85).
describe('Business Calendar distribution between BI and Bank BRI', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  let bi: Awaited<ReturnType<typeof startPeerStack>>;
  let bri: Awaited<ReturnType<typeof startPeerStack>>;
  let operator: Session;
  let approver: Session;
  let briViewer: Session;

  beforeAll(async () => {
    [bi, bri] = await Promise.all([startPeerStack('bi', biCreds), startPeerStack('bank', briCreds)]);
    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    [operator, approver, briViewer] = await Promise.all([bi.stack.signIn('bi.operator'), bi.stack.signIn('bi.approver'), bri.stack.signIn('bank.viewer')]);
  });
  afterAll(() => Promise.all([bi?.stop(), bri?.stop()]));

  /** BI's maker proposes and BI's checker approves at an instant; returns the new version number. Messages travel in real time. */
  const approveAt = async (at: string, holidays: object[]) => {
    clock.offsetMs = Date.parse(at) - Date.now();
    try {
      const { id } = (await bi.stack.app.inject({ method: 'POST', url: '/v1/calendar-changes', ...operator, payload: { businessDays: weekdays, holidays, cutOffWarning } })).json();
      return (await bi.stack.app.inject({ method: 'POST', url: `/v1/calendar-changes/${id}/approve`, ...approver })).json().version as number;
    } finally {
      clock.offsetMs = 0;
    }
  };
  const versionsAtBri = async () =>
    (await bri.stack.app.inject({ method: 'GET', url: '/v1/calendar-versions?limit=100', cookies: briViewer.cookies })).json().items;
  const versionAtBi = async (version: number) =>
    (await bi.stack.app.inject({ method: 'GET', url: `/v1/calendar-versions/${version}`, cookies: operator.cookies })).json();

  it('sends each version as a signed calendar.version message to every bank in its peer directory; Bank BRI stores it and acknowledges it', async () => {
    await bi.reloadPeers([peerEntry(briCreds, bri.url), peerEntry(credentials('mandiri'), 'https://127.0.0.1:1')]);
    const version = await approveAt('2026-12-18T03:00:00Z', [christmas]);

    const sent = await bi.deliver();
    expect(sent.delivered).toHaveLength(1); // to Bank BRI
    expect(sent.retrying).toHaveLength(1); // to Bank Mandiri, not reachable in this test; Bank BCA is no peer here
    await bi.reloadPeers([peerEntry(briCreds, bri.url)]);
    expect(await bri.process()).toBe(1);

    expect(await versionsAtBri()).toEqual([
      { identifier: 'IDJA', version, effectiveDate: '2026-12-21', timezone: 'Asia/Jakarta', businessDays: weekdays, holidays: [christmas], cutOffWarning, acknowledgedBy: [] },
    ]);
    expect((await bri.deliver()).delivered).toHaveLength(1);
    expect(await bi.process()).toBe(1);
    expect((await versionAtBi(version)).acknowledgedBy).toEqual(['bri']);
  });

  it('accepts a calendarVersion that is the version in effect on the business date, and refuses any other', async () => {
    const second = await approveAt('2026-12-28T03:00:00Z', [christmas, newYear]); // effective Tuesday 29 December
    await bi.deliver();
    await bri.process();
    const check = (calendarVersion: number, businessDate: string) => checkCalendarVersion(bri.messaging, { calendarVersion, businessDate });

    expect(await check(1, '2026-12-28')).toBe('valid');
    expect(await check(second, '2026-12-28')).toBe('mismatch'); // not yet in effect
    expect(await check(second, '2026-12-29')).toBe('valid');
    expect(await check(1, '2026-12-29')).toBe('mismatch'); // superseded
    expect(await check(1, '2026-12-01')).toBe('mismatch'); // before any version
  });

  it('fetches from BI a version Bank BRI does not hold before validating against it', async () => {
    const third = await approveAt('2026-12-29T03:00:00Z', [christmas, newYear, { date: '2027-02-17', name: 'Tahun Baru Imlek' }]); // not delivered

    expect(await checkCalendarVersion(bri.messaging, { calendarVersion: third, businessDate: '2026-12-30' })).toBe('valid');
    expect((await versionsAtBri()).map((v: { version: number }) => v.version)).toContain(third);
  });

  it('refuses a version BI does not know, and fails without a verdict while BI cannot be reached, even for a version it holds', async () => {
    expect(await checkCalendarVersion(bri.messaging, { calendarVersion: 99, businessDate: '2026-12-30' })).toBe('mismatch');

    await bri.reloadPeers([peerEntry(biCreds, 'https://127.0.0.1:1')]);
    try {
      await expect(checkCalendarVersion(bri.messaging, { calendarVersion: 1, businessDate: '2026-12-24' })).rejects.toThrow();
    } finally {
      await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    }
  });

  it('refuses a superseded version while the version replacing it is still on its way from BI', async () => {
    const held = await approveAt('2026-12-29T03:00:00Z', [christmas, newYear]);
    await bi.deliver();
    await bri.process();
    const newer = await approveAt('2026-12-30T03:00:00Z', [christmas, newYear]); // effective 31 December, not delivered

    expect(await checkCalendarVersion(bri.messaging, { calendarVersion: held, businessDate: '2026-12-31' })).toBe('mismatch');
    expect(await checkCalendarVersion(bri.messaging, { calendarVersion: newer, businessDate: '2026-12-31' })).toBe('valid');
  });

  it('never changes a historical version: a transaction of its business dates keeps its version and its result', async () => {
    const [first] = await versionsAtBri();

    expect(await checkCalendarVersion(bri.messaging, { calendarVersion: 1, businessDate: '2026-12-24' })).toBe('valid');
    expect(addBusinessDays(first, '2027-01-04', -2)).toBe('2026-12-31'); // no 1 January holiday in version 1
    await expect(bri.stack.pool.query(`UPDATE calendar_version SET calendar = calendar || '{"holidays": []}' WHERE version = 1`)).rejects.toThrow();
    await expect(bri.stack.pool.query('DELETE FROM calendar_version')).rejects.toThrow();
  });

  it('stores no calendar.version a bank sends', async () => {
    const mandiri = credentials('mandiri');
    await bri.reloadPeers([peerEntry(biCreds, bi.url), peerEntry(mandiri, 'https://127.0.0.1:1')]);
    const forged = { identifier: 'IDJA', version: 50, effectiveDate: '2026-12-30', timezone: 'Asia/Jakarta', businessDays: weekdays, holidays: [], cutOffWarning };
    try {
      await call(bri.url, mandiri, 'POST', '/v1/messages', signed(mandiri, 'bri', { messageType: 'calendar.version', payload: forged }));
      await bri.process();

      expect((await versionsAtBri()).map((v: { version: number }) => v.version)).not.toContain(50);
    } finally {
      await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    }
  });
});
