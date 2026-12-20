// Product management (S1): a Product is configuration of an Asset Template on approved Contract Modules (spec §2.1,
// §2.5, ADR-0001, AC-02.1).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';

describe('Product management', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let approver: Session;
  const script: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  const swarm = new Map<string, Uint8Array>();
  beforeAll(async () => {
    stack = await startStack('bi', { paladin: scriptedPaladin(script, new ScriptedLedger()), ipfs: scriptedIpfs(swarm) });
    operator = await stack.signIn('bi.operator');
    approver = await stack.signIn('bi.approver');
  });
  afterAll(() => stack.stop());

  const create = (session: Session, payload: object) => stack.app.inject({ method: 'POST', url: '/v1/products', ...session, payload });

  it('creates an SRBI Product with the §2.5 preset on the Cashflow Module, and deploys or pins nothing', async () => {
    const res = await create(operator, { name: 'SRBI', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      name: 'SRBI',
      preset: 'SRBI',
      assetTemplate: 'fixed-income-bond',
      contractModule: 'cashflow-module/1.0.0',
      makerId: operator.user.id,
      configuration: {
        issuer: 'BI',
        interestType: 'ZERO_COUPON',
        discountConvention: 'true-discount-act-360',
        redemption: 'par',
        couponFrequency: null,
        defaultDenomination: '1000000000',
        tradingCutoff: 'end-of-day-wib-business-day-before-maturity',
        recordDateOffsetBusinessDays: 1,
        primaryEligibility: 'monetary-operation-banks',
        issuerApprovalRequired: false,
        seriesCodePattern: 'SRBI-{sequence}',
        ledgerScale: 4,
      },
    });
    expect(script.submitted).toEqual([]);
    expect(swarm.size).toBe(0);
  });

  it('creates an SBN Product with the §2.5 preset on the Cashflow Module', async () => {
    const res = await create(operator, { name: 'SBN Simulasi', preset: 'SBN', contractModule: 'cashflow-module/1.0.0' });

    expect(res.statusCode).toBe(201);
    expect(res.json().configuration).toMatchObject({
      issuer: 'GOVERNMENT',
      interestType: 'FIXED',
      discountConvention: null,
      couponFrequency: 'semi-annual',
      dayCount: 'ACT/ACT ICMA',
      longFirstCoupon: true,
      defaultDenomination: '1000000',
      tradingCutoff: 'final-coupon-record-date',
      recordDateOffsetBusinessDays: 2,
      primaryEligibility: 'dealer-utama',
      issuerApprovalRequired: true,
      seriesCodePattern: 'SBN-SIM-{sequence}',
    });
  });

  it('refuses a Contract Module version that is not approved', async () => {
    const res = await create(operator, { name: 'SRBI next', preset: 'SRBI', contractModule: 'discount-module/0.9.0' });

    expect(res.statusCode).toBe(422);
    expect(res.json().type).toBe('urn:rd-v2:problem:module-not-approved');
  });

  it('refuses a second Product with the same name', async () => {
    expect((await create(operator, { name: 'SRBI', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).statusCode).toBe(409);
  });

  it('is created by a BI Operator only', async () => {
    expect((await create(approver, { name: 'SRBI B', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).statusCode).toBe(403);
  });

  const decide = (id: string, decision: string, session: Session, payload?: object) =>
    stack.app.inject({ method: 'POST', url: `/v1/products/${id}/${decision}`, ...session, payload });
  const prepareSeries = (productId: string) =>
    stack.app.inject({
      method: 'POST',
      url: '/v1/series',
      ...operator,
      payload: { productId, terms: { name: 'SRBI from a Product', tokenSymbol: 'SRBIP', issueDate: '2027-01-08', maturityDate: '2027-07-09' } },
    });

  it('waits for a BI Approver: no Series is prepared from it before', async () => {
    const product = (await create(operator, { name: 'SRBI pending', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).json();
    expect(product).toMatchObject({ status: 'PENDING_APPROVAL', checkerId: null, decidedAt: null });
    const early = await prepareSeries(product.id);
    expect([early.statusCode, early.json().type]).toEqual([409, 'urn:rd-v2:problem:product-not-approved']);
    expect((await decide(product.id, 'approve', operator)).statusCode).toBe(403);

    const approved = await decide(product.id, 'approve', approver);
    expect(approved.json()).toMatchObject({ status: 'APPROVED', checkerId: approver.user.id, rejectionReason: null, decidedAt: expect.any(String) });
    expect((await prepareSeries(product.id)).statusCode).toBe(201);
  });

  it('is rejected with a reason; no Series comes from it, and its name is free again', async () => {
    const payload = { name: 'SRBI rejected', preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' };
    const product = (await create(operator, payload)).json();
    for (const body of [undefined, {}, { reason: '  ' }]) expect((await decide(product.id, 'reject', approver, body)).statusCode).toBe(400);
    const rejected = await decide(product.id, 'reject', approver, { reason: 'Wrong preset' });
    expect(rejected.json()).toMatchObject({ status: 'REJECTED', checkerId: approver.user.id, rejectionReason: 'Wrong preset' });
    expect((await prepareSeries(product.id)).statusCode).toBe(409);
    expect((await create(operator, payload)).statusCode).toBe(201);
    expect((await create(operator, payload)).statusCode).toBe(409);
  });

  it('lists Products with their configuration', async () => {
    const page = (await stack.app.inject({ method: 'GET', url: '/v1/products', cookies: approver.cookies })).json();

    expect(page.items.map((p: { name: string; contractModule: string }) => [p.name, p.contractModule]).slice(0, 2)).toEqual([
      ['SRBI', 'cashflow-module/1.0.0'],
      ['SBN Simulasi', 'cashflow-module/1.0.0'],
    ]);
  });
});
