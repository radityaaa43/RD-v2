import { randomUUID } from 'node:crypto';
import { id as keccakText } from 'ethers';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import { stepNames, stoppedAt, type Deployments } from './deployments.ts';
import { assertMayDecide } from './decisions.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import { errorResponses as errors, Problem } from './problem.ts';

const statuses = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'DEPLOYING', 'DEPLOYED', 'ACTIVE', 'ABANDONED', 'COMPROMISED'] as const;

/** The RD attribute schema of the Terms Manifest (spec §2.5): Cash Token metadata, no supply, interest or maturity. */
const rdTermsSchema = {
  type: 'object',
  required: ['tokenName', 'symbol', 'currency', 'ledgerScale', 'mockRtgsConversionAccount', 'businessCalendar'],
  additionalProperties: false,
  properties: {
    tokenName: { type: 'string', minLength: 1, maxLength: 100 },
    symbol: { type: 'string', pattern: '^[A-Z0-9]{1,11}$' },
    currency: { const: 'IDR' },
    ledgerScale: { type: 'integer', minimum: 0, maximum: 18 },
    mockRtgsConversionAccount: { type: 'string', minLength: 1, maxLength: 100, description: 'Mock RTGS conversion account reference' },
    businessCalendar: { type: 'string', minLength: 1, maxLength: 100, description: 'Business Calendar reference' },
  },
} as const;

const stepSchema = {
  type: 'object',
  required: ['position', 'step', 'name', 'deploymentReference', 'transactionId', 'receipt', 'contractAddress', 'verification', 'completedAt'],
  properties: {
    position: { type: 'integer' },
    step: { type: 'string' },
    name: { type: 'string', description: 'The step as people read it' },
    deploymentReference: { type: 'string' },
    transactionId: { type: ['string', 'null'] },
    receipt: {
      type: ['object', 'null'],
      properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } },
    },
    contractAddress: { type: ['string', 'null'] },
    verification: { type: 'object', additionalProperties: true },
    completedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const instanceSchema = {
  type: 'object',
  required: [
    'id', 'instanceId', 'seriesCode', 'seriesId', 'termsVersion', 'terms', 'status', 'makerId', 'checkerId', 'termsManifestCid', 'group', 'module', 'hook', 'noto', 'failure', 'stoppedAt', 'createdAt',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    instanceId: { type: 'string', description: 'The Asset Instance id on AssetRegistry' },
    seriesCode: { type: 'string' },
    seriesId: { type: ['string', 'null'], description: 'The DFABI Series it represents; null for RD' },
    termsVersion: { type: ['integer', 'null'], description: "The Series' approved terms version it is bound to; null for RD" },
    terms: { type: 'object', additionalProperties: true, description: "RD's attribute schema, or the Series' approved terms" },
    status: { type: 'string', enum: statuses },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    termsManifestCid: { type: ['string', 'null'] },
    group: { type: ['string', 'null'], description: 'Address of the BI-only Pente group' },
    module: { type: ['string', 'null'], description: 'The Contract Module in the group; null for RD' },
    hook: { type: ['string', 'null'] },
    noto: { type: ['string', 'null'] },
    failure: { type: ['string', 'null'], description: 'Why the last deployment run stopped' },
    stoppedAt: { type: ['string', 'null'], description: 'The name of the step the last deployment run stopped at' },
    createdAt: { type: 'string', format: 'date-time' },
    steps: { type: 'array', items: stepSchema },
  },
} as const;

interface InstanceRow {
  id: string;
  instance_id: string;
  series_code: string;
  series_id: string | null;
  terms_version: number | null;
  terms: object;
  status: (typeof statuses)[number];
  maker_id: string;
  checker_id: string | null;
  terms_manifest_cid: string | null;
  group_address: string | null;
  module_address: string | null;
  hook_address: string | null;
  noto_address: string | null;
  failure: string | null;
  created_at: Date;
  created_at_key: string;
}

interface StepRow {
  position: number;
  step: string;
  deployment_reference: string;
  transaction_id: string | null;
  receipt: object | null;
  contract_address: string | null;
  verification: object;
  completed_at: Date;
}

const toInstance = (r: InstanceRow) => ({
  id: r.id,
  instanceId: r.instance_id,
  seriesCode: r.series_code,
  seriesId: r.series_id,
  termsVersion: r.terms_version,
  terms: r.terms,
  status: r.status,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  termsManifestCid: r.terms_manifest_cid,
  group: r.group_address,
  module: r.module_address,
  hook: r.hook_address,
  noto: r.noto_address,
  failure: r.failure,
  stoppedAt: stoppedAt(r.failure),
  createdAt: r.created_at.toISOString(),
});

const toStep = (s: StepRow) => ({
  position: s.position,
  step: s.step,
  name: stepNames[s.step] ?? s.step,
  deploymentReference: s.deployment_reference,
  transactionId: s.transaction_id,
  receipt: s.receipt,
  contractAddress: s.contract_address,
  verification: s.verification,
  completedAt: s.completed_at.toISOString(),
});

const columns = '*, created_at::text AS created_at_key';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const readers = ['bi.operator', 'bi.approver', 'bi.supervisor'] as const;

/**
 * Asset Instance deployment (FR-02, spec §5.1) for RD and for an approved DFABI Series: BI Operator makes, a different BI
 * Approver approves, the saga deploys.
 */
export async function assetInstanceRoutes(app: FastifyInstance, { pool, deployments }: { pool: pg.Pool; deployments: Deployments }) {
  const find = async (id: string) => {
    const { rows } = await pool.query<InstanceRow>(`SELECT ${columns} FROM asset_instance WHERE id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'asset-instance-not-found', 'Asset Instance not found');
    return rows[0];
  };
  /** Moves an instance from one status to the next, recording its checker if given; 409 when it is no longer in the status the action needs. */
  const transition = async (id: string, from: string, to: string, checkerId: string | null = null) => {
    const { rows } = await pool
      .query<InstanceRow>(
        `UPDATE asset_instance SET status = $3, checker_id = coalesce($4, checker_id), updated_at = now()
          WHERE id = $1 AND status = $2 RETURNING ${columns}`,
        [id, from, to, checkerId],
      )
      .catch((err: { code?: string }) => {
        if (err.code === '23505') throw new Problem(409, 'series-has-live-instance', 'This Series already has a live Asset Instance');
        throw err;
      });
    if (!rows[0]) throw new Problem(409, 'wrong-status', `The Asset Instance is not ${from}`);
    return rows[0];
  };
  const write = { config: { access: ['bi.operator'] as const, module: 'product-series' } };

  app.post<{ Body: { terms: object } | { seriesId: string } }>(
    '/v1/asset-instances',
    {
      ...write,
      schema: {
        summary: "Create the RD Asset Instance, or an approved Series' Asset Instance bound to its terms in force, as a draft (BI Operator)",
        body: {
          oneOf: [
            { type: 'object', required: ['terms'], additionalProperties: false, properties: { terms: rdTermsSchema } },
            { type: 'object', required: ['seriesId'], additionalProperties: false, properties: { seriesId: { type: 'string', format: 'uuid' } } },
          ],
        },
        response: { 201: instanceSchema, ...errors },
      },
    },
    async (request, reply) => {
      const id = randomUUID();
      let instance: { seriesCode: string; terms: object; seriesId: string | null; termsVersion: number | null };
      if ('seriesId' in request.body) {
        const { seriesId } = request.body;
        const { rows: series } = await pool.query<{ series_code: string }>('SELECT series_code FROM series WHERE id = $1', [seriesId]);
        if (!series[0]) throw new Problem(404, 'series-not-found', 'Series not found');
        const { rows: inForce } = await pool.query<{ version: number; terms: object }>(
          `SELECT version, terms FROM series_terms WHERE series_id = $1 AND status = 'APPROVED' ORDER BY version DESC LIMIT 1`,
          [seriesId],
        );
        if (!inForce[0]) {
          await refuse(pool, request, 'create-asset-instance', `series ${seriesId}`, new Problem(409, 'series-not-approved', 'Only a Series with approved terms deploys'));
        }
        instance = { seriesCode: series[0].series_code, terms: inForce[0]!.terms, seriesId, termsVersion: inForce[0]!.version };
      } else {
        instance = { seriesCode: 'RD', terms: request.body.terms, seriesId: null, termsVersion: null };
      }
      const { rows } = await pool.query<InstanceRow>(
        `INSERT INTO asset_instance (id, instance_id, series_code, terms, maker_id, series_id, terms_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${columns}`,
        [id, keccakText(`asset-instance/${id}`), instance.seriesCode, instance.terms, request.user!.id, instance.seriesId, instance.termsVersion],
      );
      await audit(pool, request, 'create-asset-instance', 'allowed', `asset-instance ${id}`);
      return reply.code(201).send(toInstance(rows[0]!));
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/asset-instances',
    {
      config: { access: readers, module: 'product-series' },
      schema: { summary: 'List Asset Instances', querystring: pageQuerySchema, response: { 200: pageSchema(instanceSchema), ...errors } },
    },
    async (request) => {
      return keysetPage<InstanceRow>(
        pool,
        request.query,
        `SELECT ${columns} FROM asset_instance
            WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY created_at, id LIMIT $3`,
        toInstance,
        (r) => [r.created_at_key, r.id],
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/asset-instances/:id',
    {
      config: { access: readers, module: 'product-series' },
      schema: { summary: 'One Asset Instance with its deployment steps', params: idParams, response: { 200: instanceSchema, ...errors } },
    },
    async (request) => {
      const instance = await find(request.params.id);
      const { rows } = await pool.query<StepRow>('SELECT * FROM deployment_step WHERE asset_instance_id = $1 ORDER BY position', [instance.id]);
      return { ...toInstance(instance), steps: rows.map(toStep) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/asset-instances/:id/submit',
    { ...write, schema: { summary: 'Submit a draft for approval (its maker)', params: idParams, response: { 200: instanceSchema, ...errors } } },
    async (request) => {
      const instance = await find(request.params.id);
      const target = `asset-instance ${instance.id}`;
      if (instance.maker_id !== request.user!.id) {
        await refuse(pool, request, 'submit-asset-instance', target, new Problem(403, 'not-maker', 'Only the maker submits a draft'));
      }
      const submitted = await transition(instance.id, 'DRAFT', 'PENDING_APPROVAL');
      await audit(pool, request, 'submit-asset-instance', 'allowed', target);
      return toInstance(submitted);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/asset-instances/:id/approve',
    {
      config: { access: ['bi.approver'], module: 'product-series' },
      schema: { summary: 'Approve and start deployment (BI Approver, never the maker)', params: idParams, response: { 200: instanceSchema, ...errors } },
    },
    async (request) => {
      const instance = await find(request.params.id);
      const target = `asset-instance ${instance.id}`;
      await assertMayDecide(pool, request, 'approve-asset-instance', target, { maker: instance.maker_id, approves: true });
      // The registry keeps one live instance of a Series: until the old one is declared COMPROMISED there, a replacement cannot register.
      const { rowCount: undeclared } = await pool.query(
        `SELECT 1 FROM asset_instance a JOIN registry_instance r ON r.instance_id = a.instance_id
          WHERE a.series_code = $1 AND a.status = 'COMPROMISED' AND r.status NOT IN ('COMPROMISED', 'RETIRED')`,
        [instance.series_code],
      );
      if (undeclared) await refuse(pool, request, 'approve-asset-instance', target, new Problem(409, 'compromise-not-declared', "This Series' earlier Asset Instance is not yet declared COMPROMISED"));
      const approved = await transition(instance.id, 'PENDING_APPROVAL', 'APPROVED', request.user!.id);
      await audit(pool, request, 'approve-asset-instance', 'allowed', target);
      deployments.start(instance.id);
      return toInstance(approved);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/asset-instances/:id/reject',
    {
      config: { access: ['bi.approver'], module: 'product-series' },
      schema: { summary: 'Reject a submission back to its maker as a draft (BI Approver, never the maker)', params: idParams, response: { 200: instanceSchema, ...errors } },
    },
    async (request) => {
      const instance = await find(request.params.id);
      const target = `asset-instance ${instance.id}`;
      await assertMayDecide(pool, request, 'reject-asset-instance', target, { maker: instance.maker_id, approves: false });
      const rejected = await transition(instance.id, 'PENDING_APPROVAL', 'DRAFT');
      await audit(pool, request, 'reject-asset-instance', 'allowed', target);
      return toInstance(rejected);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/asset-instances/:id/deploy',
    {
      ...write,
      schema: { summary: 'Resume an interrupted deployment from its last step', params: idParams, response: { 202: instanceSchema, ...errors } },
    },
    async (request, reply) => {
      const instance = await find(request.params.id);
      const target = `asset-instance ${instance.id}`;
      if (instance.status === 'ACTIVE') {
        await refuse(pool, request, 'deploy-asset-instance', target, new Problem(409, 'group-activated', 'Nothing is deployed into an activated hook group'));
      }
      if (!['APPROVED', 'DEPLOYING', 'DEPLOYED'].includes(instance.status)) {
        await refuse(pool, request, 'deploy-asset-instance', target, new Problem(409, 'not-deployable', 'Only an approved Asset Instance deploys'));
      }
      await audit(pool, request, 'deploy-asset-instance', 'allowed', target);
      deployments.start(instance.id);
      return reply.code(202).send(toInstance(instance));
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/asset-instances/:id/abandon',
    { ...write, schema: { summary: 'Abandon a deployment not yet registered', params: idParams, response: { 200: instanceSchema, ...errors } } },
    async (request) => {
      const target = `asset-instance ${request.params.id}`;
      try {
        await deployments.abandon(request.params.id);
      } catch (err) {
        if (err instanceof Problem && err.status === 409) await refuse(pool, request, 'abandon-asset-instance', target, err);
        throw err;
      }
      await audit(pool, request, 'abandon-asset-instance', 'allowed', target);
      return toInstance(await find(request.params.id));
    },
  );
}
