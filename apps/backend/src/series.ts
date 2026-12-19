// Series management (spec §2.1, §2.5, §5.1 steps 2-3): a BI Operator prepares a Series' terms, a different BI Approver
// approves them and, for a Product that needs it (SBN), the Issuer Representative too. The final approval generates the
// BDT document, pins it and the Terms Manifest that references it, and verifies both CIDs, before any contract is
// deployed. Every approved change is a new terms version with new documents and CIDs; earlier versions stay.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { toUtf8Bytes } from 'ethers';
import { audit } from './audit.ts';
import { heldVersions } from './calendar.ts';
import { bdtFor, type BdtTerms } from './bdt.ts';
import { versionInEffect, wibDate } from './business-calendar.ts';
import { pinVerified, type IpfsAdapter } from './ipfs.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { ProductRow } from './products.ts';

const statuses = ['DRAFT', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'REJECTED'] as const;
const date = { type: 'string', format: 'date' } as const;
const rupiah = { type: 'string', pattern: '^[1-9][0-9]{0,17}$' } as const;

/** What a BI Operator enters; the Product supplies everything else. Coupon fields are for fixed coupon Products only. */
const termsInputSchema = {
  type: 'object',
  required: ['name', 'tokenSymbol', 'issueDate', 'maturityDate'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    tokenSymbol: { type: 'string', pattern: '^[A-Z0-9]{1,11}$' },
    issueDate: date,
    maturityDate: date,
    denomination: { ...rupiah, description: "Rupiah; the Product's default when absent" },
    couponRate: { type: 'string', pattern: '^[0-9]{1,3}(\\.[0-9]{1,6})?$', description: 'Annual rate in percent' },
    firstCouponDate: date,
  },
} as const;

interface TermsInput {
  name: string;
  tokenSymbol: string;
  issueDate: string;
  maturityDate: string;
  denomination?: string;
  couponRate?: string;
  firstCouponDate?: string;
}
type Terms = TermsInput & { denomination: string };

const versionSchema = {
  type: 'object',
  required: ['termsVersion', 'terms', 'status', 'makerId', 'checkerId', 'issuerRepresentativeId', 'bdtCid', 'termsManifestCid', 'createdAt', 'decidedAt'],
  properties: {
    termsVersion: { type: 'integer' },
    terms: { type: 'object', additionalProperties: true },
    status: { type: 'string', enum: statuses },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    issuerRepresentativeId: { type: ['string', 'null'] },
    bdtCid: { type: ['string', 'null'] },
    termsManifestCid: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

const seriesSchema = {
  type: 'object',
  required: ['id', 'productId', 'productName', 'seriesCode', 'status', 'termsVersion', 'terms', 'inForce', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    productId: { type: 'string', format: 'uuid' },
    productName: { type: 'string' },
    seriesCode: { type: 'string' },
    status: { type: 'string', enum: statuses, description: 'Status of the latest terms version' },
    termsVersion: { type: 'integer', description: 'The latest terms version' },
    terms: { type: 'object', additionalProperties: true, description: 'Terms of the latest version' },
    inForce: {
      type: ['object', 'null'],
      description: 'The approved terms version in force, with its pinned documents',
      properties: { termsVersion: { type: 'integer' }, bdtCid: { type: 'string' }, termsManifestCid: { type: 'string' } },
    },
    createdAt: { type: 'string', format: 'date-time' },
    versions: { type: 'array', items: versionSchema },
  },
} as const;

interface SeriesRow {
  id: string;
  product_id: string;
  product_name: string;
  series_code: string;
  created_at: Date;
  created_at_key: string;
}

interface VersionRow {
  series_id: string;
  version: number;
  terms: Terms;
  status: (typeof statuses)[number];
  maker_id: string;
  checker_id: string | null;
  issuer_representative_id: string | null;
  bdt_cid: string | null;
  terms_manifest_cid: string | null;
  created_at: Date;
  decided_at: Date | null;
}

const toVersion = (v: VersionRow) => ({
  termsVersion: v.version,
  terms: v.terms,
  status: v.status,
  makerId: v.maker_id,
  checkerId: v.checker_id,
  issuerRepresentativeId: v.issuer_representative_id,
  bdtCid: v.bdt_cid,
  termsManifestCid: v.terms_manifest_cid,
  createdAt: v.created_at.toISOString(),
  decidedAt: v.decided_at?.toISOString() ?? null,
});

function toSeries(s: SeriesRow, versions: VersionRow[]) {
  const latest = versions.at(-1)!;
  const inForce = versions.findLast((v) => v.status === 'APPROVED');
  return {
    id: s.id,
    productId: s.product_id,
    productName: s.product_name,
    seriesCode: s.series_code,
    status: latest.status,
    termsVersion: latest.version,
    terms: latest.terms,
    inForce: inForce ? { termsVersion: inForce.version, bdtCid: inForce.bdt_cid!, termsManifestCid: inForce.terms_manifest_cid! } : null,
    createdAt: s.created_at.toISOString(),
  };
}

/** The generator's input for one terms version: the Series' terms with its Product's configuration. */
function bdtTerms(product: ProductRow, seriesCode: string, version: number, documentDate: string, terms: Terms, dltPlatformIdentifier: string): BdtTerms {
  const c = product.configuration;
  const coupon =
    terms.couponRate !== undefined || terms.firstCouponDate !== undefined
      ? { rate: terms.couponRate ?? '', firstCouponDate: terms.firstCouponDate ?? '' }
      : undefined;
  return {
    seriesCode,
    seriesName: terms.name,
    seriesCodeSchema: c.seriesCodeSchema,
    termsVersion: version,
    documentDate,
    issuer: c.issuer,
    interestType: c.interestType,
    denomination: terms.denomination,
    issueDate: terms.issueDate,
    maturityDate: terms.maturityDate,
    coupon,
    recordDateOffsetBusinessDays: c.recordDateOffsetBusinessDays,
    dltPlatformIdentifier,
  };
}

/**
 * The DFABI Terms Manifest (spec §2.5): Series identity, the BDT CID, the extension terms BDT cannot express, the
 * Business Calendar reference and configuration references. Only what may be distributed to every Organization (§2.10).
 */
function termsManifest(product: ProductRow, seriesCode: string, version: number, bdtCid: string, terms: Terms, calendarVersion: number | null): Uint8Array {
  const c = product.configuration;
  return toUtf8Bytes(
    JSON.stringify({
      manifestVersion: '1',
      product: { id: product.id, name: product.name },
      seriesCode,
      termsVersion: String(version),
      bdtCid,
      extensionTerms: {
        discountConvention: c.discountConvention,
        couponRounding: c.couponRounding,
        recordDateOffsetBusinessDays: c.recordDateOffsetBusinessDays,
        exCouponConvention: c.exCouponConvention,
        ledgerScale: c.ledgerScale, // ADR-0003: always 4, so it never changes on an instance in circulation
        tokenSymbol: terms.tokenSymbol,
      },
      businessCalendar: c.businessCalendar,
      // The Business Calendar version in effect on the document date: the one the terms' dates were set against.
      businessCalendarVersion: calendarVersion,
      configuration: { assetTemplate: product.asset_template, contractModule: product.contract_module, preset: product.preset },
    }),
  );
}

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const readers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.issuer-rep'] as const;
const module = 'product-series';

export async function seriesRoutes(
  app: FastifyInstance,
  { pool, ipfs, dltPlatformIdentifier }: { pool: pg.Pool; ipfs?: IpfsAdapter; dltPlatformIdentifier: string },
) {
  const refuse = async (request: FastifyRequest, action: string, target: string, problem: Problem): Promise<never> => {
    await audit(pool, request, action, 'refused', target);
    throw problem;
  };

  /**
   * Terms are immutable once the Series is registered (spec §2.6, D1): the ledger binds exactly one terms version per Asset
   * Instance (§2.5). Only pre-deployment changes yield new versions, so a new version is refused, and never approved, once
   * an Asset Instance of the Series is being deployed or is past that.
   */
  const assertTermsMutable = async (request: FastifyRequest, action: string, target: string, seriesCode: string) => {
    const { rowCount } = await pool.query(`SELECT 1 FROM asset_instance WHERE series_code = $1 AND status NOT IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ABANDONED')`, [seriesCode]);
    if (rowCount) await refuse(request, action, target, new Problem(409, 'terms-immutable', 'The terms never change once the Series is deployed: a new Series carries new terms'));
  };

  const productOf = async (id: string) => {
    const { rows } = await pool.query<ProductRow>('SELECT * FROM product WHERE id = $1', [id]);
    if (!rows[0]) throw new Problem(404, 'product-not-found', 'Product not found');
    return rows[0];
  };

  const load = async (id: string) => {
    const { rows } = await pool.query<SeriesRow>(
      `SELECT s.*, s.created_at::text AS created_at_key, p.name AS product_name FROM series s JOIN product p ON p.id = s.product_id WHERE s.id = $1`,
      [id],
    );
    if (!rows[0]) throw new Problem(404, 'series-not-found', 'Series not found');
    const versions = (await pool.query<VersionRow>('SELECT * FROM series_terms WHERE series_id = $1 ORDER BY version', [id])).rows;
    return { series: rows[0], versions, product: await productOf(rows[0].product_id) };
  };

  /** The terms with the Product's defaults, refused (422) unless their BDT document passes the XSDs and business validation. */
  const checked = async (product: ProductRow, seriesCode: string, version: number, documentDate: string, input: TermsInput) => {
    const terms: Terms = { ...input, denomination: input.denomination ?? product.configuration.defaultDenomination };
    const { document, problems } = await bdtFor(bdtTerms(product, seriesCode, version, documentDate, terms, dltPlatformIdentifier));
    if (problems.length) throw new Problem(422, 'terms-invalid', 'The terms do not pass BDT validation', problems.join('; '));
    return { terms, document };
  };

  /** The open terms version in `status`, or 409. */
  const openVersion = (versions: VersionRow[], status: VersionRow['status']) => {
    const v = versions.at(-1)!;
    if (v.status !== status) throw new Problem(409, 'wrong-status', `The Series has no terms version ${status}`);
    return v;
  };

  /** Moves the open version from one status to the next; 409 when another request moved it first. */
  const transition = async (seriesId: string, version: number, from: string, set: string, params: unknown[]) => {
    const { rowCount } = await pool.query(
      `UPDATE series_terms SET ${set}, decided_at = now() WHERE series_id = $1 AND version = $2 AND status = $3`,
      [seriesId, version, from, ...params],
    );
    if (rowCount !== 1) throw new Problem(409, 'wrong-status', `The terms version is no longer ${from}`);
  };

  /** Final approval: pins the BDT document, then the Terms Manifest that references it, both verified, then approves. */
  const pinAndApprove = async (loaded: Awaited<ReturnType<typeof load>>, v: VersionRow, approver: 'checker_id' | 'issuer_representative_id', userId: string) => {
    if (!ipfs) throw new Problem(502, 'ipfs-unconfigured', 'This Organization has no IPFS node configured');
    const { series, product } = loaded;
    const { document, terms } = await checked(product, series.series_code, v.version, wibDate(v.created_at), v.terms);
    const calendarVersion = versionInEffect(await heldVersions(pool), wibDate(v.created_at))?.version ?? null;
    let bdtCid: string;
    let manifestCid: string;
    try {
      bdtCid = await pinVerified(ipfs, toUtf8Bytes(document));
      manifestCid = await pinVerified(ipfs, termsManifest(product, series.series_code, v.version, bdtCid, terms, calendarVersion));
    } catch {
      throw new Problem(502, 'pin-failed', 'The documents could not be pinned and verified; nothing was approved');
    }
    await transition(series.id, v.version, v.status, `status = 'APPROVED', ${approver} = $4, bdt_cid = $5, terms_manifest_cid = $6`, [userId, bdtCid, manifestCid]);
  };

  const respond = async (id: string) => {
    const { series, versions } = await load(id);
    return toSeries(series, versions);
  };

  app.post<{ Body: { productId: string; terms: TermsInput } }>(
    '/v1/series',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: 'Prepare a Series as a draft of its first terms version (BI Operator)',
        body: {
          type: 'object',
          required: ['productId', 'terms'],
          additionalProperties: false,
          properties: { productId: { type: 'string', format: 'uuid' }, terms: termsInputSchema },
        },
        response: { 201: seriesSchema, ...errors, 422: problemResponse },
      },
    },
    async (request, reply) => {
      const product = await productOf(request.body.productId);
      const pattern = product.configuration.seriesCodePattern;
      const client = await pool.connect();
      let id: string;
      try {
        await client.query('BEGIN');
        // Series codes of one pattern are handed out one at a time.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`series-code:${pattern}`]);
        const { rows } = await client.query<{ next: number }>(
          `SELECT coalesce(max(s.sequence), 0) + 1 AS next FROM series s JOIN product p ON p.id = s.product_id
            WHERE p.configuration->>'seriesCodePattern' = $1`,
          [pattern],
        );
        const sequence = rows[0]!.next;
        const seriesCode = pattern.replace('{sequence}', String(sequence).padStart(3, '0'));
        const { terms } = await checked(product, seriesCode, 1, wibDate(new Date()), request.body.terms);
        ({ id } = (
          await client.query<{ id: string }>('INSERT INTO series (product_id, series_code, sequence) VALUES ($1, $2, $3) RETURNING id', [
            product.id,
            seriesCode,
            sequence,
          ])
        ).rows[0]!);
        await client.query('INSERT INTO series_terms (series_id, version, terms, maker_id) VALUES ($1, 1, $2, $3)', [id, terms, request.user!.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      await audit(pool, request, 'create-series', 'allowed', `series ${id}`);
      return reply.code(201).send(await respond(id));
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/series',
    {
      config: { access: readers, module },
      schema: { summary: 'List Series', querystring: pageQuerySchema, response: { 200: pageSchema(seriesSchema), ...errors } },
    },
    async (request) => {
      const page = await keysetPage<SeriesRow, SeriesRow>(
        pool,
        request.query,
        `SELECT s.*, s.created_at::text AS created_at_key, p.name AS product_name FROM series s JOIN product p ON p.id = s.product_id
          WHERE $1::timestamptz IS NULL OR (s.created_at, s.id) > ($1::timestamptz, $2::uuid)
          ORDER BY s.created_at, s.id LIMIT $3`,
        (s) => s,
        (s) => [s.created_at_key, s.id],
      );
      const versions = (
        await pool.query<VersionRow>('SELECT * FROM series_terms WHERE series_id = ANY($1) ORDER BY version', [page.items.map((r) => r.id)])
      ).rows;
      return { ...page, items: page.items.map((s) => toSeries(s, versions.filter((v) => v.series_id === s.id))) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/series/:id',
    {
      config: { access: readers, module },
      schema: { summary: 'One Series with every terms version', params: idParams, response: { 200: seriesSchema, ...errors } },
    },
    async (request) => {
      const { series, versions } = await load(request.params.id);
      return { ...toSeries(series, versions), versions: versions.map(toVersion) };
    },
  );

  app.post<{ Params: { id: string }; Body: { terms: TermsInput } }>(
    '/v1/series/:id/terms',
    {
      config: { access: ['bi.operator'], module },
      schema: {
        summary: 'Prepare a change of terms as a new draft terms version (BI Operator)',
        params: idParams,
        body: { type: 'object', required: ['terms'], additionalProperties: false, properties: { terms: termsInputSchema } },
        response: { 201: seriesSchema, ...errors, 422: problemResponse },
      },
    },
    async (request, reply) => {
      const loaded = await load(request.params.id);
      const { series, versions, product } = loaded;
      const target = `series ${series.id}`;
      const version = versions.at(-1)!.version + 1;
      const { terms } = await checked(product, series.series_code, version, wibDate(new Date()), request.body.terms);
      await assertTermsMutable(request, 'change-series-terms', target, series.series_code);
      await pool
        .query('INSERT INTO series_terms (series_id, version, terms, maker_id) VALUES ($1, $2, $3, $4)', [series.id, version, terms, request.user!.id])
        .catch((err: { code?: string }) => {
          if (err.code === '23505') throw new Problem(409, 'terms-version-open', 'The Series already has an open terms version');
          throw err;
        });
      await audit(pool, request, 'change-series-terms', 'allowed', target);
      return reply.code(201).send(await respond(series.id));
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/series/:id/submit',
    {
      config: { access: ['bi.operator'], module },
      schema: { summary: 'Submit the draft terms version for approval (its maker)', params: idParams, response: { 200: seriesSchema, ...errors, 422: problemResponse } },
    },
    async (request) => {
      const { series, versions, product } = await load(request.params.id);
      const target = `series ${series.id}`;
      const v = openVersion(versions, 'DRAFT');
      if (v.maker_id !== request.user!.id) await refuse(request, 'submit-series', target, new Problem(403, 'not-maker', 'Only the maker submits a draft'));
      await checked(product, series.series_code, v.version, wibDate(v.created_at), v.terms);
      const { rowCount } = await pool.query(`UPDATE series_terms SET status = 'PENDING_APPROVAL' WHERE series_id = $1 AND version = $2 AND status = 'DRAFT'`, [
        series.id,
        v.version,
      ]);
      if (rowCount !== 1) throw new Problem(409, 'wrong-status', 'The terms version is no longer DRAFT');
      await audit(pool, request, 'submit-series', 'allowed', target);
      return respond(series.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/series/:id/approve',
    {
      config: { access: ['bi.approver'], module },
      schema: {
        summary: 'Approve the submitted terms version (BI Approver, never its maker); pins its documents unless the Issuer Representative must approve too',
        params: idParams,
        response: { 200: seriesSchema, ...errors, 422: problemResponse, 502: problemResponse },
      },
    },
    async (request) => {
      const loaded = await load(request.params.id);
      const target = `series ${loaded.series.id}`;
      const v = openVersion(loaded.versions, 'PENDING_APPROVAL');
      if (v.maker_id === request.user!.id) await refuse(request, 'approve-series', target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
      await assertTermsMutable(request, 'approve-series', target, loaded.series.series_code);
      if (loaded.product.configuration.issuerApprovalRequired) {
        await transition(loaded.series.id, v.version, v.status, `status = 'PENDING_ISSUER_APPROVAL', checker_id = $4`, [request.user!.id]);
      } else {
        await pinAndApprove(loaded, v, 'checker_id', request.user!.id);
      }
      await audit(pool, request, 'approve-series', 'allowed', target);
      return respond(loaded.series.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/series/:id/issuer-approve',
    {
      config: { access: ['bi.issuer-rep'], module },
      schema: {
        summary: "Give the Issuer's approval to terms the BI Approver approved (Issuer Representative); pins its documents",
        params: idParams,
        response: { 200: seriesSchema, ...errors, 422: problemResponse, 502: problemResponse },
      },
    },
    async (request) => {
      const loaded = await load(request.params.id);
      const target = `series ${loaded.series.id}`;
      const v = openVersion(loaded.versions, 'PENDING_ISSUER_APPROVAL');
      if ([v.maker_id, v.checker_id].includes(request.user!.id)) {
        await refuse(request, 'issuer-approve-series', target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
      }
      await assertTermsMutable(request, 'issuer-approve-series', target, loaded.series.series_code);
      await pinAndApprove(loaded, v, 'issuer_representative_id', request.user!.id);
      await audit(pool, request, 'issuer-approve-series', 'allowed', target);
      return respond(loaded.series.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/series/:id/reject',
    {
      config: { access: ['bi.approver', 'bi.issuer-rep'], module },
      schema: { summary: 'Reject the terms version awaiting your decision', params: idParams, response: { 200: seriesSchema, ...errors } },
    },
    async (request) => {
      const { series, versions } = await load(request.params.id);
      const target = `series ${series.id}`;
      const roles = request.user!.roles;
      const v = versions.at(-1)!;
      const decider =
        v.status === 'PENDING_APPROVAL' && roles.includes('bi.approver')
          ? 'checker_id'
          : v.status === 'PENDING_ISSUER_APPROVAL' && roles.includes('bi.issuer-rep')
            ? 'issuer_representative_id'
            : null;
      if (!decider) throw new Problem(409, 'wrong-status', 'No terms version of this Series awaits your decision');
      if ([v.maker_id, v.checker_id].includes(request.user!.id)) {
        await refuse(request, 'reject-series', target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
      }
      await transition(series.id, v.version, v.status, `status = 'REJECTED', ${decider} = $4`, [request.user!.id]);
      await audit(pool, request, 'reject-series', 'allowed', target);
      return respond(series.id);
    },
  );
}
