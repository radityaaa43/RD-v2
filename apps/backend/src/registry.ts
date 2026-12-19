// Every backend's view of AssetRegistry (spec §4.4, AC-02.6): Asset Instances are discovered from the registry's
// events through this Organization's own Paladin node, then reconciled against the registry's state, so no
// instance address is ever entered by hand. The ledger stays the truth; registry_instance is a read model.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { validateBdt } from './bdt.ts';
import { fetchVerified, pinVerified, type IpfsAdapter } from './ipfs.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import type { PaladinAdapter } from './paladin.ts';
import { pollLoop } from './poll.ts';
import { errorResponses, Problem, problemResponse } from './problem.ts';

/** Every tenth poll is a reconciliation: events again from the first block, and the state of every known instance. */
const reconcileEvery = 10;

export function registryListener({
  pool,
  paladin,
  ipfs,
  registry,
  pollMs,
  log,
}: {
  pool: pg.Pool;
  paladin: PaladinAdapter;
  ipfs?: IpfsAdapter;
  registry: string;
  pollMs: number;
  log: FastifyBaseLogger;
}) {
  let polls = 0;

  async function sync() {
    const reconcile = polls++ % reconcileEvery === 0;
    const { rows } = await pool.query<{ next_block: string }>('SELECT next_block FROM registry_checkpoint WHERE registry = $1', [registry]);
    const fromBlock = reconcile ? 0 : Number(rows[0]?.next_block ?? 0);
    const events = await paladin.registeredInstances(registry, fromBlock);
    const known = reconcile ? (await pool.query<{ instance_id: string }>('SELECT instance_id FROM registry_instance')).rows.map((r) => r.instance_id) : [];
    for (const instanceId of new Set([...events.map((e) => e.instanceId), ...known])) {
      const { status, registration: r, metadata: m } = await paladin.registryEntry(registry, instanceId);
      if (status === 'NONE') continue;
      // Metadata is mutable on the registry (spec §4.4), so it is refreshed like the status; zero is "not set".
      const at = (seconds: number) => (seconds ? new Date(seconds * 1000) : null);
      await pool.query(
        `INSERT INTO registry_instance (instance_id, series_code, terms_version, terms_manifest_cid, module_version, noto_address, group_address, hook_address, status,
                                        trading_cutoff, maturity_date, freeze_window_start, freeze_window_end, registered_block)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (instance_id) DO UPDATE SET status = excluded.status, trading_cutoff = excluded.trading_cutoff, maturity_date = excluded.maturity_date,
           freeze_window_start = excluded.freeze_window_start, freeze_window_end = excluded.freeze_window_end,
           registered_block = coalesce(registry_instance.registered_block, excluded.registered_block), reconciled_at = now()`,
        [
          instanceId, r.seriesCode, r.termsVersion, r.termsManifestCid, r.moduleVersion, r.noto, r.group, r.hook, status,
          at(m.tradingCutoff), at(m.maturityDate), at(m.freezeWindowStart), at(m.freezeWindowEnd),
          events.find((e) => e.instanceId === instanceId && e.registered)?.blockNumber ?? null,
        ],
      );
    }
    await pinTerms();
    const next = Math.max(fromBlock, ...events.map((e) => e.blockNumber + 1));
    await pool.query(
      `INSERT INTO registry_checkpoint (registry, next_block) VALUES ($1, $2)
       ON CONFLICT (registry) DO UPDATE SET next_block = greatest(registry_checkpoint.next_block, excluded.next_block)`,
      [registry, next],
    );
  }

  /**
   * Pins each discovered instance's Terms Manifest and BDT document on this Organization's own IPFS node (spec §2.10),
   * verified against their CIDs, so it can read and verify them without BI's node. Retried every poll until pinned.
   */
  async function pinTerms() {
    if (!ipfs) return;
    const { rows } = await pool.query<{ instance_id: string; terms_manifest_cid: string }>('SELECT instance_id, terms_manifest_cid FROM registry_instance WHERE terms_pinned_at IS NULL');
    for (const r of rows) {
      try {
        const manifest = await fetchVerified(ipfs, r.terms_manifest_cid);
        await pinVerified(ipfs, manifest);
        const { bdtCid } = JSON.parse(new TextDecoder().decode(manifest)) as { bdtCid?: unknown };
        if (typeof bdtCid === 'string') await pinVerified(ipfs, await fetchVerified(ipfs, bdtCid));
        await pool.query('UPDATE registry_instance SET terms_pinned_at = now() WHERE instance_id = $1', [r.instance_id]);
      } catch (err) {
        log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', instanceId: r.instance_id }, 'Terms not pinned yet; tried again next poll');
      }
    }
  }

  let stop = () => {};
  return {
    start() {
      stop = pollLoop(sync, pollMs, (err) => log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown' }, 'registry sync failed'));
    },
    stop: () => stop(),
  };
}

interface RegistryRow {
  instance_id: string;
  series_code: string;
  terms_version: string;
  terms_manifest_cid: string;
  module_version: string;
  noto_address: string;
  group_address: string;
  hook_address: string;
  status: string;
  trading_cutoff: Date | null;
  maturity_date: Date | null;
  freeze_window_start: Date | null;
  freeze_window_end: Date | null;
  baseline_implementation: string | null;
  baseline_code_hash: string | null;
  integrity_status: string;
  last_clean_check: object | null;
  compromise: object | null;
  compromised_at: Date | null;
  discovered_at: Date;
  discovered_at_key: string;
  reconciled_at: Date;
}

const registryInstanceSchema = {
  type: 'object',
  required: [
    'instanceId',
    'seriesCode',
    'termsVersion',
    'termsManifestCid',
    'moduleVersion',
    'noto',
    'group',
    'hook',
    'status',
    'integrityStatus',
    'baselineImplementation',
    'baselineCodeHash',
    'lastCleanCheck',
    'compromise',
    'compromisedAt',
    'tradingCutoff',
    'maturityDate',
    'freezeWindow',
    'discoveredAt',
    'reconciledAt',
  ],
  properties: {
    instanceId: { type: 'string' },
    seriesCode: { type: 'string' },
    termsVersion: { type: 'string' },
    termsManifestCid: { type: 'string' },
    moduleVersion: { type: 'string' },
    noto: { type: 'string' },
    group: { type: 'string' },
    hook: { type: 'string' },
    status: { type: 'string', description: 'Registry status, as last reconciled' },
    tradingCutoff: { type: ['string', 'null'], format: 'date-time', description: 'Bond Series only' },
    maturityDate: { type: ['string', 'null'], format: 'date-time', description: 'Bond Series only' },
    freezeWindow: {
      type: ['object', 'null'],
      description: 'The Record Date freeze window, when the Series has one',
      required: ['start', 'end'],
      properties: { start: { type: 'string', format: 'date-time' }, end: { type: 'string', format: 'date-time' } },
    },
    integrityStatus: {
      type: 'string',
      enum: ['UNVERIFIED', 'CLEAN', 'COMPROMISED'],
      description: "This backend's implementation integrity check of the Noto proxy (spec §8.7); COMPROMISED stays",
    },
    baselineImplementation: { type: ['string', 'null'], description: 'Noto implementation set by the proxy initialization at deployment' },
    baselineCodeHash: { type: ['string', 'null'] },
    lastCleanCheck: {
      type: ['object', 'null'],
      description: 'The last check that found the baseline; kept as investigation evidence once COMPROMISED',
      properties: { implementation: { type: 'string' }, codeHash: { type: 'string' }, blockNumber: { type: 'integer' }, checkedAt: { type: 'string', format: 'date-time' } },
    },
    compromise: { type: ['object', 'null'], additionalProperties: true, description: 'What was found, by whom, and the hook pause outcome' },
    compromisedAt: { type: ['string', 'null'], format: 'date-time' },
    discoveredAt: { type: 'string', format: 'date-time' },
    reconciledAt: { type: 'string', format: 'date-time' },
  },
} as const;

export async function registryRoutes(app: FastifyInstance, { pool, ipfs }: { pool: pg.Pool; ipfs?: IpfsAdapter }) {
  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/asset-registry',
    {
      config: { access: 'signed-in' },
      schema: {
        summary: 'Asset Instances discovered from AssetRegistry',
        querystring: pageQuerySchema,
        response: { 200: pageSchema(registryInstanceSchema), 400: problemResponse, 401: problemResponse },
      },
    },
    async (request) => {
      return keysetPage<RegistryRow>(
        pool,
        request.query,
        `SELECT *, discovered_at::text AS discovered_at_key FROM registry_instance
            WHERE $1::timestamptz IS NULL OR (discovered_at, instance_id) > ($1::timestamptz, $2)
            ORDER BY discovered_at, instance_id LIMIT $3`,
        (r) => ({
          instanceId: r.instance_id,
          seriesCode: r.series_code,
          termsVersion: r.terms_version,
          termsManifestCid: r.terms_manifest_cid,
          moduleVersion: r.module_version,
          noto: r.noto_address,
          group: r.group_address,
          hook: r.hook_address,
          status: r.status,
          tradingCutoff: r.trading_cutoff?.toISOString() ?? null,
          maturityDate: r.maturity_date?.toISOString() ?? null,
          freezeWindow: r.freeze_window_start && r.freeze_window_end ? { start: r.freeze_window_start.toISOString(), end: r.freeze_window_end.toISOString() } : null,
          integrityStatus: r.integrity_status,
          baselineImplementation: r.baseline_implementation,
          baselineCodeHash: r.baseline_code_hash,
          lastCleanCheck: r.last_clean_check,
          compromise: r.compromise,
          compromisedAt: r.compromised_at?.toISOString() ?? null,
          discoveredAt: r.discovered_at.toISOString(),
          reconciledAt: r.reconciled_at.toISOString(),
        }),
        (r) => [r.discovered_at_key, r.instance_id],
      );
    },
  );

  app.get<{ Params: { instanceId: string } }>(
    '/v1/asset-registry/:instanceId/terms',
    {
      config: { access: 'signed-in' },
      schema: {
        summary: "An Asset Instance's terms in force: the Terms Manifest by its registry CID and the BDT document it references, both from this Organization's IPFS node, checked against their CIDs, the BDT XSDs and the registry",
        params: { type: 'object', required: ['instanceId'], properties: { instanceId: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' } } },
        response: {
          200: {
            type: 'object',
            required: ['instanceId', 'seriesCode', 'termsVersion', 'termsManifestCid', 'manifest', 'bdtCid', 'bdt', 'verified', 'problems'],
            properties: {
              instanceId: { type: 'string' },
              seriesCode: { type: 'string' },
              termsVersion: { type: 'string' },
              termsManifestCid: { type: 'string' },
              manifest: { type: 'object', additionalProperties: true },
              bdtCid: { type: ['string', 'null'], description: 'Absent for RD, which has no BDT document' },
              bdt: { type: ['string', 'null'], description: 'The BDT v2.1 XML document' },
              verified: { type: 'boolean', description: 'The documents pass the XSDs and match the registry entry' },
              problems: { type: 'array', items: { type: 'string' } },
            },
          },
          ...errorResponses,
          502: problemResponse,
        },
      },
    },
    async (request) => {
      const { rows } = await pool.query<RegistryRow>('SELECT * FROM registry_instance WHERE instance_id = $1', [request.params.instanceId]);
      const entry = rows[0];
      if (!entry) throw new Problem(404, 'asset-instance-not-found', 'This backend has not discovered that Asset Instance');
      if (!ipfs) throw new Problem(502, 'ipfs-unconfigured', 'This Organization has no IPFS node configured');
      const read = async (cid: string) => {
        try {
          return new TextDecoder().decode(await fetchVerified(ipfs, cid));
        } catch {
          throw new Problem(502, 'terms-unverified', 'A terms document could not be fetched and verified against its CID');
        }
      };
      const manifest = JSON.parse(await read(entry.terms_manifest_cid)) as { seriesCode?: unknown; termsVersion?: unknown; bdtCid?: unknown };
      const problems: string[] = [];
      if (manifest.seriesCode !== entry.series_code) problems.push('the manifest names another Series code than the registry');
      if (manifest.termsVersion !== entry.terms_version) problems.push('the manifest holds another terms version than the registry');
      const bdtCid = typeof manifest.bdtCid === 'string' ? manifest.bdtCid : null;
      const bdt = bdtCid ? await read(bdtCid) : null;
      if (bdt) problems.push(...(await validateBdt(bdt)));
      return {
        instanceId: entry.instance_id,
        seriesCode: entry.series_code,
        termsVersion: entry.terms_version,
        termsManifestCid: entry.terms_manifest_cid,
        manifest,
        bdtCid,
        bdt,
        verified: problems.length === 0,
        problems,
      };
    },
  );

  app.get<{ Params: { cid: string } }>(
    '/v1/terms-manifests/:cid',
    {
      config: { access: 'signed-in' },
      schema: {
        summary: "A Terms Manifest by CID, from this Organization's IPFS node, verified against its CID",
        params: { type: 'object', required: ['cid'], properties: { cid: { type: 'string', pattern: '^b[a-z2-7]{58}$' } } },
        response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses, 502: problemResponse },
      },
    },
    async (request) => {
      if (!ipfs) throw new Problem(502, 'ipfs-unconfigured', 'This Organization has no IPFS node configured');
      let document: Uint8Array;
      try {
        document = await fetchVerified(ipfs, request.params.cid);
      } catch {
        throw new Problem(502, 'terms-manifest-unverified', 'The Terms Manifest could not be fetched and verified against its CID');
      }
      return JSON.parse(new TextDecoder().decode(document)) as object;
    },
  );
}
