// Replacing a module of the RD hook while RD circulates (ADR-0025). Nothing in circulation moves: the new module stands
// beside the one in use and takes over from it in one transition.
//
// - A BI Policy Administrator prepares it: this backend deploys the module of this build and compares the policy on the
//   ledger with its own record, so that the new module is deployed with every Wallet the old one knows (READY).
// - `rd.module.replace`, an Instruction, sets the time, at least the notice from now. Approved by a BI Approver, every bank
//   is told in the same transaction (APPROVED); then `bi.policy.admin` proposes the module to the hook and `bi.approver`
//   confirms it (CONFIRMED).
// - From its time on, which Besu checks, the hook installs it. The module reads every value from the old one in that same
//   transition, or refuses, and then the old one stays: the policy with its Wallets and limits, the payment queue with every
//   waiting entry. The payment queue stands still meanwhile. This backend reads both again and compares (INSTALLED). When they
//   differ it pauses RD first (DIFFERS → INSTALLED); two persons lift that pause, as any other.
// - `rd.module.cancel`, also by two persons, or a refusal of the hook, ends it: the proposal on the hook is withdrawn
//   first, so that no key can still install it (CANCELLING → CANCELLED).
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { id as keccakText, MaxUint256 } from 'ethers';
import type pg from 'pg';
import { audit } from './audit.ts';
import type { Envelope } from './business-message.ts';
import { biOrganizationId } from './config.ts';
import { locked, transaction } from './db.ts';
import { artifactVersion } from './deployments.ts';
import { rdInstance, rdSigningIdentities } from './instances.ts';
import { ledgerWrite, waits } from './ledger-writes.ts';
import { enqueueMessage } from './messaging.ts';
import { isLedgerRevert, moduleSlot, type PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { pollLoop } from './poll.ts';
import { errorResponses, Problem } from './problem.ts';
import { queueLock } from './rd-debits.ts';
import { changeRdPolicy, currentRdPolicy, type FrozenWallet } from './rd-policy.ts';

/** The RD modules, each with the deployment step that installed the first one. */
const rdModules = { RdPolicy: 'deploy-policy-module', RdObligation: 'deploy-obligation-module', RdServicing: 'deploy-servicing-module' } as const;
type RdModule = keyof typeof rdModules;
/** The modules whose version in this build can take over from the one before it. */
const replaceable = ['RdPolicy', 'RdObligation'] as const satisfies RdModule[];

/** 24 hours: the banks hear of a new rule at least a day before it holds. */
const defaultNoticeMs = 24 * 60 * 60_000;

const statuses = ['PREPARING', 'READY', 'APPROVED', 'CONFIRMED', 'DIFFERS', 'INSTALLED', 'CANCELLING', 'CANCELLED'] as const;

type CarriedWallet = FrozenWallet & { address: string };

interface Row {
  id: string;
  instance_id: string;
  module: (typeof replaceable)[number];
  status: (typeof statuses)[number];
  from_version: string;
  to_version: string;
  previous_address: string | null;
  address: string | null;
  carried: CarriedWallet[];
  policy_version: number | null;
  notice_ms: string;
  activate_at: Date | null;
  requested_by: string;
  instruction_id: string | null;
  failure: string | null;
  transaction_hash: string | null;
  created_at: Date;
}

const toReplacement = (r: Row) => ({
  id: r.id,
  module: r.module,
  status: r.status,
  fromVersion: r.from_version,
  toVersion: r.to_version,
  address: r.address,
  carried: r.carried.map(({ organizationId, wallet }) => ({ organizationId, wallet })),
  noticeMs: Number(r.notice_ms),
  activateAt: r.activate_at?.toISOString() ?? null,
  failure: r.failure,
  transactionHash: r.transaction_hash,
  createdAt: r.created_at.toISOString(),
});

const replacementSchema = {
  type: 'object',
  required: ['id', 'module', 'status', 'fromVersion', 'toVersion', 'address', 'carried', 'noticeMs', 'activateAt', 'failure', 'transactionHash', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    module: { type: 'string', enum: replaceable },
    status: { type: 'string', enum: statuses },
    fromVersion: { type: 'string', description: 'The contract and the hash of its creation code' },
    toVersion: { type: 'string' },
    address: { type: ['string', 'null'] },
    carried: {
      type: 'array',
      description: 'Every Wallet the policy knows: the new module takes over what the one before it keeps of each',
      items: { type: 'object', required: ['organizationId', 'wallet'], properties: { organizationId: { type: 'string' }, wallet: { type: 'string' } } },
    },
    noticeMs: { type: 'integer', description: 'How long before its time it is approved, at least' },
    activateAt: { type: ['string', 'null'], format: 'date-time' },
    failure: { type: ['string', 'null'] },
    transactionHash: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

/** `rd-policy.ts` takes the same lock for every policy change. */
const policyLock = (instanceId: string) => `rd-policy:${instanceId}`;

/** Every Wallet a policy change ever named, and BI's own: what the policy module on the ledger knows. */
async function knownWallets(db: pg.Pool | pg.PoolClient, instanceId: string, treasury: string): Promise<FrozenWallet[]> {
  const { rows } = await db.query<FrozenWallet>(
    `SELECT DISTINCT change->>'organizationId' AS "organizationId", change->>'wallet' AS wallet FROM rd_policy_version
      WHERE instance_id = $1 AND change ? 'wallet' ORDER BY 1, 2`,
    [instanceId],
  );
  return [{ organizationId: biOrganizationId, wallet: treasury }, ...rows];
}

const named = (w: FrozenWallet) => `${w.wallet}@${w.organizationId}`;

export const replacePayload = {
  type: 'object',
  required: ['replacementId', 'activateAt', 'reason'],
  additionalProperties: false,
  properties: {
    replacementId: { type: 'string', format: 'uuid', description: 'A prepared replacement' },
    activateAt: { type: 'string', format: 'date-time', description: 'From when on the new module is in use' },
    reason: { type: 'string', minLength: 1, maxLength: 500 },
  },
} as const;

export const cancelPayload = {
  type: 'object',
  required: ['replacementId', 'reason'],
  additionalProperties: false,
  properties: { replacementId: { type: 'string', format: 'uuid' }, reason: { type: 'string', minLength: 1, maxLength: 500 } },
} as const;

type Replace = { replacementId: string; activateAt: string; reason: string };
type Cancel = { replacementId: string; reason: string };

const find = async (db: pg.Pool | pg.PoolClient, id: string) => {
  const { rows } = await db.query<Row>('SELECT * FROM module_replacement WHERE id = $1', [id]);
  if (!rows[0]) throw new Problem(404, 'replacement-not-found', 'No such module replacement');
  return rows[0];
};

/** Asked when the Instruction is made and again when it is approved: the notice runs from the approval. */
export async function checkReplacement(db: pg.Pool | pg.PoolClient, { replacementId, activateAt }: Replace, now: Date) {
  const r = await find(db, replacementId);
  if (r.status !== 'READY') throw new Problem(409, 'replacement-not-ready', 'Only a prepared module replacement is approved');
  if (new Date(activateAt).getTime() < now.getTime() + Number(r.notice_ms)) {
    throw new Problem(422, 'notice-too-short', `A module is replaced at least ${Number(r.notice_ms) / 60_000} minutes after its approval`);
  }
  return r;
}

async function tellBanks(db: pg.PoolClient, peers: PeerDirectory | undefined, replacementId: string, messageType: string, payload: Record<string, unknown> = {}) {
  for (const bank of (peers?.organizationIds() ?? []).filter((o) => o !== biOrganizationId)) {
    await enqueueMessage(db, { messageType, recipientOrganizationId: bank, correlationId: replacementId, schemaVersion: 1, payload: { replacementId, ...payload } });
  }
}

/**
 * On approval of `rd.module.replace`, in its transaction. From here on no Wallet is added to the policy until it ended. The
 * banks are told now, not once the hook agreed: a ledger that is slow to confirm shortens nobody's notice.
 */
export async function approveReplacement(db: pg.PoolClient, instruction: { id: string; payload: object }, now: Date, peers?: PeerDirectory) {
  const payload = instruction.payload as Replace;
  const { instance_id } = await find(db, payload.replacementId);
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [policyLock(instance_id)]);
  const r = await checkReplacement(db, payload, now);
  const carried = new Set(r.carried.map(named));
  const [bi] = r.carried;
  // The payment queue reads the Wallets from the policy module as it is installed.
  if (r.module === 'RdPolicy' && (await knownWallets(db, instance_id, bi!.wallet)).some((w) => !carried.has(named(w)))) {
    throw new Problem(409, 'wallets-changed', 'The RD policy names a Wallet the prepared module does not carry over: prepare it again');
  }
  await db.query(`UPDATE module_replacement SET status = 'APPROVED', activate_at = $2, instruction_id = $3, failure = NULL, updated_at = now() WHERE id = $1`, [r.id, payload.activateAt, instruction.id]);
  await tellBanks(db, peers, r.id, 'rd.module.announced', { module: r.module, version: r.to_version, activateAt: new Date(payload.activateAt).toISOString() });
}

export async function checkCancellation(db: pg.Pool | pg.PoolClient, { replacementId }: Cancel) {
  const r = await find(db, replacementId);
  if (r.status !== 'APPROVED' && r.status !== 'CONFIRMED') throw new Problem(409, 'replacement-not-cancellable', 'Only an approved module replacement that has not happened is cancelled');
  return r;
}

/** On approval of `rd.module.cancel`, in its transaction: it waits for a replacement under way, which then is past cancelling. */
export async function approveCancellation(db: pg.PoolClient, instruction: { payload: object }) {
  const payload = instruction.payload as Cancel;
  const { instance_id } = await find(db, payload.replacementId);
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [policyLock(instance_id)]);
  await checkCancellation(db, payload);
  await db.query(`UPDATE module_replacement SET status = 'CANCELLING', failure = $2, updated_at = now() WHERE id = $1`, [payload.replacementId, payload.reason]);
}

export interface RdModulesOptions {
  pool: pg.Pool;
  paladin: PaladinAdapter;
  peers?: PeerDirectory;
  chainId: number;
  treasury: string;
  now?: () => Date;
  pollMs: number;
  log: FastifyBaseLogger;
}

/** BI: carries the open replacement one step further at each poll. */
export function rdModuleReplacements({ pool, paladin, peers, chainId, treasury, now = () => new Date(), pollMs, log }: RdModulesOptions) {
  type Rd = NonNullable<Awaited<ReturnType<typeof rdInstance>>>;
  /** False when the row moved on meanwhile. */
  const advance = async (db: pg.Pool | pg.PoolClient, r: Row, status: Row['status'], columns: Partial<Pick<Row, 'previous_address' | 'address' | 'policy_version' | 'failure' | 'transaction_hash'>> & { carried?: string } = {}) => {
    const names = Object.keys(columns);
    const { rowCount } = await db.query(
      `UPDATE module_replacement SET status = $3, updated_at = now()${names.map((n, i) => `, ${n} = $${i + 4}`).join('')} WHERE id = $1 AND status = $2`,
      [r.id, r.status, status, ...Object.values(columns)],
    );
    return rowCount === 1;
  };
  const write = (r: Row, step: string, rd: Rd, from: string, method: 'proposeModule' | 'confirmModule' | 'replaceModule', args: unknown[]) =>
    ledgerWrite(pool, `module-replacement/${r.id}/${step}`, (key) => paladin.sendToHook(key, rd.group, rd.hook, from, method, args));

  /**
   * Deploys the new module with every Wallet the policy knows. The record is compared with the ledger first: one change is
   * one version, so a record of every version up to the ledger's names every Wallet, and each must say the same as there.
   */
  async function prepare(db: pg.PoolClient, r: Row, rd: Rd) {
    const current = await currentRdPolicy(db, rd.instanceId);
    if (!current || current.pending) throw new Error('an RD policy change still awaits the hook');
    const wallets = await knownWallets(db, rd.instanceId, treasury);
    const carried = await Promise.all(wallets.map(async (w) => ({ ...w, address: (await paladin.resolveSigningIdentity(w.organizationId === biOrganizationId ? w.wallet : named(w))).toLowerCase() })));
    const previous = await paladin.installedModule(rd.group, rd.hook, r.module);
    const ledger = await paladin.rdPolicyState(rd.group, await paladin.installedModule(rd.group, rd.hook, 'RdPolicy'), carried.map((w) => w.address));
    const { rows } = await db.query<{ versions: number }>(`SELECT count(*)::int AS versions FROM rd_policy_version WHERE instance_id = $1 AND status = 'APPLIED'`, [rd.instanceId]);
    if (ledger.policyVersion !== current.policyVersion || rows[0]!.versions !== ledger.policyVersion) {
      throw new Error(`the policy on the ledger is version ${ledger.policyVersion}, and this record holds ${rows[0]!.versions} versions up to ${current.policyVersion}`);
    }
    const lists = { frozen: current.policy.frozenWallets, suspended: current.policy.suspendedWallets, eligible: current.policy.eligibleWallets };
    for (const w of carried.filter((c) => c.wallet !== treasury)) {
      for (const [status, list] of Object.entries(lists) as [keyof typeof lists, FrozenWallet[]][]) {
        if (ledger.wallets[w.address]![status] !== list.some((l) => named(l) === named(w))) throw new Error(`${named(w)} is ${status} on the ledger or in this record, not in both`);
      }
    }
    const receipt = await ledgerWrite(pool, `module-replacement/${r.id}/deploy`, (key) =>
      paladin.deployModule(key, rd.group, { deployer: rdSigningIdentities.deployment, module: r.module, hook: rd.hook, treasury, chainId, wallets: carried.map((w) => w.address) }),
    );
    await advance(pool, r, 'READY', { previous_address: previous, address: receipt.contractAddress!.toLowerCase(), carried: JSON.stringify(carried), policy_version: ledger.policyVersion, failure: null });
  }

  /** Two keys agree on the hook. */
  async function agree(r: Row, rd: Rd) {
    const proposal = [moduleSlot(r.module), r.address!, Math.floor(r.activate_at!.getTime() / 1000)];
    await write(r, 'propose', rd, rdSigningIdentities.policyAdmin, 'proposeModule', [...proposal, keccakText(r.instruction_id!)]);
    await write(r, 'confirm', rd, rdSigningIdentities.approver, 'confirmModule', proposal);
    await advance(pool, r, 'CONFIRMED', { failure: null });
  }

  async function install(db: pg.PoolClient, r: Row, rd: Rd) {
    if ((await currentRdPolicy(db, rd.instanceId))?.pending) throw new Error('an RD policy change still awaits the hook');
    let transactionHash: string;
    try {
      transactionHash = (await write(r, 'replace', rd, rdSigningIdentities.policyAdmin, 'replaceModule', [moduleSlot(r.module)])).transactionHash;
    } catch (err) {
      const { cause } = err as Error;
      const failure = (cause instanceof Error ? cause : (err as Error)).message;
      if (!isLedgerRevert(err) || waits(failure)) throw err;
      await advance(pool, r, 'CANCELLING', { failure: `The hook refused the new module: ${failure.slice(0, 400)}` });
      return;
    }
    await installed(r, rd, { transaction_hash: transactionHash, failure: null });
  }

  /** What is wrong with the module in use. The old module stays readable, and takes no change any more. */
  async function difference(r: Row, rd: Rd) {
    const wallets = r.carried.map((w) => w.address);
    const state = (module: string) => (r.module === 'RdPolicy' ? paladin.rdPolicyState(rd.group, module, wallets) : paladin.rdObligationState(rd.group, module, wallets));
    const [held, before, after] = await Promise.all([paladin.installedModule(rd.group, rd.hook, r.module), state(r.previous_address!), state(r.address!)]);
    const failure = held !== r.address ? 'The hook holds another module than the one installed' : JSON.stringify(before) === JSON.stringify(after) ? null : 'The new module says something else than the one it replaced';
    return failure && { failure, held, before, after };
  }

  async function installed(r: Row, rd: Rd, columns: { transaction_hash?: string; failure: string | null }) {
    // Read a second time before RD is paused: one wrong read is no difference.
    const differs = (await difference(r, rd)) && (await difference(r, rd));
    if (!differs) {
      await advance(pool, r, 'INSTALLED', columns);
      return;
    }
    await transaction(pool, async (db) => {
      if (!(await advance(db, r, 'DIFFERS', { ...columns, failure: differs.failure }))) return;
      await db.query(`INSERT INTO incident (kind, key, detail) VALUES ('module-replacement-differs', $1, $2) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO NOTHING`, [r.id, differs]);
    });
    log.error({ alert: 'incident', replacementId: r.id }, differs.failure);
  }

  /**
   * A module that differs from the one before it may hold wrong limits for all RD, or a wrong queue: RD is paused until two persons lift it.
   * Repeated until the hook says so. Outside the policy lock, which a policy change takes itself.
   */
  async function pauseRd(r: Row, rd: Rd) {
    const { paused, policyVersion } = await paladin.rdPolicyState(rd.group, await paladin.installedModule(rd.group, rd.hook, 'RdPolicy'), []);
    if (!paused) {
      const recorded = (await currentRdPolicy(pool, rd.instanceId))?.policyVersion === policyVersion;
      await ledgerWrite(
        pool,
        `module-replacement/${r.id}/pause`,
        async (key) => {
          if (recorded) await changeRdPolicy(pool, paladin, { change: 'pause', paused: true }, null, rd);
          // The version itself is what differs: the pause goes by the ledger's, which this record cannot hold.
          else await paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.policyAdmin, 'setPaused', [policyVersion + 1, keccakText(key), true]);
        },
        { safety: true },
      );
    }
    await advance(pool, r, 'INSTALLED', { failure: `${r.failure}: RD is paused` });
  }

  /** The hook keeps one proposal per module: proposing the one in use, never confirmed, takes the place of the confirmed one. */
  async function withdraw(r: Row, rd: Rd) {
    const inUse = () => paladin.installedModule(rd.group, rd.hook, r.module);
    const never = (MaxUint256 >> 192n).toString();
    await write(r, 'withdraw', rd, rdSigningIdentities.policyAdmin, 'proposeModule', [moduleSlot(r.module), await inUse(), never, keccakText(`module-replacement/${r.id}/withdrawn`)]);
    if ((await inUse()) === r.address) {
      // An earlier try whose reply was lost had landed.
      await installed(r, rd, { failure: 'It was in use before the cancellation reached the hook' });
      return;
    }
    await transaction(pool, async (db) => {
      if (await advance(db, r, 'CANCELLED')) await tellBanks(db, peers, r.id, 'rd.module.cancelled');
    });
  }

  /**
   * Holding the policy lock: no policy change lands between two reads of the policy, and a cancellation waits for the
   * outcome of a step under way. Looked for without it, so an idle poll holds no connection.
   */
  async function step() {
    const { rows } = await pool.query<Row>(`SELECT * FROM module_replacement WHERE status NOT IN ('READY', 'INSTALLED', 'CANCELLED')`);
    if (!rows[0]) return;
    const rd = await rdInstance(pool, { orCompromised: true });
    if (!rd) return;
    if (rows[0].status === 'DIFFERS') return pauseRd(rows[0], rd);
    await locked(pool, policyLock(rd.instanceId), async (db) => {
      const r = await find(db, rows[0]!.id);
      // COMPROMISED, RD gets no new module; a cancellation still goes through.
      if (rd.compromised && r.status !== 'CANCELLING') return;
      try {
        if (r.status === 'PREPARING') await prepare(db, r, rd);
        else if (r.status === 'APPROVED') await agree(r, rd);
        else if (r.status === 'CANCELLING') await withdraw(r, rd);
        else if (r.status === 'CONFIRMED' && now() >= r.activate_at!) await locked(pool, queueLock, () => install(db, r, rd));
      } catch (err) {
        // What ended it stays written; what holds it up is shown until it goes on.
        if (r.status !== 'CANCELLING') await db.query('UPDATE module_replacement SET failure = $2, updated_at = now() WHERE id = $1 AND status = $3', [r.id, (err as Error).message.slice(0, 500), r.status]);
        throw err;
      }
    });
  }

  let stop: (() => Promise<void>) | undefined;
  return {
    start() {
      stop = pollLoop(step, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'A module replacement does not go on yet; it is retried'));
    },
    stop: async () => stop?.(),
  };
}

/** BI-only: the modules of the RD hook, and the replacements of each. */
export async function rdModuleRoutes(app: FastifyInstance, { pool, noticeMs = defaultNoticeMs }: { pool: pg.Pool; noticeMs?: number }) {
  const module = 'rd-policy';

  /** The version of each module in use: as last replaced, or as deployed. */
  const inUse = async (instanceId: string) => {
    const { rows } = await pool.query<{ module: RdModule; version: string }>(
      `SELECT m.module, coalesce(
                (SELECT to_version FROM module_replacement r WHERE r.instance_id = a.instance_id AND r.module = m.module AND r.status IN ('DIFFERS', 'INSTALLED') ORDER BY r.updated_at DESC LIMIT 1),
                (SELECT verification->>'moduleVersion' FROM deployment_step s WHERE s.asset_instance_id = a.id AND s.step = m.step)) AS version
         FROM asset_instance a, jsonb_each_text($2::jsonb) AS m(module, step) WHERE a.instance_id = $1`,
      [instanceId, rdModules],
    );
    return rows;
  };

  app.get(
    '/v1/rd/modules',
    {
      config: { access: ['bi.policy-admin', 'bi.approver', 'bi.supervisor'], module },
      schema: {
        summary: 'The modules of the RD hook in use, and their replacements, newest first',
        response: {
          200: {
            type: 'object',
            required: ['modules', 'replacements'],
            properties: {
              modules: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['module', 'version', 'replaceable'],
                  properties: { module: { type: 'string', enum: Object.keys(rdModules) }, version: { type: 'string' }, replaceable: { type: 'boolean', description: 'This build brings a newer version that can take over' } },
                },
              },
              replacements: { type: 'array', items: replacementSchema },
            },
          },
          ...errorResponses,
        },
      },
    },
    async () => {
      const rd = await rdInstance(pool, { orCompromised: true });
      if (!rd) throw new Problem(404, 'rd-not-active', 'RD has no active Asset Instance');
      const { rows } = await pool.query<Row>('SELECT * FROM module_replacement WHERE instance_id = $1 ORDER BY created_at DESC LIMIT 20', [rd.instanceId]);
      const modules = (await inUse(rd.instanceId)).map((m) => ({ ...m, replaceable: (replaceable as readonly string[]).includes(m.module) && m.version !== artifactVersion(m.module) }));
      return { modules, replacements: rows.map(toReplacement) };
    },
  );

  app.post<{ Body: { module: (typeof replaceable)[number] } }>(
    '/v1/rd/modules/replacements',
    {
      config: { access: ['bi.policy-admin'], module },
      schema: {
        summary: "Prepare a module replacement: deploy this build's version beside the one in use and compare; nothing changes until two persons approve",
        body: { type: 'object', required: ['module'], additionalProperties: false, properties: { module: { type: 'string', enum: replaceable } } },
        response: { 201: replacementSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const rd = await rdInstance(pool);
      if (!rd) throw new Problem(409, 'rd-not-active', 'RD has no active Asset Instance');
      const from = (await inUse(rd.instanceId)).find((m) => m.module === request.body.module)!.version;
      const to = artifactVersion(request.body.module);
      if (from === to) throw new Problem(409, 'module-up-to-date', 'This version of the module is in use already');
      const created = await transaction(pool, async (db) => {
        // One that nobody approved yet makes room.
        await db.query(`UPDATE module_replacement SET status = 'CANCELLED', failure = 'Prepared again', updated_at = now() WHERE instance_id = $1 AND status IN ('PREPARING', 'READY')`, [rd.instanceId]);
        const { rows } = await db.query<Row>(
          `INSERT INTO module_replacement (instance_id, module, from_version, to_version, notice_ms, requested_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING *`,
          [rd.instanceId, request.body.module, from, to, noticeMs, request.user!.id],
        );
        return rows[0];
      });
      if (!created) throw new Problem(409, 'replacement-open', 'An approved module replacement is still open');
      await audit(pool, request, 'prepare-module-replacement', 'allowed', created.id);
      return reply.code(201).send(toReplacement(created));
    },
  );
}

// ---- On a bank ----

const fromBi = (e: Envelope) => {
  if (e.senderOrganizationId === biOrganizationId) return true;
  console.error(JSON.stringify({ alert: 'module-notice-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
  return false;
};

export async function receiveModuleAnnounced(db: pg.PoolClient, e: Envelope) {
  if (!fromBi(e)) return;
  const { replacementId, module, version, activateAt } = e.payload as Record<string, string>;
  await db.query('INSERT INTO module_notice (id, module, version, activate_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [replacementId, module, version, activateAt]);
}

export async function receiveModuleCancelled(db: pg.PoolClient, e: Envelope) {
  if (!fromBi(e)) return;
  const { rowCount } = await db.query('UPDATE module_notice SET cancelled = true WHERE id = $1', [e.payload.replacementId]);
  // Ahead of the announcement it cancels: the inbox retries it until that has arrived.
  if (!rowCount) throw new Error('announcement-not-received');
}

/** What BI announced to this bank and has not cancelled. */
export async function moduleNoticeRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  app.get(
    '/v1/rd/module-notices',
    {
      config: { access: ['bank.operator', 'bank.approver', 'bank.viewer'] },
      schema: {
        summary: 'Module replacements of RD that BI announced and not cancelled, newest first',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'module', 'version', 'activateAt'],
              properties: { id: { type: 'string' }, module: { type: 'string' }, version: { type: 'string' }, activateAt: { type: 'string', format: 'date-time' } },
            },
          },
        },
      },
    },
    async () =>
      (await pool.query<{ id: string; module: string; version: string; activate_at: Date }>('SELECT * FROM module_notice WHERE NOT cancelled ORDER BY activate_at DESC LIMIT 20')).rows.map((r) => ({
        id: r.id,
        module: r.module,
        version: r.version,
        activateAt: r.activate_at.toISOString(),
      })),
  );
}
