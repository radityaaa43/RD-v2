import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import { assertMayDecide } from './decisions.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import { errorResponses, Problem, problemResponse } from './problem.ts';

/**
 * The approved, versioned Contract Modules (ADR-0001, spec §2.2): reviewed implementations a Product may select. A
 * version not listed here is not approved. The version is the module's own `VERSION`; the artifact is the contract the
 * deployment saga deploys, exported to apps/backend/contracts by contracts/export-artifacts.sh.
 */
export const contractModules = {
  'cashflow-module/1.0.0': { name: 'Cash-flow Module', assetTemplate: 'fixed-income-bond', artifact: 'CashflowModule' },
} as const;

/**
 * Product presets (spec §2.5): the configuration a Product starts from. Cutoff and Record Date values are sandbox
 * conventions. Ledger scale is 4 for every Series and never changes (ADR-0003).
 */
export const productPresets = {
  SRBI: {
    assetTemplate: 'fixed-income-bond',
    issuer: 'BI',
    interestType: 'ZERO_COUPON',
    discountConvention: 'true-discount-act-360',
    redemption: 'par',
    couponFrequency: null,
    dayCount: null,
    longFirstCoupon: null,
    couponRounding: null,
    exCouponConvention: null,
    defaultDenomination: '1000000000',
    tradingCutoff: 'end-of-day-wib-business-day-before-maturity',
    recordDateOffsetBusinessDays: 1, // before Maturity
    primaryEligibility: 'monetary-operation-banks',
    issuerApprovalRequired: false,
    seriesCodePattern: 'SRBI-{sequence}',
    seriesCodeSchema: 'BI SRBI series code',
    businessCalendar: 'IDJA',
    ledgerScale: 4,
  },
  SBN: {
    assetTemplate: 'fixed-income-bond',
    issuer: 'GOVERNMENT', // simulated; BI is Tokenization Operator
    interestType: 'FIXED',
    discountConvention: null,
    redemption: 'par',
    couponFrequency: 'semi-annual',
    dayCount: 'ACT/ACT ICMA',
    longFirstCoupon: true,
    couponRounding: 'whole-rupiah-per-beneficiary-half-down', // spec §5.9: up to Rp0.50 down, above up
    exCouponConvention: 'record-date-checkpoint',
    defaultDenomination: '1000000',
    tradingCutoff: 'final-coupon-record-date',
    recordDateOffsetBusinessDays: 2, // before each coupon
    primaryEligibility: 'dealer-utama',
    issuerApprovalRequired: true,
    seriesCodePattern: 'SBN-SIM-{sequence}',
    seriesCodeSchema: 'SBN-SIM series code',
    businessCalendar: 'IDJA',
    ledgerScale: 4,
  },
} as const;

/** A preset's values, copied, with the Product's own choices: the Record Date freeze window (spec §5.9), off by default. */
export type ProductConfiguration = (typeof productPresets)[keyof typeof productPresets] & { recordDateFreezeWindow?: boolean };

const productSchema = {
  type: 'object',
  required: ['id', 'name', 'preset', 'assetTemplate', 'contractModule', 'configuration', 'status', 'makerId', 'checkerId', 'rejectionReason', 'createdAt', 'decidedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    preset: { type: 'string', enum: Object.keys(productPresets) },
    assetTemplate: { type: 'string' },
    contractModule: { type: 'string', description: 'Approved Contract Module version' },
    contractModuleName: { type: 'string' },
    configuration: { type: 'object', additionalProperties: true },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED'] },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'], format: 'uuid', description: 'The BI Approver who decided; null for a Product from before Products were approved' },
    rejectionReason: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

export interface ProductRow {
  id: string;
  name: string;
  preset: keyof typeof productPresets;
  asset_template: string;
  contract_module: keyof typeof contractModules;
  configuration: ProductConfiguration;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  maker_id: string;
  checker_id: string | null;
  rejection_reason: string | null;
  created_at: Date;
  decided_at: Date | null;
  // created_at as PostgreSQL text: keeps the microseconds a JS Date drops, so the cursor is exact.
  created_at_key: string;
}

const toProduct = (r: ProductRow) => ({
  id: r.id,
  name: r.name,
  preset: r.preset,
  assetTemplate: r.asset_template,
  contractModule: r.contract_module,
  contractModuleName: contractModules[r.contract_module].name,
  configuration: r.configuration,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  rejectionReason: r.rejection_reason,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
});

const columns = '*, created_at::text AS created_at_key';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

/** Product and Series management, a BI-only module (spec §3.1). */
export async function productRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.post<{ Body: { name: string; preset: keyof typeof productPresets; contractModule: string; recordDateFreezeWindow?: boolean } }>(
    '/v1/products',
    {
      config: { access: ['bi.operator'], module: 'product-series' },
      schema: {
        summary: 'Submit a Product from a preset and an approved Contract Module for approval; deploys nothing (BI Operator)',
        body: {
          type: 'object',
          required: ['name', 'preset', 'contractModule'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100, description: 'Display name, such as SBN Simulasi' },
            preset: { type: 'string', enum: Object.keys(productPresets) },
            contractModule: { type: 'string', minLength: 1, maxLength: 100 },
            recordDateFreezeWindow: { type: 'boolean', description: 'Refuse trades from each Record Date Checkpoint to its coupon payment date (default off)' },
          },
        },
        response: { 201: productSchema, ...errorResponses, 422: problemResponse },
      },
    },
    async (request, reply) => {
      const { name, preset, contractModule, recordDateFreezeWindow = false } = request.body;
      const configuration: ProductConfiguration = { ...productPresets[preset], recordDateFreezeWindow };
      const module = contractModules[contractModule as keyof typeof contractModules] as (typeof contractModules)[keyof typeof contractModules] | undefined;
      const refusal = !module
        ? new Problem(422, 'module-not-approved', 'Not an approved Contract Module version')
        : module.assetTemplate !== configuration.assetTemplate
          ? new Problem(422, 'module-incompatible', 'This Contract Module is not compatible with the Product')
          : null;
      if (refusal) {
        await audit(pool, request, 'create-product', 'refused', name);
        throw refusal;
      }
      const { rows } = await pool
        .query<ProductRow>(
          `INSERT INTO product (name, preset, asset_template, contract_module, configuration, maker_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${columns}`,
          [name, preset, configuration.assetTemplate, contractModule, configuration, request.user!.id],
        )
        .catch((err: { code?: string }) => {
          if (err.code === '23505') throw new Problem(409, 'product-name-taken', 'A Product with this name exists');
          throw err;
        });
      await audit(pool, request, 'create-product', 'allowed', `product ${rows[0]!.id}`);
      return reply.code(201).send(toProduct(rows[0]!));
    },
  );

  /** A BI Approver's decision on a pending Product, never by its maker. */
  const decide = async (request: FastifyRequest, id: string, status: 'APPROVED' | 'REJECTED', reason: string | null) => {
    const action = status === 'APPROVED' ? 'approve-product' : 'reject-product';
    const target = `product ${id}`;
    const { rows: found } = await pool.query<ProductRow>('SELECT * FROM product WHERE id = $1', [id]);
    if (!found[0]) throw new Problem(404, 'product-not-found', 'Product not found');
    await assertMayDecide(pool, request, action, target, { maker: found[0].maker_id, approves: status === 'APPROVED' });
    const { rows } = await pool.query<ProductRow>(
      `UPDATE product SET status = $2, checker_id = $3, rejection_reason = $4, decided_at = now() WHERE id = $1 AND status = 'PENDING_APPROVAL' RETURNING ${columns}`,
      [id, status, request.user!.id, reason],
    );
    if (!rows[0]) await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Product is not PENDING_APPROVAL'));
    await audit(pool, request, action, 'allowed', target);
    return toProduct(rows[0]!);
  };

  app.post<{ Params: { id: string } }>(
    '/v1/products/:id/approve',
    {
      config: { access: ['bi.approver'], module: 'product-series' },
      schema: { summary: 'Approve a Product (BI Approver, never its maker); Series can then be prepared from it', params: idParams, response: { 200: productSchema, ...errorResponses, 404: problemResponse } },
    },
    (request) => decide(request, request.params.id, 'APPROVED', null),
  );

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/v1/products/:id/reject',
    {
      config: { access: ['bi.approver'], module: 'product-series' },
      schema: {
        summary: 'Reject a Product with a reason (BI Approver, never its maker); its name is free again',
        params: idParams,
        body: { type: 'object', required: ['reason'], additionalProperties: false, properties: { reason: { type: 'string', minLength: 1, maxLength: 500, pattern: '\\S' } } },
        response: { 200: productSchema, ...errorResponses, 404: problemResponse },
      },
    },
    (request) => decide(request, request.params.id, 'REJECTED', request.body.reason),
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/products',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.issuer-rep'], module: 'product-series' },
      schema: {
        summary: 'List Products (BI only)',
        querystring: pageQuerySchema,
        response: { 200: pageSchema(productSchema), 400: problemResponse, 401: problemResponse, 403: problemResponse },
      },
    },
    async (request) => {
      return keysetPage<ProductRow>(
        pool,
        request.query,
        `SELECT ${columns} FROM product
          WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
          ORDER BY created_at, id LIMIT $3`,
        toProduct,
        (r) => [r.created_at_key, r.id],
      );
    },
  );
}
