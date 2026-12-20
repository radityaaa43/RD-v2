// One rule for every maker-checker decision (spec §6.5), whatever the record: nobody decides their own submission, nobody
// approves the submission of a revoked maker, and a record is decided once. Every route that takes a decision is listed here.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Awards, MockDetpAdapter } from '../src/mock-detp.ts';
import { startStack, type Session } from './stack.ts';

let stack: Awaited<ReturnType<typeof startStack>>;
let approver: Session;
let issuer: Session;
let operator: Session;
let leaverId: string;
let awardsMaker = '';
const awardsDecided: string[] = [];

const insert = async (sql: string, values: unknown[]) => (await stack.pool.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;
const hex = () => `0x${randomUUID().replaceAll('-', '').padStart(64, '0')}`;
const product = (issuerApprovalRequired = false) =>
  insert(`INSERT INTO product (name, preset, asset_template, contract_module, configuration, maker_id) VALUES ($1, 'SRBI', 'x', 'discount-module/1.0.0', $2, $3)`, [
    `P ${randomUUID()}`,
    { issuerApprovalRequired },
    operator.user.id,
  ]);
const instance = (status: string, maker = operator.user.id) =>
  insert('INSERT INTO asset_instance (instance_id, series_code, terms, status, maker_id) VALUES ($1, $2, $3, $4, $5)', [hex(), `S-${randomUUID()}`, {}, status, maker]);
const tranche = async (status: string, maker = operator.user.id) =>
  insert('INSERT INTO tranche (asset_instance_id, tranche_reference, cap, status, maker_id) VALUES ($1, $2, 1000000, $3, $4)', [await instance('ACTIVE'), `T-${randomUUID()}`, status, maker]);
const terms = async (maker: string, checker: string | null) => {
  const id = await insert('INSERT INTO series (product_id, series_code, sequence) VALUES ($1, $2, 1)', [await product(), `S-${randomUUID()}`]);
  await stack.pool.query('INSERT INTO series_terms (series_id, version, terms, status, maker_id, checker_id) VALUES ($1, 1, $2, $3, $4, $5)', [
    id,
    { name: 'x' },
    checker ? 'PENDING_ISSUER_APPROVAL' : 'PENDING_APPROVAL',
    maker,
    checker,
  ]);
  return id;
};
const redemption = (maker: string, checker: string | null) =>
  insert(
    `INSERT INTO redemption_event (event_id, instance_id, series_code, status, issuer_account, trading_cutoff, maturity_date, maker_id, checker_id, holdings, total)
     VALUES ($1, $2, 'S', $3, 'government.rkun', 1, 2, $4, $5, '[]', 1)`,
    [hex(), hex(), checker ? 'PENDING_ISSUER_APPROVAL' : 'PENDING_APPROVAL', maker, checker],
  );
const retirement = async (maker: string, checker: string | null) =>
  insert(`INSERT INTO retirement (asset_instance_id, conditions, status, maker_id, checker_id) VALUES ($1, '[]', $2, $3, $4)`, [
    await instance('ACTIVE'),
    checker ? 'PENDING_ISSUER_APPROVAL' : 'PENDING_APPROVAL',
    maker,
    checker,
  ]);

/** Each kind of record: its route, and how one by `maker` that awaits the first or the Issuer's decision comes to be. */
const records: { name: string; url: string; create: (maker: string, checker: string | null) => Promise<string>; issuerStep?: boolean }[] = [
  { name: 'instruction', url: '/v1/instructions', create: (m) => insert(`INSERT INTO instruction (operation, payload, maker_id) VALUES ('incident.update', '{}', $1)`, [m]) },
  { name: 'calendar change', url: '/v1/calendar-changes', create: (m) => insert(`INSERT INTO calendar_change (proposal, maker_id) VALUES ('{"businessDays":[1],"holidays":[]}', $1)`, [m]) },
  { name: 'Asset Instance', url: '/v1/asset-instances', create: (m) => instance('PENDING_APPROVAL', m) },
  { name: 'Series terms', url: '/v1/series', create: terms, issuerStep: true },
  { name: 'Tranche', url: '/v1/tranches', create: (m) => tranche('PENDING_APPROVAL', m) },
  { name: 'mint authorization', url: '/v1/mint-authorizations', create: async (m) => insert('INSERT INTO mint_authorization (tranche_id, amount, maker_id) VALUES ($1, 1, $2)', [await tranche('APPROVED'), m]) },
  { name: 'inventory burn', url: '/v1/inventory-burns', create: async (m) => insert('INSERT INTO inventory_burn (tranche_id, amount, settled, maker_id) VALUES ($1, 1, 0, $2)', [await tranche('APPROVED'), m]) },
  {
    name: 'proceeds sweep',
    url: '/v1/proceeds-sweeps',
    create: async (m) =>
      insert(`INSERT INTO proceeds_sweep (tranche_id, reference, salt, commitment, wallet, amount, issuer_account, maker_id) VALUES ($1, $2, '0x', '0x', '0x', 100, 'government.rkun', $3)`, [
        await tranche('APPROVED'),
        `CR-${randomUUID()}`,
        m,
      ]),
  },
  { name: 'Redemption Event', url: '/v1/redemption-events', create: redemption, issuerStep: true },
  { name: 'Retirement', url: '/v1/retirements', create: retirement, issuerStep: true },
];

beforeAll(async () => {
  const awards = async (): Promise<Awards> => ({ status: 'PROPOSED', makerId: awardsMaker, checkerId: null, awards: [] });
  const decide = async (_: string, actor: string) => (awardsDecided.push(actor), awards());
  const mockDetp = { awards, approveAwards: decide, rejectAwards: decide } as unknown as MockDetpAdapter;
  stack = await startStack('bi', { mockDetp });
  [approver, issuer, operator] = await Promise.all([stack.signIn('bi.approver'), stack.signIn('bi.issuer-rep'), stack.signIn('bi.operator')]);
  leaverId = await insert(`INSERT INTO app_user (username, display_name, password_hash, revoked_at) VALUES ('leaver', 'Leaver', 'x', now())`, []);
});
afterAll(() => stack.stop());

const decide = async (url: string, id: string, decision: string, session: Session) => {
  const res = await stack.app.inject({ method: 'POST', url: `${url}/${id}/${decision}`, ...session });
  return { status: res.statusCode, type: (res.json().type as string | undefined)?.split(':').at(-1) };
};

describe.each(records)('a decision on a $name', ({ url, create, issuerStep }) => {
  it('is never taken by its maker', async () => {
    const id = await create(approver.user.id, null);
    for (const decision of ['approve', 'reject']) expect(await decide(url, id, decision, approver)).toEqual({ status: 403, type: 'own-instruction' });
  });

  it('never approves the submission of a revoked maker, which can still be rejected', async () => {
    const id = await create(leaverId, null);
    expect(await decide(url, id, 'approve', approver)).toEqual({ status: 409, type: 'maker-revoked' });
    expect(await decide(url, id, 'reject', approver)).toEqual({ status: 200, type: undefined });
  });

  it('is taken once', async () => {
    const id = await create(operator.user.id, null);
    expect((await decide(url, id, 'reject', approver)).status).toBe(200);
    for (const decision of ['approve', 'reject']) expect((await decide(url, id, decision, approver)).status).toBe(409);
  });

  it.runIf(issuerStep)("holds for the Issuer Representative's approval too", async () => {
    const own = await create(issuer.user.id, approver.user.id);
    expect(await decide(url, own, 'issuer-approve', issuer)).toEqual({ status: 403, type: 'own-instruction' });
    const decided = await create(operator.user.id, issuer.user.id); // the same person gave the BI approval
    for (const decision of ['issuer-approve', 'reject']) expect(await decide(url, decided, decision, issuer)).toEqual({ status: 403, type: 'own-instruction' });
    const left = await create(leaverId, approver.user.id);
    expect(await decide(url, left, 'issuer-approve', issuer)).toEqual({ status: 409, type: 'maker-revoked' });
    expect(await decide(url, left, 'reject', issuer)).toEqual({ status: 200, type: undefined });
    expect((await decide(url, left, 'issuer-approve', issuer)).status).toBe(409);
  });
});

it("proposed Awards: the same rule, asked before Mock D-ETP, which keeps the Awards but knows no User", async () => {
  const id = randomUUID();
  awardsMaker = approver.user.id;
  for (const decision of ['approve', 'reject']) expect(await decide('/v1/auctions', `${id}/awards`, decision, approver)).toEqual({ status: 403, type: 'own-instruction' });
  awardsMaker = leaverId;
  expect(await decide('/v1/auctions', `${id}/awards`, 'approve', approver)).toEqual({ status: 409, type: 'maker-revoked' });
  expect(awardsDecided).toEqual([]);
  expect((await decide('/v1/auctions', `${id}/awards`, 'reject', approver)).status).toBe(200);
  expect(awardsDecided).toEqual([approver.user.id]);
});

it('every route that takes a decision is covered above', async () => {
  const spec = (await stack.app.inject({ method: 'GET', url: '/v1/openapi.json' })).json() as { paths: Record<string, object> };
  const routes = Object.keys(spec.paths).filter((p) => /\/(approve|issuer-approve|reject)$/.test(p));
  const covered = records.flatMap((r) => ['approve', 'reject', ...(r.issuerStep ? ['issuer-approve'] : [])].map((d) => `${r.url}/{id}/${d}`));
  expect(routes.sort()).toEqual([...covered, '/v1/auctions/{id}/awards/approve', '/v1/auctions/{id}/awards/reject'].sort());
});
