// S1: Series lifecycle and Retirement (#102, spec §5.11, FR-12, AC-12.1). BI's and Bank BRI's backends on one scripted
// ledger that enforces the DFABI hook's and the registry's lifecycle rule. Each Series is deployed through the saga, then
// scripted to MATURED with nothing left on the ledger; each test breaks one of the §5.11 conditions on purpose.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { couponDates } from '../src/bdt.ts';
import { refuseFirstTries, retriedWrites, startIssuanceStacks, until } from './issuance-stacks.ts';
import type { Session } from './stack.ts';

type Stacks = Awaited<ReturnType<typeof startIssuanceStacks>>;
interface Condition {
  condition: string;
  met: boolean;
  detail: string | null;
}
interface Retirement {
  id: string;
  status: string;
  conditions: Condition[];
  reconciliationRunId: string | null;
  hook: object | null;
  registry: object | null;
  failure: string | null;
}
type Instance = { id: string; instanceId: string; noto: string; hook: string; seriesCode: string };

let s: Stacks;
let issuer: Session;
let policyAdmin: Session;

const post = (url: string, session: Session, payload?: object) => s.bi.stack.app.inject({ method: 'POST', url, ...session, payload });
const get = (url: string, session = s.biOperator) => s.bi.stack.app.inject({ method: 'GET', url, cookies: session.cookies });
const briRegistry = async () => (await s.bri.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: s.briOperator.cookies })).json().items as { instanceId: string; status: string }[];
const conditions = async (i: Instance) => (await get(`/v1/retirements/conditions?assetInstanceId=${i.id}`)).json() as { status: string; conditions: Condition[] };
const unmet = async (i: Instance) => (await conditions(i)).conditions.filter((c) => !c.met).map((c) => c.condition);
const request = (i: Instance) => post('/v1/retirements', s.biOperator, { assetInstanceId: i.id });
const retirementOf = async (i: Instance) => ((await get('/v1/retirements')).json() as (Retirement & { assetInstanceId: string })[]).find((r) => r.assetInstanceId === i.id)!;
const sql = (text: string, values: unknown[] = []) => s.bi.stack.pool.query(text, values);
const registryEntry = (i: Instance) => s.ledger.registries.get(s.polling.assetRegistryAddress)!.entries.get(i.instanceId)!;

/** A deployed DFABI Series of `preset`, scripted to MATURED in its hook and the registry, with nothing on the ledger. */
async function maturedSeries(preset: 'SBN' | 'SRBI', n: number): Promise<Instance> {
  const product = (await post('/v1/products', s.biOperator, { name: `${preset} retirement ${n}`, preset, contractModule: preset === 'SBN' ? 'fixed-coupon-module/1.0.0' : 'discount-module/1.0.0' })).json();
  const terms =
    preset === 'SBN'
      ? { name: `SBN retirement ${n}`, tokenSymbol: `SBNRET${n}`, issueDate: '2027-01-15', maturityDate: '2028-01-15', couponRate: '6.5', firstCouponDate: '2027-07-15' }
      : { name: `SRBI retirement ${n}`, tokenSymbol: `SRBIRET${n}`, issueDate: '2027-01-08', maturityDate: '2027-07-09' };
  const created = (await post('/v1/series', s.biOperator, { productId: product.id, terms })).json();
  await post(`/v1/series/${created.id}/submit`, s.biOperator);
  await post(`/v1/series/${created.id}/approve`, s.biApprover);
  if (preset === 'SBN') await post(`/v1/series/${created.id}/issuer-approve`, issuer);
  const made = (await post('/v1/asset-instances', s.biOperator, { seriesId: created.id })).json();
  await post(`/v1/asset-instances/${made.id}/submit`, s.biOperator);
  await post(`/v1/asset-instances/${made.id}/approve`, s.biApprover);
  const instance = await until(async () => (await get(`/v1/asset-instances/${made.id}`)).json(), (i) => i.status === 'ACTIVE');
  // The lifecycle up to Maturity, as #101's funding and Maturity steps move it.
  s.ledger.hooks.get(instance.hook)!.status = 'MATURED';
  registryEntry(instance).status = 'MATURED';
  return instance;
}

/** A clean reconciliation run now: the latest one. */
const cleanRun = () => sql(`INSERT INTO reconciliation_run (organization_id, trigger, checkpoint_block, t, s, i_p, r_p) VALUES ('bi', 'INTERVAL', 1, 0, 0, 0, 0)`);

beforeAll(async () => {
  s = await startIssuanceStacks();
  await refuseFirstTries(s, 'retirement/.+');
  await sql('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [{ identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [] }]);
  issuer = await s.bi.stack.signIn('bi.issuer-rep');
  policyAdmin = await s.bi.stack.signIn('bi.policy-admin');
}, 60_000);

afterAll(async () => {
  expect(await retriedWrites(s)).toEqual(expect.arrayContaining(['retirement/hook', 'retirement/registry']));
  await s.stop();
});

describe('the conditions of a Retirement (AC-12.1)', () => {
  let srbi: Instance;
  let sbn: Instance;
  let maker: string;

  beforeAll(async () => {
    srbi = await maturedSeries('SRBI', 1);
    sbn = await maturedSeries('SBN', 2);
    maker = (await sql(`SELECT id FROM app_user LIMIT 1`)).rows[0].id;
    await cleanRun();
  });

  it('holds every ledger and application condition for a matured Series with nothing left', async () => {
    expect(await conditions(srbi)).toMatchObject({ status: 'MATURED', conditions: expect.any(Array) });
    expect(await unmet(srbi)).toEqual([]);
  });

  it('refuses a Series that has not matured', async () => {
    registryEntry(srbi).status = 'TRADING_CLOSED';
    const res = await request(srbi);
    registryEntry(srbi).status = 'MATURED';
    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('urn:rd-v2:problem:wrong-status');
  });

  it('refuses while a Redemption obligation is open', async () => {
    const { rows } = await sql(
      `INSERT INTO redemption_event (event_id, instance_id, series_code, status, issuer_account, trading_cutoff, maturity_date, maker_id) VALUES ('e1', $1, $2, 'FUNDED', 'bi.monetary-operations', 1, 2, $3) RETURNING id`,
      [srbi.instanceId, srbi.seriesCode, maker],
    );
    expect(await unmet(srbi)).toEqual(['redemptions-settled']);
    expect((await request(srbi)).json()).toMatchObject({ type: 'urn:rd-v2:problem:retirement-conditions-unmet', title: expect.stringMatching(/Redemption obligation/) });
    await sql(`UPDATE redemption_event SET status = 'SETTLED' WHERE id = $1`, [rows[0].id]);
    expect(await unmet(srbi)).toEqual([]);
  });

  it('refuses while canonical Noto supply is not zero, and while the custodian holds inventory', async () => {
    const bri = s.ledger.addressOf('bri', 'bri.dfabi.holding');
    s.ledger.fund(srbi.noto, bri, 10_000n);
    expect(await unmet(srbi)).toEqual(['supply-zero']);
    expect((await request(srbi)).statusCode).toBe(409);
    s.ledger.balances.get(srbi.noto)!.set(bri, 0n);

    const custodian = s.ledger.addressOf('bi', 'bi.custodian');
    s.ledger.hooks.get(srbi.hook)!.mirror.set(custodian, 10_000n);
    expect(await unmet(srbi)).toEqual(expect.arrayContaining(['no-custodian-inventory']));
    expect((await request(srbi)).statusCode).toBe(409);
    s.ledger.hooks.get(srbi.hook)!.mirror.delete(custodian);
    expect(await unmet(srbi)).toEqual([]);
  });

  it("refuses while a delegated lock has not ended in the hook's mirror", async () => {
    s.ledger.hooks.get(srbi.hook)!.delegated.push(`0x${'ab'.repeat(32)}`);
    expect(await unmet(srbi)).toEqual(['no-open-lock']);
    expect((await request(srbi)).statusCode).toBe(409);
    s.ledger.hooks.get(srbi.hook)!.delegated.length = 0;
  });

  it('refuses while a proceeds sweep is not complete', async () => {
    const { rows } = await sql(`INSERT INTO tranche (asset_instance_id, tranche_reference, cap, status, maker_id) VALUES ($1, $2, 1000000000, 'APPROVED', $3) RETURNING id`, [srbi.id, `${srbi.seriesCode}-T1`, maker]);
    const sweep = await sql(
      `INSERT INTO proceeds_sweep (tranche_id, reference, salt, commitment, wallet, amount, issuer_account, status, maker_id) VALUES ($1, 'CR-x', '0x0', '0x0', '0x0', 100, 'bi.monetary-operations', 'CREDIT_PENDING', $2) RETURNING id`,
      [rows[0].id, maker],
    );
    expect(await unmet(srbi)).toEqual(['funding-reconciled']);
    expect((await request(srbi)).statusCode).toBe(409);
    await sql(`UPDATE proceeds_sweep SET status = 'SWEPT' WHERE id = $1`, [sweep.rows[0].id]);
    expect(await unmet(srbi)).toEqual([]);
  });

  it('refuses while the latest reconciliation run is not clean', async () => {
    await sql(`INSERT INTO reconciliation_run (organization_id, trigger, failure) VALUES ('bi', 'INTERVAL', 'the node did not answer')`);
    expect(await unmet(srbi)).toEqual(['reconciled']);
    expect((await request(srbi)).statusCode).toBe(409);
    await cleanRun();
    expect(await unmet(srbi)).toEqual([]);
  });

  it('refuses an SBN Series until its final Coupon Event, and every earlier one, is complete', async () => {
    expect(await unmet(sbn)).toEqual(['final-coupon-complete']);
    // The final event closed, the earlier ones still awaiting approval. Not REGISTERED and PAYING: with no Entitlements,
    // the coupon payment engine would rightly close such an event on its next run.
    const dates = couponDates('2027-07-15', '2028-01-15');
    for (const [i, date] of dates.entries()) {
      const final = i === dates.length - 1;
      await sql(
        `INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, payment_status) VALUES ($1, $2, $3, $4, $4, 1, $5, $6)`,
        [`c${i}`, sbn.instanceId, sbn.seriesCode, date, final ? 'REGISTERED' : 'CALCULATED', final ? 'CLOSED' : null],
      );
    }
    expect((await conditions(sbn)).conditions.find((c) => c.condition === 'final-coupon-complete')!.detail).toMatch(/2027-07-15/);
    await sql(`UPDATE coupon_event SET status = 'REGISTERED', payment_status = 'CLOSED' WHERE lower(instance_id) = lower($1)`, [sbn.instanceId]);
    expect(await unmet(sbn)).toEqual([]);
  });
});

describe('Retirement under maker-checker (AC-12.1)', () => {
  let srbi: Instance;
  let sbn: Instance;

  beforeAll(async () => {
    srbi = await maturedSeries('SRBI', 3);
    sbn = await maturedSeries('SBN', 4);
    for (const [i, date] of couponDates('2027-07-15', '2028-01-15').entries()) {
      await sql(`INSERT INTO coupon_event (event_id, instance_id, series_code, coupon_date, record_date, calendar_version, status, payment_status) VALUES ($1, $2, $3, $4, $4, 1, 'REGISTERED', 'CLOSED')`, [
        `d${i}`,
        sbn.instanceId,
        sbn.seriesCode,
        date,
      ]);
    }
    await cleanRun();
  });

  it('retires an SRBI Series once a BI Approver, never its maker, approves: the hook, then the registry, after a fresh reconciliation run', async () => {
    const made = await request(srbi);
    expect(made.statusCode).toBe(201);
    const r = made.json() as Retirement;
    expect(r).toMatchObject({ status: 'PENDING_APPROVAL', conditions: expect.arrayContaining([{ condition: 'supply-zero', met: true, detail: null }]) });
    expect((await request(srbi)).json().type).toBe('urn:rd-v2:problem:retirement-exists');
    expect((await post(`/v1/retirements/${r.id}/approve`, s.biOperator)).statusCode).toBe(403);

    expect((await post(`/v1/retirements/${r.id}/approve`, s.biApprover)).json().status).toBe('APPROVED');
    const done = await until(() => retirementOf(srbi), (x) => x.status === 'RETIRED');

    expect(done).toMatchObject({ hook: expect.objectContaining({ transactionHash: expect.any(String) }), registry: expect.objectContaining({ transactionHash: expect.any(String) }), failure: null });
    expect((await sql('SELECT trigger FROM reconciliation_run WHERE id = $1', [done.reconciliationRunId])).rows[0].trigger).toBe('RETIREMENT');
    expect(s.ledger.hooks.get(srbi.hook)!.status).toBe('RETIRED');
    expect(registryEntry(srbi).status).toBe('RETIRED');
  });

  it("Bank BRI's backend reflects the RETIRED status it discovers from the registry", async () => {
    await until(briRegistry, (items) => items.some((i) => i.instanceId === srbi.instanceId && i.status === 'RETIRED'));
  });

  it('is irreversible: a RETIRED Series never returns to ACTIVE, nor to any status', async () => {
    const r = await retirementOf(srbi);
    await expect(sql(`UPDATE retirement SET status = 'APPROVED' WHERE id = $1`, [r.id])).rejects.toThrow(/irreversible/);
    await expect(sql(`DELETE FROM retirement WHERE id = $1`, [r.id])).rejects.toThrow(/irreversible/);
    expect((await request(srbi)).json().type).toBe('urn:rd-v2:problem:wrong-status');
  });

  it('deletes nothing: the Asset Instance, its terms, the registry entry and the audit trail stay', async () => {
    const instance = (await get(`/v1/asset-instances/${srbi.id}`)).json();
    expect(instance).toMatchObject({ instanceId: srbi.instanceId, noto: srbi.noto, hook: srbi.hook, status: 'ACTIVE' });
    const entry = await until(
      async () => ((await get('/v1/asset-registry?limit=100')).json().items as { instanceId: string; status: string; termsManifestCid: string }[]).find((i) => i.instanceId === srbi.instanceId)!,
      (i) => i.status === 'RETIRED',
    );
    expect(entry.termsManifestCid).toEqual(expect.any(String));
    expect(registryEntry(srbi).registration.noto).toBe(srbi.noto);
    const { rows } = await sql(`SELECT action FROM audit_event WHERE target LIKE 'retirement %' ORDER BY at`);
    expect(rows.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(['request-retirement', 'approve-retirement', 'retire-series']));
  });

  it('refuses every business operation on the RETIRED Series, on BI and on the bank', async () => {
    const policy = await post('/v1/instructions', policyAdmin, { operation: 'dfabi.market-status', payload: { seriesCode: srbi.seriesCode, open: true } });
    expect(policy.statusCode).toBe(409);
    expect(policy.json().type).toBe('urn:rd-v2:problem:instance-retired');
    const trade = await s.bri.stack.app.inject({
      method: 'POST',
      url: '/v1/instructions',
      ...s.briOperator,
      payload: { operation: 'trade.proposal', payload: { buyer: 'mandiri', seriesCode: srbi.seriesCode, settlementMode: 'FOP', nominal: '1000000000', settlementDate: '2027-08-02', deadline: '2027-08-02T09:00:00Z' } },
    });
    expect(trade.statusCode).toBe(409);
    expect(trade.json().type).toBe('urn:rd-v2:problem:instance-retired');
  });

  it('needs the Issuer Representative after the BI Approver for an SBN Series', async () => {
    const r = (await request(sbn)).json() as Retirement;
    expect((await post(`/v1/retirements/${r.id}/issuer-approve`, issuer)).json().type).toBe('urn:rd-v2:problem:wrong-status');
    expect((await post(`/v1/retirements/${r.id}/approve`, s.biApprover)).json().status).toBe('PENDING_ISSUER_APPROVAL');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(s.ledger.hooks.get(sbn.hook)!.status).toBe('MATURED');

    expect((await post(`/v1/retirements/${r.id}/issuer-approve`, issuer)).json().status).toBe('APPROVED');
    await until(() => retirementOf(sbn), (x) => x.status === 'RETIRED');
    expect(registryEntry(sbn).status).toBe('RETIRED');
  });

  it('fails closed: an approved Retirement waits while a condition stops holding, and retires once it holds again', async () => {
    const srbi2 = await maturedSeries('SRBI', 5);
    await cleanRun();
    const r = (await request(srbi2)).json() as Retirement;
    const bri = s.ledger.addressOf('bri', 'bri.dfabi.holding');
    s.ledger.fund(srbi2.noto, bri, 10_000n);
    await post(`/v1/retirements/${r.id}/approve`, s.biApprover);

    const waiting = await until(() => retirementOf(srbi2), (x) => !!x.failure);
    expect(waiting).toMatchObject({ status: 'APPROVED', hook: null, failure: expect.stringMatching(/Canonical Noto supply/) });
    expect(s.ledger.hooks.get(srbi2.hook)!.status).toBe('MATURED');

    s.ledger.balances.get(srbi2.noto)!.set(bri, 0n);
    await until(() => retirementOf(srbi2), (x) => x.status === 'RETIRED');
  });
});
