// The Asset Instance deployment saga (spec §5.1, ADR-0006) for RD: idempotent and resumable. Each step's result is a
// deployment_step row, so a resumed run skips what is done, and each ledger write carries a Paladin idempotency key
// derived from the instance and the step, so a write whose reply was lost is found again instead of sent twice.
import { keccak256, toUtf8Bytes } from 'ethers';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { readFileSync } from 'node:fs';
import type { BesuAdapter } from './besu.ts';
import type { NotoBaseline } from './config.ts';
import { pinVerified, type IpfsAdapter } from './ipfs.ts';
import type { HookGroup, LedgerReceipt, PaladinAdapter } from './paladin.ts';
import { Problem } from './problem.ts';

/** BI's Signing Identities for RD deployment (spec §2.3). Names in BI's key manager; the keys never leave the node. */
export const rdSigningIdentities = {
  notary: 'rd.notary',
  deployment: 'bi.deployment',
  minter: 'bi.rd.minter',
  conversionRegistrar: 'bi.rd.conversion.registrar',
  policyAdmin: 'bi.policy.admin',
  registrar: 'bi.asset.registrar',
} as const;

const coreHookArtifact = JSON.parse(readFileSync(new URL('../contracts/RdCoreHook.json', import.meta.url), 'utf8')) as { bytecode: string };
/** Module version on the registry: the contract and its artifact hash, so the binding is traceable (spec §4.2). */
export const coreHookModuleVersion = `RdCoreHook@${keccak256(coreHookArtifact.bytecode)}`;

/** The saga's steps in order, each with the name people see (spec §5.1). */
export const stepNames = {
  'pin-terms-manifest': 'Pin the Terms Manifest',
  'resolve-signing-identities': 'Resolve Signing Identities',
  'create-hook-group': 'Create the hook group',
  'deploy-core-hook': 'Deploy the RD core hook',
  'deploy-noto': 'Deploy Noto',
  'verify-noto': 'Verify Noto',
  'bind-noto': 'Bind Noto to the hook',
  'initialize-policy': 'Initialize policy',
  'register-instance': 'Register in AssetRegistry',
  activate: 'Activate',
} as const;
type Step = keyof typeof stepNames;

/** The name of the step a run stopped at, from the failure it recorded (`<step>: <reason>`). */
export const stoppedAt = (failure: string | null) => (failure ? (stepNames[failure.split(':')[0] as Step] ?? null) : null);

/** First RD policy version; #83 extends initializePolicy with the RD policy parameters. */
const rdPolicyVersion = 1;

export interface RdTerms {
  tokenName: string;
  symbol: string;
  currency: 'IDR';
  ledgerScale: number;
  mockRtgsConversionAccount: string;
  businessCalendar: string;
}

/** The RD Terms Manifest (spec §2.5): approved Cash Token metadata only, never a contract address, so deploying keeps its CID. */
export function termsManifest(seriesCode: string, terms: RdTerms): Uint8Array {
  const { tokenName, symbol, currency, ledgerScale, mockRtgsConversionAccount, businessCalendar } = terms;
  return toUtf8Bytes(
    JSON.stringify({
      manifestVersion: '1',
      product: 'RD',
      seriesCode,
      termsVersion: '1',
      rdAttributes: { tokenName, symbol, currency, ledgerScale, mockRtgsConversionAccount },
      businessCalendar,
    }),
  );
}

interface InstanceRow {
  id: string;
  instance_id: string;
  series_code: string;
  terms: RdTerms;
  status: string;
}

interface StepRow {
  step: string;
  deployment_reference: string;
  transaction_id: string | null;
  receipt: { transactionHash: string; blockNumber: number } | null;
  contract_address: string | null;
  verification: Record<string, unknown>;
}

/** What a step hands back: its reference, its ledger receipt if it wrote, what it verified, and the instance columns it fills. */
interface StepResult {
  reference: string;
  receipt?: LedgerReceipt;
  verification: Record<string, unknown>;
  columns?: Partial<Record<'terms_manifest_cid' | 'group_address' | 'hook_address' | 'noto_address' | 'status', string>>;
}

export interface DeploymentsOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  besu?: BesuAdapter;
  ipfs?: IpfsAdapter;
  registry?: string;
  notoBaseline?: NotoBaseline;
  log: FastifyBaseLogger;
}

export type Deployments = ReturnType<typeof deployments>;

export function deployments({ pool, paladin, besu, ipfs, registry, notoBaseline, log }: DeploymentsOptions) {
  const ids = rdSigningIdentities;

  /** Runs the saga on one instance until it is ACTIVE; resumes from the first step without a record. */
  async function run(id: string): Promise<void> {
    if (!paladin || !besu || !ipfs || !registry || !notoBaseline) {
      throw new Problem(409, 'deployment-unconfigured', 'Deployment needs Paladin, Besu, IPFS, an AssetRegistry and the approved Noto baseline');
    }
    const client = await pool.connect();
    try {
      // One run per instance at a time, across every backend replica.
      const { rows: lock } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`deployment:${id}`]);
      if (!lock[0]!.ok) throw new Problem(409, 'deployment-running', 'A deployment of this Asset Instance is already running');
      try {
        await runLocked(client, id, { paladin, besu, ipfs, registry, notoBaseline });
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`deployment:${id}`]);
      }
    } finally {
      client.release();
    }
  }

  async function runLocked(db: pg.PoolClient, id: string, { paladin, besu, ipfs, registry, notoBaseline }: Required<Omit<DeploymentsOptions, 'pool' | 'log'>>) {
    const { rows } = await db.query<InstanceRow>(
      `UPDATE asset_instance SET status = CASE WHEN status = 'APPROVED' THEN 'DEPLOYING' ELSE status END, failure = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('APPROVED', 'DEPLOYING', 'DEPLOYED') RETURNING *`,
      [id],
    );
    const instance = rows[0];
    if (!instance) throw new Problem(409, 'not-deployable', 'Only an approved Asset Instance that is not yet active deploys');
    const done = new Map(
      (await db.query<StepRow>('SELECT * FROM deployment_step WHERE asset_instance_id = $1', [id])).rows.map((s) => [s.step, s]),
    );
    const key = (step: string) => `asset-instance/${instance.id}/${step}`;
    const group = (): HookGroup => ({ id: done.get('create-hook-group')!.verification.groupId as string, address: contract('create-hook-group') });
    const contract = (step: string) => done.get(step)!.contract_address!;

    const steps: Record<Step, () => Promise<StepResult>> = {
      'pin-terms-manifest': async () => {
        // Before any contract: the manifest is pinned and its CID verified against the bytes (spec §5.1 step 3).
        const cid = await pinVerified(ipfs, termsManifest(instance.series_code, instance.terms));
        return { reference: cid, verification: { cid, verifiedAgainstDocument: true }, columns: { terms_manifest_cid: cid } };
      },
      'resolve-signing-identities': async () => {
        const resolved = Object.fromEntries(
          await Promise.all(Object.values(ids).map(async (name) => [name, await paladin.resolveSigningIdentity(name)])),
        );
        if (new Set(Object.values(resolved)).size !== Object.keys(resolved).length) throw new Error('two Signing Identities share an address');
        return { reference: ids.notary, verification: { addresses: resolved } };
      },
      'create-hook-group': async () => {
        const created = await paladin.createHookGroup(key('create-hook-group'), ids.notary);
        return {
          reference: key('create-hook-group'),
          receipt: created.receipt,
          verification: { groupId: created.id, members: [ids.notary], externalCallsEnabled: true },
          columns: { group_address: created.address },
        };
      },
      'deploy-core-hook': async () => {
        await assertGroupOpenForDeployment(pool, paladin, group());
        const receipt = await paladin.deployCoreHook(key('deploy-core-hook'), group(), {
          deployer: ids.deployment,
          notary: ids.notary,
          minter: ids.minter,
          conversionRegistrar: ids.conversionRegistrar,
          policyAdmin: ids.policyAdmin,
          registry,
          instanceId: instance.instance_id,
        });
        return {
          reference: key('deploy-core-hook'),
          receipt,
          verification: { moduleVersion: coreHookModuleVersion, active: false },
          columns: { hook_address: receipt.contractAddress! },
        };
      },
      'deploy-noto': async () => {
        const receipt = await paladin.deployNoto(key('deploy-noto'), {
          deployer: ids.deployment,
          notary: ids.notary,
          name: instance.terms.tokenName,
          symbol: instance.terms.symbol,
          group: group(),
          hook: contract('deploy-core-hook'),
        });
        return { reference: key('deploy-noto'), receipt, verification: { notaryMode: 'hooks' }, columns: { noto_address: receipt.contractAddress! } };
      },
      'verify-noto': async () => {
        const noto = await paladin.inspectNoto(contract('deploy-noto'));
        const expected = { name: instance.terms.tokenName, symbol: instance.terms.symbol, notary: group().address.toLowerCase() };
        const actual = { name: noto.name, symbol: noto.symbol, notary: noto.notary.toLowerCase() };
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Noto configuration differs from the deployment');
        // The implementation from the proxy's ERC-1967 slot and its bytecode hash, against the approved baseline from
        // configuration, never against what the Noto factory itself calls its default (spec §3.6, §4.8).
        const proxy = await besu.inspectProxy(contract('deploy-noto'), done.get('deploy-noto')!.receipt!.blockNumber);
        const [implementation, codeHash] = [proxy.implementation, proxy.codeHash.toLowerCase()];
        if (implementation !== notoBaseline.implementation.toLowerCase() || codeHash !== notoBaseline.codeHash.toLowerCase()) {
          throw new Error('Noto implementation is not the approved baseline');
        }
        return { reference: contract('deploy-noto'), verification: { ...actual, implementation, codeHash } };
      },
      'bind-noto': async () => ({
        reference: key('bind-noto'),
        receipt: await paladin.sendToHook(key('bind-noto'), group(), contract('deploy-core-hook'), ids.deployment, 'bindNoto', [contract('deploy-noto')]),
        verification: { noto: contract('deploy-noto') },
      }),
      'initialize-policy': async () => ({
        reference: key('initialize-policy'),
        receipt: await paladin.sendToHook(key('initialize-policy'), group(), contract('deploy-core-hook'), ids.policyAdmin, 'initializePolicy', [rdPolicyVersion]),
        verification: { policyVersion: rdPolicyVersion },
      }),
      'register-instance': async () => {
        const registration = {
          seriesCode: instance.series_code,
          termsVersion: '1',
          termsManifestCid: done.get('pin-terms-manifest')!.deployment_reference,
          moduleVersion: coreHookModuleVersion,
          noto: contract('deploy-noto'),
          group: group().address,
          hook: contract('deploy-core-hook'),
        };
        const receipt = await paladin.registerInstance(key('register-instance'), registry, ids.registrar, instance.instance_id, registration);
        const entry = await paladin.registryEntry(registry, instance.instance_id);
        if (entry.status !== 'DEPLOYED') throw new Error(`registry shows ${entry.status} after registration`);
        return { reference: key('register-instance'), receipt, verification: { registryStatus: entry.status }, columns: { status: 'DEPLOYED' } };
      },
      activate: async () => {
        const receipt = await paladin.sendToHook(key('activate'), group(), contract('deploy-core-hook'), ids.deployment, 'activate', []);
        const [entry, active] = await Promise.all([
          paladin.registryEntry(registry, instance.instance_id),
          paladin.hookActive(group(), contract('deploy-core-hook')),
        ]);
        if (entry.status !== 'ACTIVE' || !active) throw new Error('hook and registry disagree after activation');
        return { reference: key('activate'), receipt, verification: { registryStatus: entry.status, hookActive: active }, columns: { status: 'ACTIVE' } };
      },
    };

    for (const [position, step] of (Object.keys(stepNames) as Step[]).entries()) {
      const perform = steps[step];
      if (done.has(step)) continue;
      let result: StepResult;
      try {
        result = await perform();
      } catch (err) {
        const failure = `${step}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
        await db.query('UPDATE asset_instance SET failure = $2, updated_at = now() WHERE id = $1', [id, failure]);
        throw err;
      }
      await db.query('BEGIN');
      try {
        const { rows: recorded } = await db.query<StepRow>(
          `INSERT INTO deployment_step (asset_instance_id, step, position, deployment_reference, transaction_id, receipt, contract_address, verification)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
          [
            id,
            step,
            position + 1,
            result.reference,
            result.receipt?.transactionId ?? null,
            result.receipt ? { transactionHash: result.receipt.transactionHash, blockNumber: result.receipt.blockNumber } : null,
            result.receipt?.contractAddress ?? null,
            result.verification,
          ],
        );
        for (const [column, value] of Object.entries(result.columns ?? {})) {
          await db.query(`UPDATE asset_instance SET ${column} = $2, updated_at = now() WHERE id = $1`, [id, value]);
        }
        await db.query('COMMIT');
        done.set(step, recorded[0]!);
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      }
    }
  }

  /** Starts a run in the background; its failure stays on the instance for the next run to clear. */
  function start(id: string) {
    run(id).catch((err: unknown) => log.warn({ errorCategory: err instanceof Problem ? err.type : 'deployment-step-failed' }, 'deployment stopped'));
  }

  return {
    run,
    start,

    /** Resumes every deployment a restart interrupted. */
    async resumeAll() {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM asset_instance WHERE status IN ('APPROVED', 'DEPLOYING', 'DEPLOYED')`);
      for (const { id } of rows) start(id);
    },

    /**
     * Abandons a deployment that never reached the registry, so it stays inactive and unregistered (AC-02.4). The
     * ledger is asked too: a registration whose reply was lost is on the ledger before it is in a step record, and one
     * the node still holds under its idempotency key, not failed, may land after the abandonment.
     */
    async abandon(id: string) {
      const client = await pool.connect();
      try {
        const { rows: lock } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`deployment:${id}`]);
        if (!lock[0]!.ok) throw new Problem(409, 'deployment-running', 'A deployment of this Asset Instance is already running');
        try {
          const { rows } = await client.query<InstanceRow>('SELECT * FROM asset_instance WHERE id = $1', [id]);
          const instance = rows[0];
          if (!instance) throw new Problem(404, 'asset-instance-not-found', 'Asset Instance not found');
          // A registration on the ledger, or one still pending there, may yet make the instance DEPLOYED.
          const registered =
            paladin && registry
              ? (await paladin.registryEntry(registry, instance.instance_id)).status !== 'NONE' ||
                ['pending', 'success'].includes((await paladin.transaction(`asset-instance/${instance.id}/register-instance`))?.status ?? '')
              : false;
          if (!['APPROVED', 'DEPLOYING'].includes(instance.status) || registered) {
            throw new Problem(409, 'not-abandonable', 'Only a deployment not yet registered can be abandoned');
          }
          await client.query(`UPDATE asset_instance SET status = 'ABANDONED', updated_at = now() WHERE id = $1`, [id]);
        } finally {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`deployment:${id}`]);
        }
      } finally {
        client.release();
      }
    },
  };
}

/**
 * The deployment gate (T11-B): nothing is deployed into a hook group once its Asset Instance is registered or its hook
 * is active. The saga's deploy step is the backend's only path into a group, and it passes through here.
 */
export async function assertGroupOpenForDeployment(pool: pg.Pool, paladin: PaladinAdapter, group: HookGroup) {
  const { rows } = await pool.query<{ status: string; hook_address: string | null }>(
    'SELECT status, hook_address FROM asset_instance WHERE lower(group_address) = lower($1)',
    [group.address],
  );
  for (const { status, hook_address } of rows) {
    if (status === 'DEPLOYED' || status === 'ACTIVE' || (hook_address && (await paladin.hookActive(group, hook_address)))) {
      throw new Problem(409, 'group-activated', 'Nothing is deployed into an activated hook group');
    }
  }
}
