// Implementation integrity monitoring (spec §8.7, ADR-0006) and the COMPROMISED status (§5.11). Every backend checks each
// Noto proxy it knows from the registry, through its own Besu node: the `Upgraded` events, the ERC-1967 implementation slot
// and the implementation's bytecode hash, against the baseline set by the proxy's initialization at deployment. v2 has no
// upgrade path, so any later change is unauthorized: the instance becomes COMPROMISED here for good. On the ledger BI only
// suspends it at once, which its registrar may do alone; COMPROMISED there is for good, so two persons declare it.
import { id as keccakText } from 'ethers';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { BesuAdapter } from './besu.ts';
import type { Envelope } from './business-message.ts';
import { dfabiSigningIdentities, rdSigningIdentities } from './instances.ts';
import { ledgerWrite } from './ledger-writes.ts';
import { seriesPolicyChange } from './series-policy.ts';
import { enqueueMessage } from './messaging.ts';
import { registryStatuses, type PaladinAdapter } from './paladin.ts';
import type { NotoBaseline } from './config.ts';
import type { PeerDirectory } from './peers.ts';
import { Problem } from './problem.ts';
import { changeRdPolicy } from './rd-policy.ts';
import { pollLoop } from './poll.ts';
import { transaction } from './db.ts';

export type CompromiseReason = 'upgraded' | 'implementation-changed' | 'bytecode-changed';

/** What an integrity check found, or what BI's `instance.compromised` said. */
interface Compromise {
  source: 'integrity-check' | 'notification';
  reasons: CompromiseReason[];
  implementation: string;
  codeHash: string;
  blockNumber: number;
  upgrades?: { implementation: string; blockNumber: number }[];
  /** BI: the registry holds the instance suspended. */
  suspended?: true;
  /** BI: the Instruction that declares the instance COMPROMISED on the ledger. */
  declared?: string;
}

interface Row {
  instance_id: string;
  series_code: string;
  noto_address: string;
  status: string;
  baseline_implementation: string | null;
  baseline_code_hash: string | null;
  baseline_block: string | null;
  upgrades_next_block: string;
  integrity_status: 'UNVERIFIED' | 'CLEAN' | 'COMPROMISED';
}

export interface IntegrityOptions {
  pool: pg.Pool;
  besu: BesuAdapter;
  pollMs: number;
  log: FastifyBaseLogger;
  /** BI's backend only: its node and the registry, to mirror COMPROMISED on the registry and attempt a hook pause; the banks to notify. */
  bi?: { paladin: PaladinAdapter; registry: string; peers?: PeerDirectory };
  /** The approved deployment baseline (config `NOTO_IMPLEMENTATION`, `NOTO_IMPLEMENTATION_CODEHASH`): what every Noto must run. */
  baseline?: NotoBaseline;
}

/** Checks every known Noto proxy on start (so on every backend restart) and then every `pollMs`. */
export function integrityMonitor({ pool, besu, pollMs, log, bi, baseline }: IntegrityOptions) {
  async function check(row: Row) {
    const seen = await besu.inspectProxy(row.noto_address, Number(row.upgrades_next_block));
    let { baseline_implementation: implementation, baseline_code_hash: codeHash } = row;
    let baselineBlock = row.baseline_block === null ? null : Number(row.baseline_block);
    let upgrades = seen.upgrades.filter((u) => baselineBlock === null || u.blockNumber > baselineBlock);
    if (implementation === null || codeHash === null) {
      // The proxy's first `Upgraded` event is its constructor's: the legitimate initialization, never an upgrade.
      const [initialization, ...later] = upgrades;
      if (!initialization) return; // not indexed by this node yet
      // The configured deployment baseline when there is one: never trust on first use what the proxy shows.
      implementation = baseline?.implementation.toLowerCase() ?? initialization.implementation;
      codeHash = baseline?.codeHash.toLowerCase() ?? (implementation === seen.implementation ? seen.codeHash : await besu.codeHash(implementation));
      upgrades = later;
      baselineBlock = initialization.blockNumber;
    }
    const reasons: CompromiseReason[] = [];
    if (upgrades.length > 0) reasons.push('upgraded');
    if (seen.implementation.toLowerCase() !== implementation.toLowerCase()) reasons.push('implementation-changed');
    if (seen.codeHash.toLowerCase() !== codeHash.toLowerCase()) reasons.push('bytecode-changed');

    await pool.query(
      `UPDATE registry_instance SET baseline_implementation = $2, baseline_code_hash = $3, baseline_block = $4, upgrades_next_block = $5
        WHERE instance_id = $1`,
      [row.instance_id, implementation, codeHash, baselineBlock, seen.block + 1],
    );
    if (reasons.length === 0) {
      const lastClean = { implementation, codeHash, blockNumber: seen.block, checkedAt: new Date().toISOString() };
      await pool.query(
        `UPDATE registry_instance SET integrity_status = 'CLEAN', last_clean_check = $2 WHERE instance_id = $1 AND integrity_status <> 'COMPROMISED'`,
        [row.instance_id, lastClean],
      );
      return;
    }
    log.error({ alert: 'implementation-integrity', instanceId: row.instance_id, reasons }, 'unauthorized Noto implementation change');
    const compromise: Compromise = { source: 'integrity-check', reasons, implementation: seen.implementation, codeHash: seen.codeHash, blockNumber: seen.block, upgrades };
    await markCompromised(pool, row, compromise, bi && (bi.peers?.organizationIds() ?? []));
  }

  /**
   * BI pauses each COMPROMISED instance on its own hook, retried every poll until it lands (§5.11); a compromised group may
   * ignore it (§8.7). The outcome joins the evidence.
   */
  async function pauseHooks() {
    if (!bi) return;
    const { paladin } = bi;
    const { rows } = await pool.query<{ instance_id: string; series_code: string; group_address: string; hook_address: string; group_id: string }>(
      `SELECT a.instance_id, a.series_code, a.group_address, a.hook_address, s.verification->>'groupId' AS group_id
         FROM registry_instance r JOIN asset_instance a ON a.instance_id = r.instance_id
         JOIN deployment_step s ON s.asset_instance_id = a.id AND s.step = 'create-hook-group'
        WHERE r.integrity_status = 'COMPROMISED' AND a.status = 'COMPROMISED' AND r.compromise->>'hookPause' IS DISTINCT FROM 'paused' ORDER BY a.instance_id`,
    );
    for (const r of rows) {
      const target = { instanceId: r.instance_id, group: { id: r.group_id, address: r.group_address }, hook: r.hook_address };
      const pause = (key: string): Promise<unknown> =>
        r.series_code === 'RD'
          ? // The RD policy pause, as the next policy version: audited like every policy change, with no User behind it.
            changeRdPolicy(pool, paladin, { change: 'pause', paused: true }, null, target)
          : // A DFABI Series' own hook, from its policy administrator.
            seriesPolicyChange(pool, paladin, key, target, 'setPaused', [true]);
      let outcome = 'paused';
      try {
        await ledgerWrite(pool, `integrity-pause/${r.instance_id}`, pause, { safety: true });
      } catch (err) {
        outcome = 'failed';
        log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', instanceId: r.instance_id }, 'The hook did not take the pause; it is retried');
      }
      await pool.query(`UPDATE registry_instance SET compromise = compromise || jsonb_build_object('hookPause', $2::text) WHERE instance_id = $1`, [r.instance_id, outcome]);
    }
  }

  /**
   * BI suspends the instance on the registry, where the public settlement guard reads it, and mirrors COMPROMISED there and
   * on a Series' hook once two persons declared it; each retried every poll until done.
   */
  async function mirrorOnRegistry() {
    if (!bi) return;
    const { paladin, registry } = bi;
    const { rows } = await pool.query<{ instance_id: string; series_code: string; compromise: Compromise; hook_address: string | null; group_address: string; group_id: string }>(
      `SELECT r.instance_id, r.series_code, r.compromise, a.hook_address, a.group_address, s.verification->>'groupId' AS group_id
         FROM registry_instance r LEFT JOIN asset_instance a ON a.instance_id = r.instance_id
         LEFT JOIN deployment_step s ON s.asset_instance_id = a.id AND s.step = 'create-hook-group'
        WHERE r.integrity_status = 'COMPROMISED' AND r.status NOT IN ('COMPROMISED', 'RETIRED') ORDER BY r.instance_id`,
    );
    for (const { instance_id, series_code, compromise, ...hook } of rows) {
      try {
        if (!compromise.suspended) {
          const { metadata } = await paladin.registryEntry(registry, instance_id);
          await ledgerWrite(pool, `integrity/${instance_id}/suspended`, (key) => paladin.updateRegistryMetadata(key, registry, rdSigningIdentities.registrar, instance_id, { ...metadata, suspended: true }), { safety: true });
          await pool.query(`UPDATE registry_instance SET compromise = compromise || '{"suspended": true}' WHERE instance_id = $1`, [instance_id]);
        }
        if (!compromise.declared) continue;
        if (series_code !== 'RD' && hook.hook_address) {
          const group = { id: hook.group_id, address: hook.group_address };
          await ledgerWrite(pool, `integrity/${instance_id}/hook-compromised`, (key) =>
            paladin.sendToHook(key, group, hook.hook_address!, dfabiSigningIdentities.approver, 'setStatus', [registryStatuses.indexOf('COMPROMISED'), keccakText(compromise.declared!)]),
          );
        }
        await ledgerWrite(pool, `integrity/${instance_id}/compromised`, (key) => paladin.setRegistryStatus(key, registry, rdSigningIdentities.approver, instance_id, 'COMPROMISED'), { safety: true });
        await pool.query(`UPDATE registry_instance SET status = 'COMPROMISED' WHERE instance_id = $1`, [instance_id]);
      } catch (err) {
        // One instance's refused mark never holds the others.
        log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', instanceId: instance_id }, 'The ledger did not take the suspension or the COMPROMISED mark; it is retried');
      }
    }
  }

  async function sync() {
    const { rows } = await pool.query<Row>(`SELECT * FROM registry_instance WHERE integrity_status <> 'COMPROMISED'`);
    for (const row of rows) {
      try {
        await check(row);
      } catch (err) {
        log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', instanceId: row.instance_id }, 'integrity check failed');
      }
    }
    await mirrorOnRegistry();
    await pauseHooks();
  }

  let stop: (() => Promise<void>) | undefined;
  return {
    start() {
      stop = pollLoop(sync, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'integrity sync failed'));
    },
    stop: async () => stop?.(),
  };
}

/**
 * Marks an instance COMPROMISED, once. On BI's backend (`banks` given) the deployment record follows and every bank is notified, in the
 * same transaction. Nothing is deleted or reset: supply, history and the last clean check stay as they are (§5.11).
 */
async function markCompromised(pool: pg.Pool, row: Pick<Row, 'instance_id' | 'series_code'>, compromise: Compromise, banks?: string[]) {
  await transaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE registry_instance SET integrity_status = 'COMPROMISED', compromise = $2, compromised_at = now()
        WHERE instance_id = $1 AND integrity_status <> 'COMPROMISED'`,
      [row.instance_id, compromise],
    );
    if (rowCount && banks) {
      await client.query(`UPDATE asset_instance SET status = 'COMPROMISED', updated_at = now() WHERE instance_id = $1 AND status IN ('DEPLOYED', 'ACTIVE')`, [row.instance_id]);
      const { reasons, implementation, codeHash, blockNumber } = compromise;
      for (const bank of banks) {
        await enqueueMessage(client, {
          messageType: 'instance.compromised',
          recipientOrganizationId: bank,
          correlationId: `instance.compromised.${row.instance_id}`,
          schemaVersion: 1,
          payload: { instanceId: row.instance_id, seriesCode: row.series_code, reasons, implementation, codeHash, blockNumber },
        });
      }
    }
  });
}

export const declarationPayload = {
  type: 'object',
  required: ['instanceId'],
  additionalProperties: false,
  properties: { instanceId: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$', description: 'An Asset Instance this backend found COMPROMISED' } },
} as const;

/** Declaring an instance COMPROMISED on the ledger, for good: only one the monitor found so, and only once. */
export async function checkDeclaration(db: pg.Pool | pg.PoolClient, { instanceId }: { instanceId: string }) {
  const { rows } = await db.query<{ declared: boolean }>(
    `SELECT compromise ? 'declared' OR status IN ('COMPROMISED', 'RETIRED') AS declared FROM registry_instance WHERE lower(instance_id) = lower($1) AND integrity_status = 'COMPROMISED'`,
    [instanceId],
  );
  if (!rows[0]) throw new Problem(409, 'instance-not-compromised', 'The integrity check did not find this Asset Instance COMPROMISED');
  if (rows[0].declared) throw new Problem(409, 'already-declared', 'The Asset Instance is already declared COMPROMISED');
}

export async function approveDeclaration(db: pg.PoolClient, instruction: { id: string; payload: object }) {
  const payload = instruction.payload as { instanceId: string };
  await checkDeclaration(db, payload);
  await db.query(`UPDATE registry_instance SET compromise = compromise || jsonb_build_object('declared', $2::text) WHERE lower(instance_id) = lower($1)`, [payload.instanceId, instruction.id]);
}

/** instance.compromised on a bank: BI's notice stops new business here at once, whatever this backend's own check says. */
export async function receiveInstanceCompromised(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== 'bi') {
    console.error(JSON.stringify({ alert: 'instance-compromised-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const { instanceId, reasons, implementation, codeHash, blockNumber } = e.payload as unknown as Compromise & { instanceId: string };
  const compromise: Compromise = { source: 'notification', reasons, implementation, codeHash, blockNumber };
  const { rows } = await db.query<{ integrity_status: string }>('SELECT integrity_status FROM registry_instance WHERE lower(instance_id) = lower($1)', [instanceId]);
  // Not yet discovered from the registry: the inbox retries the message until the listener has it.
  if (!rows[0]) throw new Error('instance-not-discovered');
  await db.query(
    `UPDATE registry_instance SET integrity_status = 'COMPROMISED', compromise = $2, compromised_at = now()
      WHERE lower(instance_id) = lower($1) AND integrity_status <> 'COMPROMISED'`,
    [instanceId, compromise],
  );
}

/**
 * Whether the Asset Instance behind this Noto is COMPROMISED now, by this backend's check, BI's notice or BI's deployment
 * record. A settlement step asks right before it sends: an answer read earlier in the step may already be stale (§5.11).
 */
export async function isCompromised(db: pg.Pool | pg.PoolClient, noto: string) {
  const { rows } = await db.query<{ compromised: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM registry_instance WHERE lower(noto_address) = lower($1) AND 'COMPROMISED' IN (integrity_status, status))
         OR EXISTS (SELECT 1 FROM asset_instance WHERE lower(noto_address) = lower($1) AND status = 'COMPROMISED') AS compromised`,
    [noto],
  );
  return rows[0]!.compromised;
}

/**
 * Refuses new business on the live Asset Instance of a Series once it is COMPROMISED (§5.11): by this backend's check,
 * BI's notice or the registry; and once it is RETIRED, as the registry shows it. Cancellation and recovery never pass
 * through here.
 */
export async function assertOperable(db: pg.Pool | pg.PoolClient, seriesCode: string) {
  const { rows } = await db.query<{ integrity_status: string; status: string }>(
    'SELECT integrity_status, status FROM registry_instance WHERE series_code = $1 ORDER BY discovered_at DESC LIMIT 1',
    [seriesCode],
  );
  const latest = rows[0];
  if (latest && (latest.integrity_status === 'COMPROMISED' || latest.status === 'COMPROMISED')) {
    throw new Problem(409, 'instance-compromised', `The ${seriesCode} Asset Instance is COMPROMISED: no new operations`);
  }
  if (latest?.status === 'RETIRED') throw new Problem(409, 'instance-retired', `The ${seriesCode} Series is RETIRED: no business operations`);
}
