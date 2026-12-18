// RD policy administration (spec §6.2 to §6.4, FR-13): the six Garuda limits, the pause, market status and Wallet
// freeze flags, and the Wallets eligible to send and receive an RD transfer (spec §6.1 rule 3) live in the RD hook's private state and change only through `bi.policy.admin`, without redeploy. Every
// change is the hook's next `policyVersion`, recorded here as the private audit trail (AC-13.1).
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit } from './audit.ts';
import { rdInstance, rdSigningIdentities } from './deployments.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import type { HookGroup, HookMethod, PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses, Problem, problemResponse } from './problem.ts';

/** BI's six RD limits (spec §6.3), raw ledger units as decimal strings; '0' means the limit is not active. */
export interface RdLimits {
  totalCirculation: string;
  perIssuance: string;
  perRedemption: string;
  perTransfer: string;
  maximumBalance: string;
  minimumBalance: string;
}

export interface FrozenWallet {
  organizationId: string;
  wallet: string;
}

export interface RdPolicy {
  limits: RdLimits;
  paused: boolean;
  marketOpen: boolean;
  frozenWallets: FrozenWallet[];
  /** The Wallets the hook lets send and receive an RD transfer (#82); none at deployment. */
  eligibleWallets: FrozenWallet[];
}

export type RdPolicyChange =
  | { change: 'limits'; limits: RdLimits }
  | { change: 'pause'; paused: boolean }
  | { change: 'market'; open: boolean }
  | ({ change: 'freeze'; frozen: boolean } & FrozenWallet)
  | ({ change: 'eligibility'; eligible: boolean } & FrozenWallet);

/** Spec §6.2: every limit available, only the circulation cap active at Rp10 triliun (ledger scale 4). */
export const defaultRdPolicy: RdPolicy = {
  limits: { totalCirculation: '100000000000000000', perIssuance: '0', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' },
  paused: false,
  marketOpen: true,
  frozenWallets: [],
  eligibleWallets: [],
};

const raw = { type: 'string', pattern: '^(0|[1-9][0-9]*)$', maxLength: 78, description: "Raw ledger units (scale 4); '0' is not active" } as const;
const limitsSchema = {
  type: 'object',
  required: ['totalCirculation', 'perIssuance', 'perRedemption', 'perTransfer', 'maximumBalance', 'minimumBalance'],
  additionalProperties: false,
  properties: { totalCirculation: raw, perIssuance: raw, perRedemption: raw, perTransfer: raw, maximumBalance: raw, minimumBalance: raw },
} as const;
const walletFields = {
  organizationId: { type: 'string', pattern: '^[a-z]{1,32}$', description: 'BI or a bank of the approved Organization configuration' },
  wallet: { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]*$', maxLength: 100, description: 'Wallet id' },
} as const;
const frozenWalletSchema = { type: 'object', required: ['organizationId', 'wallet'], additionalProperties: false, properties: walletFields } as const;
const policySchema = {
  type: 'object',
  required: ['limits', 'paused', 'marketOpen', 'frozenWallets', 'eligibleWallets'],
  properties: {
    limits: limitsSchema,
    paused: { type: 'boolean' },
    marketOpen: { type: 'boolean' },
    frozenWallets: { type: 'array', items: frozenWalletSchema },
    eligibleWallets: { type: 'array', items: frozenWalletSchema },
  },
} as const;
const flag = (change: string, field: string) =>
  ({ type: 'object', required: ['change', field], additionalProperties: false, properties: { change: { const: change }, [field]: { type: 'boolean' } } }) as const;
const changeSchema = {
  oneOf: [
    { type: 'object', required: ['change', 'limits'], additionalProperties: false, properties: { change: { const: 'limits' }, limits: limitsSchema } },
    flag('pause', 'paused'),
    flag('market', 'open'),
    {
      type: 'object',
      required: ['change', 'organizationId', 'wallet', 'frozen'],
      additionalProperties: false,
      properties: { change: { const: 'freeze' }, ...walletFields, frozen: { type: 'boolean' } },
    },
    {
      type: 'object',
      required: ['change', 'organizationId', 'wallet', 'eligible'],
      additionalProperties: false,
      properties: { change: { const: 'eligibility' }, ...walletFields, eligible: { type: 'boolean' } },
    },
  ],
} as const;
const versionSchema = {
  type: 'object',
  required: ['version', 'change', 'policy', 'changedBy', 'changedByName', 'transactionHash', 'createdAt'],
  properties: {
    version: { type: 'integer' },
    change: { type: 'object', additionalProperties: true, properties: { change: { type: 'string' } } },
    policy: policySchema,
    changedBy: { type: ['string', 'null'], description: 'The BI Policy Administrator; null for the deployment' },
    changedByName: { type: ['string', 'null'] },
    transactionHash: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

interface VersionRow {
  instance_id: string;
  version: number;
  status: 'PENDING' | 'APPLIED';
  change: RdPolicyChange | { change: 'initialize' };
  policy: RdPolicy;
  changed_by: string | null;
  changed_by_name?: string | null;
  transaction_hash: string | null;
  created_at: Date;
}

const toVersion = (r: VersionRow) => ({
  version: r.version,
  change: r.change,
  policy: r.policy,
  changedBy: r.changed_by,
  changedByName: r.changed_by_name ?? null,
  transactionHash: r.transaction_hash,
  createdAt: r.created_at.toISOString(),
});

const sameWallet = (a: FrozenWallet) => (b: FrozenWallet) => a.organizationId === b.organizationId && a.wallet === b.wallet;

/** The policy after a change; refuses what the hook would refuse, so a refusal changes nothing on either side. */
function applyChange(policy: RdPolicy, c: RdPolicyChange): RdPolicy {
  switch (c.change) {
    case 'limits': {
      const { maximumBalance: max, minimumBalance: min } = c.limits;
      if (max !== '0' && min !== '0' && BigInt(min) > BigInt(max)) {
        throw new Problem(400, 'invalid-limits', 'The minimum balance is above the maximum balance');
      }
      return { ...policy, limits: c.limits };
    }
    case 'pause':
      return { ...policy, paused: c.paused };
    case 'market':
      return { ...policy, marketOpen: c.open };
    case 'freeze': {
      const others = policy.frozenWallets.filter((w) => !sameWallet(w)(c));
      return { ...policy, frozenWallets: c.frozen ? [...others, { organizationId: c.organizationId, wallet: c.wallet }] : others };
    }
    case 'eligibility': {
      const others = policy.eligibleWallets.filter((w) => !sameWallet(w)(c));
      return { ...policy, eligibleWallets: c.eligible ? [...others, { organizationId: c.organizationId, wallet: c.wallet }] : others };
    }
  }
}

/** The hook call that makes a change, with its version first. */
async function hookCall(paladin: PaladinAdapter, version: number, c: RdPolicyChange): Promise<[HookMethod, unknown[]]> {
  switch (c.change) {
    case 'limits':
      return ['setLimits', [version, c.limits]];
    case 'pause':
      return ['setPaused', [version, c.paused]];
    case 'market':
      return ['setMarketOpen', [version, c.open]];
    case 'freeze':
      return ['setFrozen', [version, await paladin.resolveSigningIdentity(`${c.wallet}@${c.organizationId}`), c.frozen]];
    case 'eligibility':
      return ['setEligible', [version, await paladin.resolveSigningIdentity(`${c.wallet}@${c.organizationId}`), c.eligible]];
  }
}

/** The first version, written by the deployment saga once `initializePolicy` landed. */
export async function recordInitialPolicy(db: pg.Pool, instanceId: string, version: number, transactionHash: string) {
  await db.query(
    `INSERT INTO rd_policy_version (instance_id, version, status, change, policy, transaction_hash)
     VALUES ($1, $2, 'APPLIED', '{"change":"initialize"}', $3, $4) ON CONFLICT DO NOTHING`,
    [instanceId, version, defaultRdPolicy, transactionHash],
  );
}

/** The policy in force on an RD instance (the active one by default), as its last applied version recorded it. */
export async function currentRdPolicy(db: pg.Pool | pg.PoolClient, instanceId: string | null = null) {
  const { rows } = await db.query<VersionRow & { pending: boolean }>(
    `SELECT v.*, EXISTS (SELECT 1 FROM rd_policy_version p WHERE p.instance_id = v.instance_id AND p.status = 'PENDING') AS pending
       FROM rd_policy_version v JOIN asset_instance a ON a.instance_id = v.instance_id
      WHERE v.status = 'APPLIED' AND (a.instance_id = $1 OR ($1 IS NULL AND a.series_code = 'RD' AND a.status = 'ACTIVE'))
      ORDER BY v.version DESC LIMIT 1`,
    [instanceId],
  );
  const r = rows[0];
  return r && { instanceId: r.instance_id, policyVersion: r.version, pending: r.pending, policy: r.policy };
}

/**
 * BI's pre-check of an RD Issuance against the policy in force (spec §5.2 step 3), so the hook's refusal of the mint
 * never comes after the debit. The circulation cap and maximum balance need the reconciled mirror: the hook alone
 * checks them.
 */
export function issuanceRefusal(current: Awaited<ReturnType<typeof currentRdPolicy>>, c: { organization_id: string; wallet: string; amount: string }) {
  return conversionRefusal(current, c, 'perIssuance');
}

/**
 * BI's pre-check of an RD Redemption (spec §5.4) before the bank locks anything. Minimum balance needs the bank's
 * spendable balance at the burn-lock: the hook alone checks it.
 */
export function redemptionRefusal(current: Awaited<ReturnType<typeof currentRdPolicy>>, c: { organization_id: string; wallet: string; amount: string }) {
  return conversionRefusal(current, c, 'perRedemption');
}

function conversionRefusal(
  current: Awaited<ReturnType<typeof currentRdPolicy>>,
  c: { organization_id: string; wallet: string; amount: string },
  limit: 'perIssuance' | 'perRedemption',
) {
  if (!current) return 'RD has no recorded policy';
  const { limits, paused, marketOpen, frozenWallets } = current.policy;
  if (paused) return 'RD is paused';
  if (!marketOpen) return 'The RD market is closed';
  if (frozenWallets.some(sameWallet({ organizationId: c.organization_id, wallet: c.wallet }))) return 'The wallet is frozen';
  if (limits[limit] !== '0' && BigInt(c.amount) > BigInt(limits[limit])) return `The amount is above the ${limit === 'perIssuance' ? 'per-issuance' : 'per-redemption'} limit`;
  return null;
}

/**
 * BI's pre-check of a Coupon Payment (spec §5.9): on freeze, loss of eligibility, pause or a closed market the payment is
 * held (PAYMENT_BLOCKED), never dropped. The hook still checks the transfer itself.
 */
export function couponPaymentRefusal(current: Awaited<ReturnType<typeof currentRdPolicy>>, beneficiary: FrozenWallet, amount: string) {
  if (!current) return 'RD has no recorded policy';
  const { limits, paused, marketOpen, frozenWallets, eligibleWallets } = current.policy;
  const treasury = { organizationId: 'bi', wallet: 'bi.rd.treasury' };
  if (paused) return 'RD is paused';
  if (!marketOpen) return 'The RD market is closed';
  for (const [w, whose] of [[treasury, "BI's Treasury Wallet"], [beneficiary, "The bank's RD Settlement Wallet"]] as const) {
    if (frozenWallets.some(sameWallet(w))) return `${whose} is frozen`;
    if (!eligibleWallets.some(sameWallet(w))) return `${whose} is not eligible`;
  }
  if (limits.perTransfer !== '0' && BigInt(amount) > BigInt(limits.perTransfer)) return 'The amount is above the per-transfer limit';
  return null;
}

const ledgerFailure = () => new Problem(502, 'ledger-write-failed', 'The RD hook did not confirm the policy change');

/** An RD instance's hook, as the deployment saga recorded it. */
export interface RdHook {
  instanceId: string;
  group: HookGroup;
  hook: string;
}

/**
 * Changes RD policy through `bi.policy.admin`, one change at a time, on the active RD instance unless `target` names one. A change is PENDING from before its ledger write;
 * a PENDING change left by a lost reply is sent again under its own idempotency key before any new change, so it is
 * found, not sent twice. A change the hook refused is dropped; any other failure keeps it PENDING.
 */
export async function changeRdPolicy(pool: pg.Pool, paladin: PaladinAdapter, change: RdPolicyChange, actorId: string | null, target?: RdHook) {
  const rd = target ?? (await rdInstance(pool));
  if (!rd) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
  const client = await pool.connect();
  const lock = `rd-policy:${rd.instanceId}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [lock]);
    try {
      const send = async (row: VersionRow) => {
        const [method, args] = await hookCall(paladin, row.version, row.change as RdPolicyChange);
        try {
          const receipt = await paladin.sendToHook(`rd-policy/${rd.instanceId}/${row.version}`, rd.group, rd.hook, rdSigningIdentities.policyAdmin, method, args);
          const { rows } = await client.query<VersionRow>(
            `UPDATE rd_policy_version v SET status = 'APPLIED', transaction_hash = $3 WHERE instance_id = $1 AND version = $2
             RETURNING v.*, (SELECT display_name FROM app_user WHERE id = v.changed_by) AS changed_by_name`,
            [rd.instanceId, row.version, receipt.transactionHash],
          );
          return rows[0]!;
        } catch (err) {
          if (err instanceof Error && err.message.includes('reverted')) {
            await client.query('DELETE FROM rd_policy_version WHERE instance_id = $1 AND version = $2', [rd.instanceId, row.version]);
          }
          throw ledgerFailure();
        }
      };

      const { rows: pending } = await client.query<VersionRow>(`SELECT * FROM rd_policy_version WHERE instance_id = $1 AND status = 'PENDING'`, [rd.instanceId]);
      if (pending[0]) await send(pending[0]).catch(() => undefined);

      const current = await currentRdPolicy(client, rd.instanceId);
      if (!current || current.pending) throw ledgerFailure();
      const { rows } = await client.query<VersionRow>(
        `INSERT INTO rd_policy_version (instance_id, version, status, change, policy, changed_by) VALUES ($1, $2, 'PENDING', $3, $4, $5) RETURNING *`,
        [rd.instanceId, current.policyVersion + 1, change, applyChange(current.policy, change), actorId],
      );
      return toVersion(await send(rows[0]!));
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lock]);
    }
  } finally {
    client.release();
  }
}

const readers = ['bi.policy-admin', 'bi.supervisor'] as const;

/** BI-only: the BI Policy Administrator views and changes RD policy; BI Supervisor views it. */
export async function rdPolicyRoutes(
  app: FastifyInstance,
  { pool, paladin, organizationId, peers }: { pool: pg.Pool; paladin?: PaladinAdapter; organizationId: string; peers?: PeerDirectory },
) {
  const config = { access: readers, module: 'rd-policy' };

  app.get(
    '/v1/rd/policy',
    {
      config,
      schema: {
        summary: 'The RD policy in force: Garuda limits, pause, market status, frozen and eligible Wallets',
        response: {
          200: {
            type: 'object',
            required: ['instanceId', 'policyVersion', 'pending', ...policySchema.required],
            properties: {
              instanceId: { type: 'string' },
              policyVersion: { type: 'integer' },
              pending: { type: 'boolean', description: 'A change awaits its ledger confirmation' },
              ...policySchema.properties,
            },
          },
          ...errorResponses,
        },
      },
    },
    async () => {
      const current = await currentRdPolicy(pool);
      if (!current) throw new Problem(404, 'rd-not-active', 'RD has no active Asset Instance');
      const { policy, ...version } = current;
      return { ...version, ...policy };
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/rd/policy/versions',
    {
      config,
      schema: { summary: 'RD policy history, newest first', querystring: pageQuerySchema, response: { 200: pageSchema(versionSchema), ...errorResponses } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 1) : null;
      const { rows } = await pool
        .query<VersionRow>(
          `SELECT v.*, u.display_name AS changed_by_name
             FROM rd_policy_version v JOIN asset_instance a ON a.instance_id = v.instance_id LEFT JOIN app_user u ON u.id = v.changed_by
            WHERE a.series_code = 'RD' AND a.status = 'ACTIVE' AND v.status = 'APPLIED' AND ($1::integer IS NULL OR v.version < $1::integer)
            ORDER BY v.version DESC LIMIT $2`,
          [after?.[0] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toVersion, (r) => [String(r.version)]);
    },
  );

  app.post<{ Body: RdPolicyChange }>(
    '/v1/rd/policy/changes',
    {
      config: { access: ['bi.policy-admin'], module: 'rd-policy' },
      schema: {
        summary: 'Change RD policy as its next version (BI Policy Administrator)',
        body: changeSchema,
        response: { 201: versionSchema, ...errorResponses, 502: problemResponse },
      },
    },
    async (request, reply) => {
      if (!paladin) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
      const c = request.body as { organizationId?: string };
      if (c.organizationId && c.organizationId !== organizationId && !peers?.organizationIds().includes(c.organizationId)) {
        throw new Problem(422, 'unknown-organization', 'Not an Organization of the approved configuration');
      }
      const version = await changeRdPolicy(pool, paladin, request.body, request.user!.id);
      await audit(pool, request, 'change-rd-policy', 'allowed', String(version.version));
      return reply.code(201).send(version);
    },
  );
}
