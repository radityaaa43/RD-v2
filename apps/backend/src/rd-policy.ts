// RD policy administration (spec §6.2 to §6.4, FR-13): the six Garuda limits, the pause, market status, Wallet freeze and
// suspension flags, and the Wallets eligible to send and receive an RD transfer (spec §6.1 rule 3) live in the RD hook's private state and change only through `bi.policy.admin`, without redeploy. Every
// change is the hook's next `policyVersion`, recorded here as the private audit trail (AC-13.1). A business change is an
// `rd.policy.change` Instruction: a BI Policy Administrator makes it, a BI Approver checks it, then it reaches the hook.
import { id as keccakText } from 'ethers';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { biOrganizationId } from './config.ts';
import { locked } from './db.ts';
import { rdInstance, rdSigningIdentities } from './instances.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { isLedgerRevert, type HookGroup, type HookMethod, type PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses, Problem } from './problem.ts';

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
  /** They start nothing new, but are paid and pay what they owe. */
  suspendedWallets: FrozenWallet[];
  /** The Wallets the hook lets send and receive an RD transfer (#82); none at deployment. */
  eligibleWallets: FrozenWallet[];
}

export type RdPolicyChange =
  | { change: 'limits'; limits: RdLimits }
  | { change: 'pause'; paused: boolean }
  | { change: 'market'; open: boolean }
  | ({ change: 'freeze'; frozen: boolean } & FrozenWallet)
  | ({ change: 'suspension'; suspended: boolean } & FrozenWallet)
  | ({ change: 'eligibility'; eligible: boolean } & FrozenWallet)
  /** The conversion pause (spec §4.3): set by reconciliation, lifted by an approved Instruction; never this route's body. */
  | { change: 'conversion-pause'; paused: boolean };

/** RdPolicy.LimitType, in its order: what each takes of BI's limits. */
export const limitTypes: { name: string; limit: (l: RdLimits) => { min: string; max: string } }[] = [
  { name: 'CIRCULATION', limit: (l) => ({ min: '0', max: l.totalCirculation }) },
  { name: 'ISSUANCE', limit: (l) => ({ min: '0', max: l.perIssuance }) },
  { name: 'REDEMPTION', limit: (l) => ({ min: '0', max: l.perRedemption }) },
  { name: 'HOLDING', limit: (l) => ({ min: l.minimumBalance, max: l.maximumBalance }) },
  { name: 'TRANSFER', limit: (l) => ({ min: '0', max: l.perTransfer }) },
];
const differs = (type: (typeof limitTypes)[number], a: RdLimits, b: RdLimits) => JSON.stringify(type.limit(a)) !== JSON.stringify(type.limit(b));

/**
 * The hook changes one limit type per policy version, so a change of the limits is one version per type it touches, each
 * with the limits as they stand after it. Any other change is one version.
 */
function steps(policy: RdPolicy, c: RdPolicyChange): RdPolicyChange[] {
  if (c.change !== 'limits') return [c];
  const fields: (keyof RdLimits)[][] = [['totalCirculation'], ['perIssuance'], ['perRedemption'], ['maximumBalance', 'minimumBalance'], ['perTransfer']];
  let limits = policy.limits;
  const changed: RdPolicyChange[] = [];
  for (const [i, type] of limitTypes.entries()) {
    if (!differs(type, limits, c.limits)) continue;
    limits = { ...limits, ...Object.fromEntries(fields[i]!.map((field) => [field, c.limits[field]])) };
    changed.push({ change: 'limits', limits });
  }
  return changed.length ? changed : [c];
}

/** Spec §6.2: every limit available, only the circulation cap active at Rp10 triliun (ledger scale 4). */
export const defaultRdPolicy: RdPolicy = {
  limits: { totalCirculation: '100000000000000000', perIssuance: '0', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' },
  paused: false,
  marketOpen: true,
  frozenWallets: [],
  suspendedWallets: [],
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
  required: ['limits', 'paused', 'marketOpen', 'frozenWallets', 'suspendedWallets', 'eligibleWallets'],
  properties: {
    limits: limitsSchema,
    paused: { type: 'boolean' },
    marketOpen: { type: 'boolean' },
    frozenWallets: { type: 'array', items: frozenWalletSchema },
    suspendedWallets: { type: 'array', items: frozenWalletSchema },
    eligibleWallets: { type: 'array', items: frozenWalletSchema },
  },
} as const;
const flag = (change: string, field: string) =>
  ({ type: 'object', required: ['change', field], additionalProperties: false, properties: { change: { const: change }, [field]: { type: 'boolean' } } }) as const;
export const changeSchema = {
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
      required: ['change', 'organizationId', 'wallet', 'suspended'],
      additionalProperties: false,
      properties: { change: { const: 'suspension' }, ...walletFields, suspended: { type: 'boolean' } },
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
  required: ['version', 'change', 'policy', 'changedBy', 'changedByName', 'checkerId', 'transactionHash', 'createdAt'],
  properties: {
    version: { type: 'integer' },
    change: { type: 'object', additionalProperties: true, properties: { change: { type: 'string' } } },
    policy: policySchema,
    changedBy: { type: ['string', 'null'], description: 'The BI Policy Administrator who made it; null for the deployment or the compromise response' },
    changedByName: { type: ['string', 'null'] },
    checkerId: { type: ['string', 'null'], description: 'The BI Approver who approved it; null for the deployment or the compromise response' },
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
  checker_id: string | null;
  instruction_id: string | null;
  transaction_hash: string | null;
  ledger_key: string;
  created_at: Date;
}

const toVersion = (r: VersionRow) => ({
  version: r.version,
  change: r.change,
  policy: r.policy,
  changedBy: r.changed_by,
  changedByName: r.changed_by_name ?? null,
  checkerId: r.checker_id,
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
    case 'suspension': {
      const others = policy.suspendedWallets.filter((w) => !sameWallet(w)(c));
      return { ...policy, suspendedWallets: c.suspended ? [...others, { organizationId: c.organizationId, wallet: c.wallet }] : others };
    }
    case 'eligibility': {
      const others = policy.eligibleWallets.filter((w) => !sameWallet(w)(c));
      return { ...policy, eligibleWallets: c.eligible ? [...others, { organizationId: c.organizationId, wallet: c.wallet }] : others };
    }
    case 'conversion-pause':
      return policy; // the pause in force is conversion_pause's to serve
  }
}

/** The hook call that makes a change on the policy before it: its version, then the hash of the record that approved it. */
async function hookCall(paladin: PaladinAdapter, before: RdPolicy, { version, ledger_key }: VersionRow, c: RdPolicyChange): Promise<[HookMethod, unknown[]]> {
  const head = [version, keccakText(ledger_key)];
  switch (c.change) {
    case 'limits': {
      const type = Math.max(0, limitTypes.findIndex((t) => differs(t, before.limits, c.limits)));
      return ['setLimit', [...head, type, limitTypes[type]!.limit(c.limits)]];
    }
    case 'pause':
      return ['setPaused', [...head, c.paused]];
    case 'market':
      return ['setMarketOpen', [...head, c.open]];
    case 'freeze':
      return ['setFrozen', [...head, await paladin.resolveSigningIdentity(`${c.wallet}@${c.organizationId}`), c.frozen]];
    case 'suspension':
      return ['setSuspended', [...head, await paladin.resolveSigningIdentity(`${c.wallet}@${c.organizationId}`), c.suspended]];
    case 'eligibility':
      return ['setEligible', [...head, await paladin.resolveSigningIdentity(`${c.wallet}@${c.organizationId}`), c.eligible]];
    case 'conversion-pause':
      return ['setConversionPaused', [...head, c.paused]];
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

/** Whether BI ever made a bank's RD Settlement Wallet eligible: the RD module pays an event to no other Wallet. */
export async function everEligible(db: pg.Pool | pg.PoolClient, organizationId: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM rd_policy_version v JOIN asset_instance a ON a.instance_id = v.instance_id
      WHERE a.series_code = 'RD' AND a.status = 'ACTIVE' AND v.status = 'APPLIED' AND v.policy->'eligibleWallets' @> $1 LIMIT 1`,
    [JSON.stringify([{ organizationId, wallet: `${organizationId}.rd.settlement` }])],
  );
  return !!rowCount;
}

/**
 * BI's pre-check of an RD mint against the policy in force (spec §5.2 step 3). The circulation cap and the maximum balance
 * need what the hook holds: `reserveMint` checks them.
 */
export function mintPolicyRefusal(current: Awaited<ReturnType<typeof currentRdPolicy>>, m: { organizationId: string; wallet: string; amount: string; perIssuance: boolean }) {
  if (m.perIssuance && current && !current.policy.eligibleWallets.some(sameWallet(m))) return 'The wallet is not eligible';
  return conversionRefusal(current, { organization_id: m.organizationId, wallet: m.wallet, amount: m.amount }, m.perIssuance ? 'perIssuance' : null);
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
  limit: 'perIssuance' | 'perRedemption' | null,
) {
  if (!current) return 'RD has no recorded policy';
  const { limits, paused, marketOpen, frozenWallets, suspendedWallets } = current.policy;
  if (paused) return 'RD is paused';
  // What funds a Coupon Event or a Redemption Event (no limit given) waits for no market.
  if (limit && !marketOpen) return 'The RD market is closed';
  const wallet = sameWallet({ organizationId: c.organization_id, wallet: c.wallet });
  if (frozenWallets.some(wallet)) return 'The wallet is frozen';
  if (limit && suspendedWallets.some(wallet)) return 'The wallet is suspended';
  if (limit && limits[limit] !== '0' && BigInt(c.amount) > BigInt(limits[limit])) return `The amount is above the ${limit === 'perIssuance' ? 'per-issuance' : 'per-redemption'} limit`;
  return null;
}

/**
 * BI's pre-check of a Coupon Payment (spec §5.9): on freeze, loss of eligibility or pause the payment is held
 * (PAYMENT_BLOCKED), never dropped. No limit and no closed market holds it. The hook still checks the transfer itself.
 */
export function couponPaymentRefusal(current: Awaited<ReturnType<typeof currentRdPolicy>>, beneficiary: FrozenWallet) {
  if (!current) return 'RD has no recorded policy';
  const { paused, frozenWallets, eligibleWallets } = current.policy;
  const treasury = { organizationId: biOrganizationId, wallet: 'bi.rd.treasury' };
  if (paused) return 'RD is paused';
  for (const [w, whose] of [[treasury, "BI's Treasury Wallet"], [beneficiary, "The bank's RD Settlement Wallet"]] as const) {
    if (frozenWallets.some(sameWallet(w))) return `${whose} is frozen`;
  }
  if (!eligibleWallets.some(sameWallet(beneficiary))) return "The bank's RD Settlement Wallet is not eligible";
  return null;
}

const ledgerFailure = (cause?: unknown) => Object.assign(new Problem(502, 'ledger-write-failed', 'The RD hook did not confirm the policy change'), { cause });

/** An RD instance's hook, as the deployment saga recorded it. */
export interface RdHook {
  instanceId: string;
  group: HookGroup;
  hook: string;
}

/** Runs `work` holding the RD instance's policy lock (session level: it spans the ledger write). */
const policyLocked = <T>(pool: pg.Pool, rd: RdHook, work: (client: pg.PoolClient) => Promise<T>) => locked(pool, `rd-policy:${rd.instanceId}`, work);

/**
 * Sends a PENDING version to the hook under its own idempotency key, so a lost reply is found, not sent twice: APPLIED once
 * it lands. A change the hook refused is dropped; any other failure keeps it PENDING. An approved pause, freeze or suspension
 * is never dropped: it goes again until it lands.
 */
// ponytail: that refused pause, freeze or suspension holds back every later RD policy change; queue changes if a hook ever refuses one alone.
async function send(pool: pg.Pool, client: pg.PoolClient, paladin: PaladinAdapter, rd: RdHook, row: VersionRow) {
  const change = row.change as RdPolicyChange;
  const [method, args] = await hookCall(paladin, (await currentRdPolicy(client, rd.instanceId))!.policy, row, change);
  const safety =
    row.instruction_id !== null &&
    ((change.change === 'pause' && change.paused) || (change.change === 'freeze' && change.frozen) || (change.change === 'suspension' && change.suspended));
  const write = (key: string) => paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.policyAdmin, method, args);
  try {
    const receipt = await (safety ? ledgerWrite(pool, row.ledger_key, write, { safety }) : write(row.ledger_key));
    const { rows } = await client.query<VersionRow>(
      `UPDATE rd_policy_version v SET status = 'APPLIED', transaction_hash = $3 WHERE instance_id = $1 AND version = $2
       RETURNING v.*, (SELECT display_name FROM app_user WHERE id = v.changed_by) AS changed_by_name`,
      [rd.instanceId, row.version, receipt.transactionHash],
    );
    return rows[0]!;
  } catch (err) {
    if (isLedgerRevert(err) && !safety) {
      // The other versions of the same change, if any, go with it.
      await client.query(`DELETE FROM rd_policy_version WHERE instance_id = $1 AND version >= $2 AND status = 'PENDING'`, [rd.instanceId, row.version]);
    }
    throw ledgerFailure(err);
  }
}

const pendingOf = async (client: pg.PoolClient, rd: RdHook) =>
  (await client.query<VersionRow>(`SELECT * FROM rd_policy_version WHERE instance_id = $1 AND status = 'PENDING' ORDER BY version LIMIT 1`, [rd.instanceId])).rows[0];

/** Sends the PENDING versions of the active RD instance, if any: an approved change, or one whose reply was lost. */
export async function applyRdPolicy(pool: pg.Pool, paladin: PaladinAdapter) {
  const rd = await rdInstance(pool);
  if (!rd) return;
  await policyLocked(pool, rd, async (client) => {
    for (let pending; (pending = await pendingOf(client, rd)); ) await send(pool, client, paladin, rd, pending);
  });
}

/**
 * Changes RD policy at once through `bi.policy.admin`, with no Instruction: only the compromise response (spec §5.11), which
 * pauses an instance on its own hook. A PENDING change is sent again first, so it is found, not sent twice.
 */
export async function changeRdPolicy(pool: pg.Pool, paladin: PaladinAdapter, change: RdPolicyChange, actorId: string | null, target?: RdHook) {
  const rd = target ?? (await rdInstance(pool));
  if (!rd) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
  return policyLocked(pool, rd, async (client) => {
    for (let pending; (pending = await pendingOf(client, rd)); ) {
      if (!(await send(pool, client, paladin, rd, pending).catch(() => undefined))) break;
    }
    const current = await currentRdPolicy(client, rd.instanceId);
    if (!current || current.pending) throw ledgerFailure();
    const { rows } = await client.query<VersionRow>(
      `INSERT INTO rd_policy_version (instance_id, version, status, change, policy, changed_by) VALUES ($1, $2, 'PENDING', $3, $4, $5) RETURNING *`,
      [rd.instanceId, current.policyVersion + 1, change, applyChange(current.policy, change), actorId],
    );
    return toVersion(await send(pool, client, paladin, rd, rows[0]!));
  });
}

/** Refuses an `rd.policy.change` that cannot be made: RD not active, an Organization outside the approved configuration, or what the hook would refuse. */
export async function checkRdPolicyChange(db: pg.Pool | pg.PoolClient, change: RdPolicyChange, organizationId: string, peers?: PeerDirectory) {
  const c = change as { organizationId?: string };
  if (c.organizationId && c.organizationId !== organizationId && !peers?.organizationIds().includes(c.organizationId)) {
    throw new Problem(422, 'unknown-organization', 'Not an Organization of the approved configuration');
  }
  const current = await currentRdPolicy(db);
  if (!current) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
  await requireCarriedOver(db, current.instanceId, change);
  applyChange(current.policy, change);
}

/** While an approved module replacement waits, the policy takes no Wallet that the new module was not deployed with. */
async function requireCarriedOver(db: pg.Pool | pg.PoolClient, instanceId: string, change: RdPolicyChange) {
  if (!('wallet' in change)) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM module_replacement WHERE instance_id = $1 AND module = 'RdPolicy' AND status IN ('APPROVED', 'CONFIRMED', 'DIFFERS', 'CANCELLING') AND NOT carried @> $2`,
    [instanceId, JSON.stringify([{ organizationId: change.organizationId, wallet: change.wallet }])],
  );
  if (rowCount) throw new Problem(409, 'module-replacement-waiting', 'A module replacement of RD waits for its time: a Wallet new to the RD policy is added after it');
}

/**
 * On approval of an `rd.policy.change`, in its transaction: the change becomes the next PENDING version, with its maker and
 * checker, which `applyRdPolicy` sends. One change at a time: an earlier one still awaiting the hook refuses it.
 */
export async function approveRdPolicyChange(db: pg.PoolClient, instruction: { id: string; payload: object; maker_id: string; checker_id: string }) {
  const change = instruction.payload as RdPolicyChange;
  const rd = await rdInstance(db);
  if (!rd) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rd-policy:${rd.instanceId}`]);
  const current = await currentRdPolicy(db, rd.instanceId);
  if (!current) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
  if (current.pending) throw new Problem(409, 'rd-policy-pending', 'An earlier RD policy change still awaits the hook');
  await requireCarriedOver(db, rd.instanceId, change);
  let policy = current.policy;
  for (const [i, step] of steps(current.policy, change).entries()) {
    policy = applyChange(policy, step);
    await db.query(
      `INSERT INTO rd_policy_version (instance_id, version, status, change, policy, changed_by, checker_id, instruction_id)
       VALUES ($1, $2, 'PENDING', $3, $4, $5, $6, $7)`,
      [rd.instanceId, current.policyVersion + 1 + i, step, policy, instruction.maker_id, instruction.checker_id, instruction.id],
    );
  }
}

const readers = ['bi.policy-admin', 'bi.supervisor'] as const;

/** BI-only: the BI Policy Administrator and BI Supervisor view RD policy; it changes by `rd.policy.change` Instruction. */
export async function rdPolicyRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  const config = { access: readers, module: 'rd-policy' };

  app.get(
    '/v1/rd/policy',
    {
      config,
      schema: {
        summary: 'The RD policy in force: Garuda limits, pause, market status, frozen, suspended and eligible Wallets',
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
}
