// Retirement of a DFABI Series (spec §5.11, FR-12, AC-12.1, ADR-0011): the business end of life, irreversible.
//
// A BI Operator requests it for a MATURED (or COMPROMISED) Series once every ledger and application condition holds; a
// different BI Approver approves, and for SBN the Issuer Representative gives the Issuer's approval. BI's backend then runs
// a reconciliation, checks every condition again, moves the DFABI hook to RETIRED (`bi.policy.admin`; the hook refuses while
// its mirror holds any supply) and mirrors it in the registry (`bi.asset.registrar`), where every Organization's backend
// discovers it. Retirement changes status only: the Asset Instance, its BDT and Terms Manifest, its transaction history and
// its registry entry all remain for audit. A RETIRED Series never comes back and takes no business operation anywhere.
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, auditSystem, refuse } from './audit.ts';
import { couponDates } from './bdt.ts';
import { transaction } from './db.ts';
import { dfabiSigningIdentities } from './instances.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { assertMayDecide } from './decisions.ts';
import type { HookGroup, PaladinAdapter, RegistryStatus } from './paladin.ts';
import { trancheDistribution } from './tranche-distribution.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import type { Trigger } from './reconciliation.ts';

const operationType = 'dfabi.retirement';
/** DFABI.Status in the hook (spec §5.11). */
const retired = 5;
/** What a Retirement may start from: the end of the lifecycle, or a security incident once supply is proven zero. */
const retirable: RegistryStatus[] = ['MATURED', 'COMPROMISED'];
const keyOf = (id: string, step: 'hook' | 'registry') => `retirement/${id}/${step}`;

/** The ledger and application conditions of §5.11, in its order; the approvals (items 8 and 9) are the request's own. */
export const retirementConditions = [
  'redemptions-settled',
  'supply-zero',
  'no-custodian-inventory',
  'no-open-lock',
  'final-coupon-complete',
  'funding-reconciled',
  'reconciled',
] as const;
type Condition = { condition: (typeof retirementConditions)[number]; met: boolean; detail: string | null };

type Status = 'PENDING_APPROVAL' | 'PENDING_ISSUER_APPROVAL' | 'APPROVED' | 'RETIRED' | 'REJECTED';

interface SeriesRow {
  id: string;
  instance_id: string;
  series_code: string;
  noto_address: string;
  hook_address: string;
  group_address: string;
  group_id: string;
  terms: { maturityDate: string; firstCouponDate?: string };
  configuration: ProductConfiguration;
}

interface RetirementRow {
  id: string;
  asset_instance_id: string;
  instance_id: string;
  series_code: string;
  status: Status;
  conditions: Condition[];
  maker_id: string;
  checker_id: string | null;
  issuer_representative_id: string | null;
  reconciliation_run_id: string | null;
  hook_receipt: { transactionHash: string; blockNumber: number } | null;
  registry_receipt: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
  created_at: Date;
  decided_at: Date | null;
  retired_at: Date | null;
}

const columns = `r.*, a.instance_id, a.series_code FROM retirement r JOIN asset_instance a ON a.id = r.asset_instance_id`;

/** BI's DFABI Series by Asset Instance, with what the conditions read. */
async function seriesOf(pool: pg.Pool, assetInstanceId: string) {
  const { rows } = await pool.query<SeriesRow>(
    `SELECT a.id, a.instance_id, a.series_code, a.noto_address, a.hook_address, a.group_address, g.verification->>'groupId' AS group_id, st.terms, p.configuration
       FROM asset_instance a
       JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
       JOIN series s ON s.id = a.series_id JOIN product p ON p.id = s.product_id
       JOIN series_terms st ON st.series_id = a.series_id AND st.version = a.terms_version
      WHERE a.id = $1 AND a.status = 'ACTIVE'`,
    [assetInstanceId],
  );
  return rows[0];
}

/**
 * Whether a Series may retire now (§5.11 items 1 to 7), each condition with why it is not met. Canonical Noto (BI's node
 * holds every state of the token) for supply; the hook's mirror for inventory and delegated locks; the application
 * database for obligations, coupons, sweeps and reconciliation. `run` is the reconciliation run to rely on; the latest
 * otherwise.
 */
async function check(pool: pg.Pool, paladin: PaladinAdapter, custodian: string, s: SeriesRow, run?: string): Promise<Condition[]> {
  const instanceId = s.instance_id.toLowerCase();
  const group: HookGroup = { id: s.group_id, address: s.group_address };
  const result: Condition[] = [];
  const add = (condition: Condition['condition'], detail: string | null) => result.push({ condition, met: detail === null, detail });

  const open = await pool.query<{ n: string }>(
    `SELECT (SELECT count(*) FROM redemption_event WHERE lower(instance_id) = $1 AND status IN ('PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'FUNDED'))
          + (SELECT count(*) FROM redemption WHERE lower(instance_id) = $1 AND status <> 'SETTLED') AS n`,
    [instanceId],
  );
  add('redemptions-settled', open.rows[0]!.n === '0' ? null : 'A Redemption obligation is still open');

  const [supply, custodianAddress] = [await paladin.notoSupply(s.noto_address), (await paladin.resolveSigningIdentity(custodian)).toLowerCase()];
  const mirror = await paladin.hookMirror(group, s.hook_address, [custodianAddress]);
  add('supply-zero', supply.total !== '0' ? `Canonical Noto supply is ${supply.total}` : mirror.totalSupply !== '0' ? `The hook's mirror still shows supply ${mirror.totalSupply}` : null);
  const canonicalInventory = Object.entries(supply.balances).find(([owner]) => owner.toLowerCase() === custodianAddress)?.[1] ?? '0';
  add('no-custodian-inventory', canonicalInventory !== '0' || mirror.balances[custodianAddress] !== '0' ? 'bi.custodian still holds inventory' : null);
  const locks = await paladin.delegatedLocks(group, s.hook_address);
  add('no-open-lock', locks.length ? `${locks.length} delegated lock(s) not ended in the hook's mirror` : null);

  // The final Coupon Event (if the Series pays coupons) and every earlier one: the latest event of each coupon date CLOSED.
  if (s.terms.firstCouponDate) {
    const { rows } = await pool.query<{ coupon_date: string; status: string; payment_status: string | null }>(
      `SELECT DISTINCT ON (coupon_date) coupon_date::text AS coupon_date, status, payment_status FROM coupon_event WHERE lower(instance_id) = $1 ORDER BY coupon_date, created_at DESC`,
      [instanceId],
    );
    const final = couponDates(s.terms.firstCouponDate, s.terms.maturityDate).at(-1)!;
    const unclosed = rows.filter((e) => e.payment_status !== 'CLOSED');
    add('final-coupon-complete', !rows.some((e) => e.coupon_date === final && e.payment_status === 'CLOSED') ? `The final Coupon Event (${final}) is not complete` : unclosed.length ? `The Coupon Event of ${unclosed[0]!.coupon_date} is not complete` : null);
  } else add('final-coupon-complete', null);

  // Proceeds: every Tranche whose settled Awards paid RD into the Treasury Wallet is swept, and no sweep is in flight.
  const tranches = await pool.query<{ tranche_reference: string; swept: boolean; in_flight: boolean }>(
    `SELECT t.tranche_reference,
            EXISTS (SELECT 1 FROM proceeds_sweep w WHERE w.tranche_id = t.id AND w.status = 'SWEPT') AS swept,
            EXISTS (SELECT 1 FROM proceeds_sweep w WHERE w.tranche_id = t.id AND w.status IN ('PENDING_APPROVAL', 'APPROVED', 'CREDIT_PENDING')) AS in_flight
       FROM tranche t WHERE t.asset_instance_id = $1 AND t.status = 'APPROVED'`,
    [s.id],
  );
  let funding: string | null = null;
  for (const t of tranches.rows) {
    if (t.in_flight) funding = `The proceeds sweep of ${t.tranche_reference} is not complete`;
    else if (!t.swept && (await trancheDistribution(pool, paladin, t.tranche_reference)).received > 0n) funding = `The proceeds of ${t.tranche_reference} are not swept`;
  }
  add('funding-reconciled', funding);

  // Noto, mirror and application database: the run read the ledger and found nothing unexplained, about this Series either.
  const runs = await pool.query<{ id: string; clean: boolean }>(
    `SELECT r.id, r.failure IS NULL AND NOT EXISTS (
              SELECT 1 FROM reconciliation_finding f WHERE f.run_id = r.id AND f.detail->>'evidence' IS DISTINCT FROM 'true'
                 AND (f.class = 'MISMATCH' OR (f.subject = $2 AND f.class <> 'EXPECTED'))) AS clean
       FROM reconciliation_run r WHERE $1::uuid IS NULL OR r.id = $1 ORDER BY r.started_at DESC, r.id DESC LIMIT 1`,
    [run ?? null, s.series_code],
  );
  add('reconciled', !runs.rows[0] ? 'No reconciliation run yet' : runs.rows[0].clean ? null : 'The reconciliation run is not clean');
  return result;
}

const unmet = (conditions: Condition[]) => conditions.filter((c) => !c.met);

/** Each approved Retirement: a fresh reconciliation run, every condition again, then the hook and the registry, in order. */
export function retirements({
  pool,
  paladin,
  registry,
  custodian,
  reconcile,
  log,
}: {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  registry?: string;
  custodian: string;
  reconcile: (trigger: Trigger) => Promise<{ runId: string | null }>;
  log: FastifyBaseLogger;
}) {
  const wait = (id: string, why: string) => pool.query('UPDATE retirement SET failure = $2 WHERE id = $1', [id, why.slice(0, 500)]);

  async function step(r: RetirementRow, paladin: PaladinAdapter, registry: string) {
    const s = await seriesOf(pool, r.asset_instance_id);
    if (!s) return wait(r.id, 'The Series has no active Asset Instance');
    if (!r.hook_receipt) {
      // Fail closed: nothing changes unless every condition holds again, after a reconciliation run of its own.
      const before = unmet(await check(pool, paladin, custodian, s));
      if (before.some((c) => c.condition !== 'reconciled')) return wait(r.id, before.map((c) => c.detail).join('; '));
      const { runId } = await reconcile('RETIREMENT');
      if (!runId) return wait(r.id, 'No reconciliation run could be made');
      const after = unmet(await check(pool, paladin, custodian, s, runId));
      if (after.length) return wait(r.id, after.map((c) => c.detail).join('; '));
      const receipt = await ledgerWrite(pool, keyOf(r.id, 'hook'), (key) =>
        paladin.sendToHook(key, { id: s.group_id, address: s.group_address }, s.hook_address, dfabiSigningIdentities.policyAdmin, 'setStatus', [retired]),
      );
      r.hook_receipt = { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
      await pool.query('UPDATE retirement SET hook_receipt = $2, reconciliation_run_id = $3 WHERE id = $1', [r.id, r.hook_receipt, runId]);
    }
    // The registry mirrors the hook (spec §5.11); retried until it does.
    const receipt = await ledgerWrite(pool, keyOf(r.id, 'registry'), (key) => paladin.setRegistryStatus(key, registry, dfabiSigningIdentities.registrar, s.instance_id, 'RETIRED'));
    await pool.query(`UPDATE retirement SET status = 'RETIRED', registry_receipt = $2, failure = NULL, retired_at = now() WHERE id = $1`, [
      r.id,
      { transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber },
    ]);
    await auditSystem(pool, 'retire-series', 'allowed', `retirement ${r.id}`);
  }

  async function run(paladin: PaladinAdapter, registry: string) {
    const { rows } = await pool.query<RetirementRow>(`SELECT ${columns} WHERE r.status = 'APPROVED' ORDER BY r.created_at`);
    for (const r of rows) {
      try {
        await step(r, paladin, registry);
      } catch (err) {
        await wait(r.id, err instanceof Error ? err.message : String(err));
        log.warn({ errorCategory: 'retirement-step-failed' }, 'Retirement step failed; it is retried');
      }
    }
  }

  return {
    operationType,
    async run() {
      if (paladin && registry) await run(paladin, registry);
    },
  };
}

const conditionSchema = {
  type: 'object',
  required: ['condition', 'met', 'detail'],
  properties: { condition: { type: 'string', enum: retirementConditions }, met: { type: 'boolean' }, detail: { type: ['string', 'null'], description: 'Why it is not met' } },
} as const;
const evidence = { type: ['object', 'null'], properties: { transactionHash: { type: 'string' }, blockNumber: { type: 'integer' } } } as const;
const retirementSchema = {
  type: 'object',
  required: ['id', 'assetInstanceId', 'instanceId', 'seriesCode', 'status', 'conditions', 'makerId', 'checkerId', 'issuerRepresentativeId', 'hook', 'registry', 'failure', 'createdAt', 'decidedAt', 'retiredAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    assetInstanceId: { type: 'string', format: 'uuid' },
    instanceId: { type: 'string' },
    seriesCode: { type: 'string' },
    status: { type: 'string', enum: ['PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'RETIRED', 'REJECTED'] },
    conditions: { type: 'array', items: conditionSchema, description: 'As checked when the request was made' },
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    issuerRepresentativeId: { type: ['string', 'null'] },
    reconciliationRunId: { type: ['string', 'null'], description: 'The clean reconciliation run the Retirement relied on' },
    hook: { ...evidence, description: "The hook's move to RETIRED" },
    registry: { ...evidence, description: "The registry's move to RETIRED" },
    failure: { type: ['string', 'null'], description: 'Why an approved Retirement waits' },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
    retiredAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

const toRetirement = (r: RetirementRow) => ({
  id: r.id,
  assetInstanceId: r.asset_instance_id,
  instanceId: r.instance_id,
  seriesCode: r.series_code,
  status: r.status,
  conditions: r.conditions,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  issuerRepresentativeId: r.issuer_representative_id,
  reconciliationRunId: r.reconciliation_run_id,
  hook: r.hook_receipt,
  registry: r.registry_receipt,
  failure: r.failure,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
  retiredAt: r.retired_at?.toISOString() ?? null,
});

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const readers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.issuer-rep'] as const;

export async function retirementRoutes(app: FastifyInstance, { pool, paladin, registry, custodian }: { pool: pg.Pool; paladin?: PaladinAdapter; registry?: string; custodian: string }) {
  const find = async (id: string) => {
    const { rows } = await pool.query<RetirementRow>(`SELECT ${columns} WHERE r.id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'retirement-not-found', 'Retirement not found');
    return rows[0];
  };
  const ledger = () => {
    if (!paladin || !registry) throw new Problem(502, 'ledger-unconfigured', 'This Organization has no Paladin node or AssetRegistry configured');
    return { paladin, registry };
  };
  const series = async (assetInstanceId: string) => {
    const s = await seriesOf(pool, assetInstanceId);
    if (!s) throw new Problem(404, 'not-found', 'No deployed DFABI Series with that Asset Instance');
    return s;
  };

  app.get<{ Querystring: { assetInstanceId: string } }>(
    '/v1/retirements/conditions',
    {
      config: { access: [...readers] },
      schema: {
        summary: "Whether a Series may retire now: its lifecycle status and each condition of spec §5.11, read from the ledger and this backend's records",
        querystring: { type: 'object', required: ['assetInstanceId'], properties: { assetInstanceId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            required: ['seriesCode', 'status', 'conditions'],
            properties: { seriesCode: { type: 'string' }, status: { type: 'string', description: 'The lifecycle status in AssetRegistry' }, conditions: { type: 'array', items: conditionSchema } },
          },
          ...errors,
          502: problemResponse,
        },
      },
    },
    async (request) => {
      const { paladin, registry } = ledger();
      const s = await series(request.query.assetInstanceId);
      const { status } = await paladin.registryEntry(registry, s.instance_id);
      return { seriesCode: s.series_code, status, conditions: await check(pool, paladin, custodian, s) };
    },
  );

  app.get(
    '/v1/retirements',
    {
      config: { access: [...readers] },
      schema: { summary: 'Retirements, newest first', response: { 200: { type: 'array', items: retirementSchema }, ...errors } },
    },
    // ponytail: unpaged; at most one live Retirement per Series.
    async () => (await pool.query<RetirementRow>(`SELECT ${columns} ORDER BY r.created_at DESC, r.id`)).rows.map(toRetirement),
  );

  app.post<{ Body: { assetInstanceId: string } }>(
    '/v1/retirements',
    {
      config: { access: ['bi.operator'] },
      schema: {
        summary: 'Request the Retirement of a MATURED Series (BI Operator) once every condition of spec §5.11 holds; a BI Approver then decides',
        body: { type: 'object', required: ['assetInstanceId'], additionalProperties: false, properties: { assetInstanceId: { type: 'string', format: 'uuid' } } },
        response: { 201: retirementSchema, ...errors, 502: problemResponse },
      },
    },
    async (request, reply) => {
      const action = 'request-retirement';
      const target = `asset-instance ${request.body.assetInstanceId}`;
      const { paladin, registry } = ledger();
      const s = await series(request.body.assetInstanceId);
      const { status } = await paladin.registryEntry(registry, s.instance_id);
      if (!retirable.includes(status)) return refuse(pool, request, action, target, new Problem(409, 'wrong-status', `The Series is ${status}: only a MATURED or COMPROMISED Series retires`));
      const live = await pool.query(`SELECT 1 FROM retirement WHERE asset_instance_id = $1 AND status <> 'REJECTED'`, [s.id]);
      const exists = new Problem(409, 'retirement-exists', 'The Series already has a Retirement requested or done');
      if (live.rowCount) return refuse(pool, request, action, target, exists);
      const conditions = await check(pool, paladin, custodian, s);
      const missing = unmet(conditions);
      if (missing.length) return refuse(pool, request, action, target, new Problem(409, 'retirement-conditions-unmet', missing.map((c) => c.detail).join('; ')));
      const { rows } = await pool
        .query<{ id: string }>('INSERT INTO retirement (asset_instance_id, conditions, maker_id) VALUES ($1, $2, $3) RETURNING id', [s.id, JSON.stringify(conditions), request.user!.id])
        .catch(async (err: { code?: string }) => {
          if (err.code !== '23505') throw err;
          return refuse(pool, request, action, target, exists);
        });
      await audit(pool, request, action, 'allowed', `retirement ${rows[0]!.id}`);
      return reply.code(201).send(toRetirement(await find(rows[0]!.id)));
    },
  );

  /** A decision: the BI Approver's, then for SBN the Issuer Representative's; never the maker's, nor twice by one person. */
  const decide = async (request: FastifyRequest<{ Params: { id: string } }>, decision: 'approve' | 'issuer-approve' | 'reject') => {
    const action = `${decision}-retirement`;
    const r = await find(request.params.id);
    const target = `retirement ${r.id}`;
    const awaiting = r.status === 'PENDING_APPROVAL' ? 'bi.approver' : r.status === 'PENDING_ISSUER_APPROVAL' ? 'bi.issuer-rep' : null;
    const wrong = (state: string) => refuse(pool, request, action, target, new Problem(409, 'wrong-status', `The Retirement is not ${state}`));
    if (decision === 'approve' && r.status !== 'PENDING_APPROVAL') await wrong('PENDING_APPROVAL');
    if (decision === 'issuer-approve' && r.status !== 'PENDING_ISSUER_APPROVAL') await wrong('PENDING_ISSUER_APPROVAL');
    if (decision === 'reject' && (!awaiting || !request.user!.roles.includes(awaiting))) await wrong('awaiting your decision');
    await assertMayDecide(pool, request, action, target, { maker: r.maker_id, deciders: [r.checker_id], approves: decision !== 'reject' });
    let to: Status = 'REJECTED';
    if (decision === 'approve') to = (await series(r.asset_instance_id)).configuration.issuerApprovalRequired ? 'PENDING_ISSUER_APPROVAL' : 'APPROVED';
    else if (decision === 'issuer-approve') to = 'APPROVED';
    const decider = awaiting === 'bi.issuer-rep' ? 'issuer_representative_id' : 'checker_id';
    // The decision and its audit record commit together; a refusal is audited on its own connection, so it stays.
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`UPDATE retirement SET status = $2, ${decider} = $3, decided_at = now() WHERE id = $1 AND status = $4`, [r.id, to, request.user!.id, r.status]);
      if (!rowCount) await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Retirement changed meanwhile'));
      await audit(db, request, action, 'allowed', target);
    });
    return toRetirement(await find(r.id));
  };

  const decisions = [
    ['approve', ['bi.approver'], 'Approve a Retirement (BI Approver, never its maker); an SBN Series then awaits the Issuer Representative'],
    ['issuer-approve', ['bi.issuer-rep'], "Give the Issuer's approval to the Retirement of an SBN Series (Issuer Representative)"],
    ['reject', ['bi.approver', 'bi.issuer-rep'], 'Reject the Retirement awaiting your decision'],
  ] as const;
  for (const [decision, access, summary] of decisions) {
    app.post<{ Params: { id: string } }>(`/v1/retirements/:id/${decision}`, { config: { access: [...access] }, schema: { summary, params: idParams, response: { 200: retirementSchema, ...errors } } }, (request) =>
      decide(request, decision),
    );
  }
}
