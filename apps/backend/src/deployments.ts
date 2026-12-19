// The Asset Instance deployment saga (spec §5.1, ADR-0006) for RD and for every DFABI Series: idempotent and resumable. Each step's result is a
// deployment_step row, so a resumed run skips what is done, and each ledger write carries a Paladin idempotency key
// derived from the instance and the step, so a write whose reply was lost is found again instead of sent twice.
import { keccak256, toUtf8Bytes } from 'ethers';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { readFileSync } from 'node:fs';
import { validateBdt } from './bdt.ts';
import type { BesuAdapter } from './besu.ts';
import { addBusinessDays, versionInEffect, type CalendarVersion } from './business-calendar.ts';
import { ledgerUnitsPerRupiah, type NotoBaseline } from './config.ts';
import { fetchVerified, pinVerified, type IpfsAdapter } from './ipfs.ts';
import { currentLedgerKey, ledgerWrite } from './ledger-writes.ts';
import type { HookGroup, HookKind, LedgerReceipt, PaladinAdapter, RegistryMetadata } from './paladin.ts';
import { Problem } from './problem.ts';
import { contractModules, type ProductConfiguration } from './products.ts';
import { defaultRdPolicy, recordInitialPolicy } from './rd-policy.ts';
import { checkpointInstant } from './record-snapshot.ts';
import { tryLocked } from './db.ts';

/**
 * BI's Signing Identities for RD deployment (spec §2.3). Names in BI's key manager; the keys never leave the node. The
 * notary is the Asset Instance's own (`instanceNotary`).
 */
export const rdSigningIdentities = {
  deployment: 'bi.deployment',
  minter: 'bi.rd.minter',
  conversionRegistrar: 'bi.rd.conversion.registrar',
  redemption: 'bi.rd.redemption',
  policyAdmin: 'bi.policy.admin',
  registrar: 'bi.asset.registrar',
  /** Coupon servicing only: the Payment Authorizations of a Coupon Event (spec §4.3, §5.9). */
  couponServicer: 'bi.coupon.servicer',
  /** The recovery identity: mirror correction only, under maker-checker (spec §2.3, §9.7). */
  recovery: 'bi.recovery',
} as const;

/** BI's Signing Identities for a DFABI Series (spec §2.3); the notary is the Asset Instance's own, the custodian a configured Wallet. */
export const dfabiSigningIdentities = {
  deployment: 'bi.deployment',
  minter: 'bi.dfabi.minter',
  policyAdmin: 'bi.policy.admin',
  registrar: 'bi.asset.registrar',
  /** Coupon servicing only: registers Coupon Events and records Entitlement payments (spec §4.3, §5.9). */
  couponServicer: 'bi.coupon.servicer',
  recovery: 'bi.recovery',
} as const;

/**
 * The dedicated notary Signing Identity of one Asset Instance, RD's or a Series', such as `srbi-001.<instance id>.notary`
 * (spec §2.3): unique per instance, so a replacement never reuses the key of a COMPROMISED instance.
 */
export const instanceNotary = (seriesCode: string, assetInstanceId: string) => `${seriesCode.toLowerCase()}.${assetInstanceId}.notary`;

const contractArtifact = (name: string) =>
  JSON.parse(readFileSync(new URL(`../contracts/${name}.json`, import.meta.url), 'utf8')) as { bytecode: string; deployedBytecode: string };
const coreHookArtifact = contractArtifact('RdCoreHook');
/** Module version on the registry: the contract and its artifact hash, so the binding is traceable (spec §4.2). */
export const coreHookModuleVersion = `RdCoreHook@${keccak256(coreHookArtifact.bytecode)}`;

/** The name people see for each saga step (spec §5.1), RD's and a Series'; the API serves it with each step. */
export const stepNames: Record<string, string> = {
  'pin-terms-manifest': 'Pin the Terms Manifest',
  'verify-terms-documents': 'Verify the BDT document and Terms Manifest',
  'resolve-signing-identities': 'Resolve Signing Identities',
  'create-hook-group': 'Create the hook group',
  'deploy-module': 'Deploy the Contract Module',
  'deploy-core-hook': 'Deploy the core hook',
  'bind-module': 'Bind the Contract Module to the hook',
  'deploy-noto': 'Deploy Noto',
  'verify-noto': 'Verify Noto',
  'bind-noto': 'Bind Noto to the hook',
  'initialize-policy': 'Initialize policy',
  'register-instance': 'Register in AssetRegistry',
  'set-registry-metadata': 'Set the registry metadata',
  activate: 'Activate',
};

/** The name of the step a run stopped at, from the failure it recorded (`<step>: <reason>`). */
export const stoppedAt = (failure: string | null) => (failure ? (stepNames[failure.split(':')[0]!] ?? null) : null);

/** First policy version; on RD it carries the §6.2 default limits (#83). */
const firstPolicyVersion = 1;

/** Ledger scale of every Asset Instance (ADR-0003): 1 raw unit = Rp0.0001. */

const wibMidnight = (date: string) => Date.parse(`${date}T00:00:00+07:00`) / 1000;

/**
 * A bond Series' registry metadata at deployment (spec §2.5, §2.6), in Besu seconds: Maturity at the start of its WIB day
 * and the trading cutoff at the end of the last trading day by the Product's rule, on the Business Calendar version in
 * effect on the Maturity date. The Record Date freeze window is a Product convention, off by default: when the Product
 * enables it, the first coupon's window; the coupon flow moves it to the next coupon once a Coupon Event is approved.
 */
export function bondRegistryMetadata(configuration: ProductConfiguration, maturityDate: string, calendars: readonly CalendarVersion[], firstCouponDate?: string) {
  const calendar = versionInEffect(calendars, maturityDate);
  if (!calendar) throw new Error(`no Business Calendar version is in effect on ${maturityDate}`);
  // SRBI: the business day before Maturity. SBN: the final coupon's Record Date, its Record Date offset before the final
  // coupon, which falls on Maturity (the BDT generator refuses a schedule that does not end there).
  const lastTradingDay =
    configuration.tradingCutoff === 'final-coupon-record-date'
      ? addBusinessDays(calendar, maturityDate, -configuration.recordDateOffsetBusinessDays)
      : addBusinessDays(calendar, maturityDate, -1);
  const metadata: RegistryMetadata = {
    tradingCutoff: wibMidnight(lastTradingDay) + 86_400,
    maturityDate: wibMidnight(maturityDate),
    freezeWindowStart: 0,
    freezeWindowEnd: 0,
    paused: false,
    ...(configuration.recordDateFreezeWindow && firstCouponDate ? couponFreezeWindow(configuration, firstCouponDate, calendars) : {}),
  };
  return { metadata, calendarVersion: calendar.version };
}

/**
 * A coupon's Record Date freeze window (spec §5.9, AssetRegistry), Besu seconds: from its Record Date Checkpoint to the start
 * of the payment date, WIB, on the Business Calendar version in effect on the payment date.
 */
export function couponFreezeWindow(configuration: Pick<ProductConfiguration, 'recordDateOffsetBusinessDays'>, couponDate: string, calendars: readonly CalendarVersion[]) {
  const calendar = versionInEffect(calendars, couponDate);
  if (!calendar) throw new Error(`no Business Calendar version is in effect on ${couponDate}`);
  return { freezeWindowStart: checkpointInstant(addBusinessDays(calendar, couponDate, -configuration.recordDateOffsetBusinessDays)), freezeWindowEnd: wibMidnight(couponDate) };
}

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
  series_id: string | null;
  terms_version: number | null;
}

/** The approved terms version a Series' instance is bound to, with its pinned documents and its Product. */
interface BondTerms {
  terms: { name: string; tokenSymbol: string; denomination: string; maturityDate: string; firstCouponDate?: string };
  bdt_cid: string;
  terms_manifest_cid: string;
  contract_module: keyof typeof contractModules;
  configuration: ProductConfiguration;
}

interface StepRow {
  step: string;
  deployment_reference: string;
  transaction_id: string | null;
  receipt: { transactionHash: string; blockNumber: number } | null;
  contract_address: string | null;
  verification: Record<string, unknown>;
}

const stepKey = (id: string, step: string) => `asset-instance/${id}/${step}`;

/** What a step hands back: its reference, its ledger receipt if it wrote, what it verified, and the instance columns it fills. */
interface StepResult {
  reference: string;
  receipt?: LedgerReceipt;
  verification: Record<string, unknown>;
  columns?: Partial<Record<'terms_manifest_cid' | 'group_address' | 'module_address' | 'hook_address' | 'noto_address' | 'status', string>>;
}

export interface DeploymentsOptions {
  pool: pg.Pool;
  paladin?: PaladinAdapter;
  besu?: BesuAdapter;
  ipfs?: IpfsAdapter;
  registry?: string;
  /** The public settlement guard every DFABI hook calls; a Series does not deploy without it. */
  guard?: string;
  /** The lease guard every core hook calls before a new operation (spec §9.6); nothing deploys without it. */
  leaseGuard?: string;
  /** BI's custodian Wallet's Signing Identity: the only Wallet a DFABI mint reaches. */
  custodian: string;
  /** The configured `CHAIN_ID` (spec §2.8): a coupon-bearing module hashes its commitments with it. */
  chainId: number;
  /** BI's Treasury Wallet's Signing Identity: the RD core hook lets its locks pay out only under a payment authorization. */
  treasury: string;
  /** The Business Calendar versions BI holds (calendar.ts `heldVersions`), passed in so this module stays off the messaging import graph. */
  calendars: () => Promise<CalendarVersion[]>;
  /** The approved Noto implementation every new Noto is verified against (spec §3.6, §5.1 step 8); nothing deploys without it. */
  notoBaseline?: NotoBaseline;
  log: FastifyBaseLogger;
}

export type Deployments = ReturnType<typeof deployments>;

export function deployments({ pool, paladin, besu, ipfs, registry, notoBaseline, guard, leaseGuard, custodian, chainId, treasury, calendars, log }: DeploymentsOptions) {
  /** Runs the saga on one instance until it is ACTIVE; resumes from the first step without a record. */
  const running = (): never => {
    throw new Problem(409, 'deployment-running', 'A deployment of this Asset Instance is already running');
  };

  async function run(id: string): Promise<void> {
    if (!paladin || !besu || !ipfs || !registry || !notoBaseline || !leaseGuard) {
      throw new Problem(409, 'deployment-unconfigured', 'Deployment needs Paladin, Besu, IPFS, an AssetRegistry, the lease guard and the approved Noto baseline');
    }
    // One run per instance at a time, across every backend replica.
    await tryLocked(pool, `deployment:${id}`, (client) => runLocked(client, id, { paladin, besu, ipfs, registry, notoBaseline }), running);
  }

  async function runLocked(db: pg.PoolClient, id: string, { paladin, besu, ipfs, registry, notoBaseline }: Required<Pick<DeploymentsOptions, 'paladin' | 'besu' | 'ipfs' | 'registry' | 'notoBaseline'>>) {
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
    const keys = new Map<string, string>();
    /** The idempotency key of a step's current try. */
    const key = (step: string) => keys.get(step)!;
    const group = (): HookGroup => ({ id: done.get('create-hook-group')!.verification.groupId as string, address: contract('create-hook-group') });
    const contract = (step: string) => done.get(step)!.contract_address!;

    const bond = instance.series_id ? await bondTerms(db, instance.series_id, instance.terms_version!) : undefined;
    const kind: HookKind = bond ? 'dfabi' : 'rd';
    const notary = instanceNotary(instance.series_code, instance.id);
    const { deployment, policyAdmin, registrar } = rdSigningIdentities;
    const token = bond ? { name: bond.terms.name, symbol: bond.terms.tokenSymbol } : { name: instance.terms.tokenName, symbol: instance.terms.symbol };
    const signingIdentities = bond ? { notary, ...dfabiSigningIdentities, custodian } : { notary, ...rdSigningIdentities, treasury };
    type Step = [string, () => Promise<StepResult>];

    const resolveSigningIdentities: Step = [
      'resolve-signing-identities',
      async () => {
        const names = Object.values(signingIdentities);
        const resolved = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await paladin.resolveSigningIdentity(name)])));
        if (new Set(Object.values(resolved)).size !== names.length) throw new Error('two Signing Identities share an address');
        return { reference: notary, verification: { addresses: resolved } };
      },
    ];
    const createHookGroup: Step = [
      'create-hook-group',
      async () => {
        const created = await paladin.createHookGroup(key('create-hook-group'), notary);
        return {
          reference: key('create-hook-group'),
          receipt: created.receipt,
          verification: { groupId: created.id, members: [notary], externalCallsEnabled: true },
          columns: { group_address: created.address },
        };
      },
    ];
    const deployNoto: Step = [
      'deploy-noto',
      async () => {
        const receipt = await paladin.deployNoto(key('deploy-noto'), { deployer: deployment, notary, ...token, group: group(), hook: contract('deploy-core-hook') });
        return { reference: key('deploy-noto'), receipt, verification: { notaryMode: 'hooks' }, columns: { noto_address: receipt.contractAddress! } };
      },
    ];
    const verifyNoto: Step = [
      'verify-noto',
      async () => {
        const noto = await paladin.inspectNoto(contract('deploy-noto'));
        const expected = { ...token, notary: group().address.toLowerCase() };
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
    ];
    const bindNoto: Step = [
      'bind-noto',
      async () => ({
        reference: key('bind-noto'),
        receipt: await paladin.sendToHook(key('bind-noto'), group(), contract('deploy-core-hook'), deployment, 'bindNoto', [contract('deploy-noto')]),
        verification: { noto: contract('deploy-noto') },
      }),
    ];
    const initializePolicy: Step = [
      'initialize-policy',
      async () => {
        if (kind === 'dfabi') {
          const receipt = await paladin.sendToHook(key('initialize-policy'), group(), contract('deploy-core-hook'), policyAdmin, 'initializePolicy', [firstPolicyVersion]);
          return { reference: key('initialize-policy'), receipt, verification: { policyVersion: firstPolicyVersion } };
        }
        const { limits } = defaultRdPolicy;
        const receipt = await paladin.sendToHook(key('initialize-policy'), group(), contract('deploy-core-hook'), policyAdmin, 'initializePolicy', [firstPolicyVersion, limits]);
        await recordInitialPolicy(pool, instance.instance_id, firstPolicyVersion, receipt.transactionHash);
        return { reference: key('initialize-policy'), receipt, verification: { policyVersion: firstPolicyVersion, limits } };
      },
    ];
    const registerInstance: Step = [
      'register-instance',
      async () => {
        const registration = {
          seriesCode: instance.series_code,
          termsVersion: bond ? String(instance.terms_version) : '1',
          termsManifestCid: done.get(bond ? 'verify-terms-documents' : 'pin-terms-manifest')!.deployment_reference,
          moduleVersion: bond ? bond.contract_module : coreHookModuleVersion,
          noto: contract('deploy-noto'),
          group: group().address,
          hook: contract('deploy-core-hook'),
        };
        const receipt = await paladin.registerInstance(key('register-instance'), registry, registrar, instance.instance_id, registration);
        const entry = await paladin.registryEntry(registry, instance.instance_id);
        if (entry.status !== 'DEPLOYED') throw new Error(`registry shows ${entry.status} after registration`);
        return { reference: key('register-instance'), receipt, verification: { registryStatus: entry.status }, columns: { status: 'DEPLOYED' } };
      },
    ];
    const activate: Step = [
      'activate',
      async () => {
        const receipt = await paladin.sendToHook(key('activate'), group(), contract('deploy-core-hook'), deployment, 'activate', []);
        const [entry, active] = await Promise.all([
          paladin.registryEntry(registry, instance.instance_id),
          paladin.hookActive(group(), contract('deploy-core-hook'), kind),
        ]);
        if (entry.status !== 'ACTIVE' || !active) throw new Error('hook and registry disagree after activation');
        return { reference: key('activate'), receipt, verification: { registryStatus: entry.status, hookActive: active }, columns: { status: 'ACTIVE' } };
      },
    ];

    const rdSteps = (): Step[] => [
      [
        'pin-terms-manifest',
        async () => {
          // Before any contract: the manifest is pinned and its CID verified against the bytes (spec §5.1 step 3).
          const cid = await pinVerified(ipfs, termsManifest(instance.series_code, instance.terms));
          return { reference: cid, verification: { cid, verifiedAgainstDocument: true }, columns: { terms_manifest_cid: cid } };
        },
      ],
      resolveSigningIdentities,
      createHookGroup,
      [
        'deploy-core-hook',
        async () => {
          await assertGroupOpenForDeployment(pool, paladin, group());
          const receipt = await paladin.deployCoreHook(key('deploy-core-hook'), group(), {
            deployer: deployment,
            notary,
            minter: rdSigningIdentities.minter,
            conversionRegistrar: rdSigningIdentities.conversionRegistrar,
            policyAdmin,
            redemptionDelegate: rdSigningIdentities.redemption,
            couponServicer: rdSigningIdentities.couponServicer,
            recovery: rdSigningIdentities.recovery,
            treasury,
            registry,
            leaseGuard: leaseGuard!,
            instanceId: instance.instance_id,
            chainId,
          });
          return {
            reference: key('deploy-core-hook'),
            receipt,
            verification: { moduleVersion: coreHookModuleVersion, active: false },
            columns: { hook_address: receipt.contractAddress! },
          };
        },
      ],
      deployNoto,
      verifyNoto,
      bindNoto,
      initializePolicy,
      registerInstance,
      activate,
    ];

    const bondSteps = (b: BondTerms): Step[] => {
      const module = contractModules[b.contract_module];
      return [
        [
          'verify-terms-documents',
          async () => {
            // Before any contract (spec §5.1 step 3): the documents pinned at approval are fetched and checked against
            // their CIDs, the manifest against the BDT CID and terms version, the BDT against the XSDs; and the registry
            // metadata is fixed from the terms, so a Series the saga cannot describe stops here.
            if (!guard) throw new Error('no settlement guard is configured');
            const manifest = JSON.parse(new TextDecoder().decode(await fetchVerified(ipfs, b.terms_manifest_cid))) as Record<string, unknown>;
            const expected = { seriesCode: instance.series_code, termsVersion: String(instance.terms_version), bdtCid: b.bdt_cid };
            for (const [field, value] of Object.entries(expected)) {
              if (manifest[field] !== value) throw new Error(`the Terms Manifest holds another ${field}`);
            }
            const problems = await validateBdt(new TextDecoder().decode(await fetchVerified(ipfs, b.bdt_cid)));
            if (problems.length) throw new Error(`the BDT document fails validation: ${problems.join('; ')}`);
            const { metadata, calendarVersion } = bondRegistryMetadata(b.configuration, b.terms.maturityDate, await calendars(), b.terms.firstCouponDate);
            return {
              reference: b.terms_manifest_cid,
              verification: { termsManifestCid: b.terms_manifest_cid, bdtCid: b.bdt_cid, verifiedAgainstDocuments: true, metadata, calendarVersion },
              columns: { terms_manifest_cid: b.terms_manifest_cid },
            };
          },
        ],
        resolveSigningIdentities,
        createHookGroup,
        [
          'deploy-module',
          async () => {
            await assertGroupOpenForDeployment(pool, paladin, group());
            const receipt = await paladin.deployModule(key('deploy-module'), group(), deployment, module.artifact, chainId);
            return { reference: key('deploy-module'), receipt, verification: { moduleVersion: b.contract_module }, columns: { module_address: receipt.contractAddress! } };
          },
        ],
        [
          'deploy-core-hook',
          async () => {
            await assertGroupOpenForDeployment(pool, paladin, group());
            const receipt = await paladin.deployDfabiHook(key('deploy-core-hook'), group(), {
              deployer: deployment,
              notary,
              minter: dfabiSigningIdentities.minter,
              custodian,
              policyAdmin,
              couponServicer: dfabiSigningIdentities.couponServicer,
              recovery: dfabiSigningIdentities.recovery,
              registry,
              guard: guard!,
              leaseGuard: leaseGuard!,
              instanceId: instance.instance_id,
              module: contract('deploy-module'),
              denomination: (BigInt(b.terms.denomination) * ledgerUnitsPerRupiah).toString(),
            });
            // The module is traceable by version and artifact hash (spec §4.2): the hook reads both from the module it holds.
            const bound = await paladin.hookModule(group(), receipt.contractAddress!);
            const codehash = keccak256(contractArtifact(module.artifact).deployedBytecode);
            if (bound.version !== b.contract_module || bound.codehash.toLowerCase() !== codehash) {
              throw new Error('the hook holds another Contract Module than the approved version');
            }
            return {
              reference: key('deploy-core-hook'),
              receipt,
              verification: { moduleVersion: bound.version, moduleCodehash: codehash, moduleCodehashVerified: true, active: false },
              columns: { hook_address: receipt.contractAddress! },
            };
          },
        ],
        [
          'bind-module',
          async () => ({
            reference: key('bind-module'),
            receipt: await paladin.sendToHook(key('bind-module'), group(), contract('deploy-module'), deployment, 'bindHook', [contract('deploy-core-hook')]),
            verification: { hook: contract('deploy-core-hook') },
          }),
        ],
        deployNoto,
        verifyNoto,
        bindNoto,
        initializePolicy,
        registerInstance,
        [
          'set-registry-metadata',
          async () => {
            const { metadata } = done.get('verify-terms-documents')!.verification as { metadata: RegistryMetadata };
            const receipt = await paladin.updateRegistryMetadata(key('set-registry-metadata'), registry, registrar, instance.instance_id, metadata);
            const entry = await paladin.registryEntry(registry, instance.instance_id);
            // Field by field: the recorded metadata comes back from jsonb, which does not keep key order.
            const fields = Object.keys(metadata) as (keyof RegistryMetadata)[];
            if (fields.some((field) => entry.metadata[field] !== metadata[field])) throw new Error('the registry holds other metadata than the terms give');
            return { reference: key('set-registry-metadata'), receipt, verification: { metadata: entry.metadata } };
          },
        ],
        activate,
      ];
    };

    const steps = bond ? bondSteps(bond) : rdSteps();

    for (const [position, [step, perform]] of steps.entries()) {
      if (done.has(step)) continue;
      let result: StepResult;
      try {
        result = await ledgerWrite(pool, stepKey(instance.id, step), (k) => {
          keys.set(step, k);
          return perform();
        });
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
      await tryLocked(
        pool,
        `deployment:${id}`,
        async (client) => {
          const { rows } = await client.query<InstanceRow>('SELECT * FROM asset_instance WHERE id = $1', [id]);
          const instance = rows[0];
          if (!instance) throw new Problem(404, 'asset-instance-not-found', 'Asset Instance not found');
          // A registration on the ledger, or one still pending there, may yet make the instance DEPLOYED.
          const registered =
            paladin && registry
              ? (await paladin.registryEntry(registry, instance.instance_id)).status !== 'NONE' ||
                ['pending', 'success'].includes((await paladin.transaction(await currentLedgerKey(pool, stepKey(instance.id, 'register-instance'))))?.status ?? '')
              : false;
          if (!['APPROVED', 'DEPLOYING'].includes(instance.status) || registered) {
            throw new Problem(409, 'not-abandonable', 'Only a deployment not yet registered can be abandoned');
          }
          await client.query(`UPDATE asset_instance SET status = 'ABANDONED', updated_at = now() WHERE id = $1`, [id]);
        },
        running,
      );
    },
  };
}

/**
 * BI's active RD Asset Instance, as its deployment saga recorded it. `orCompromised`: also a COMPROMISED one, for the work
 * a COMPROMISED instance keeps open (spec §5.11): cancel, recovery, the credit of a final burn, void, reversal, and
 * reconciliation of its canonical supply.
 */
export async function rdInstance(db: pg.Pool | pg.PoolClient, { orCompromised = false } = {}) {
  const { rows } = await db.query<{ instance_id: string; status: string; group_id: string; group_address: string; hook_address: string; noto_address: string; noto_block: string }>(
    `SELECT a.instance_id, a.status, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address, n.receipt->>'blockNumber' AS noto_block
       FROM asset_instance a
       JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
       JOIN deployment_step n ON n.asset_instance_id = a.id AND n.step = 'deploy-noto'
      WHERE a.series_code = 'RD' AND (a.status = 'ACTIVE' OR ($1 AND a.status = 'COMPROMISED'))`,
    [orCompromised],
  );
  const r = rows[0];
  return (
    r && {
      instanceId: r.instance_id,
      group: { id: r.group_id, address: r.group_address } satisfies HookGroup,
      hook: r.hook_address,
      noto: r.noto_address,
      notoBlock: Number(r.noto_block),
      compromised: r.status === 'COMPROMISED',
    }
  );
}

/** The approved terms version a Series' Asset Instance is bound to, with its pinned documents and its Product. */
async function bondTerms(db: pg.PoolClient, seriesId: string, version: number): Promise<BondTerms> {
  const { rows } = await db.query<BondTerms>(
    `SELECT t.terms, t.bdt_cid, t.terms_manifest_cid, p.contract_module, p.configuration
       FROM series_terms t JOIN series s ON s.id = t.series_id JOIN product p ON p.id = s.product_id
      WHERE t.series_id = $1 AND t.version = $2 AND t.status = 'APPROVED'`,
    [seriesId, version],
  );
  if (!rows[0]) throw new Error(`terms version ${version} of the Series is not approved`);
  return rows[0];
}

/**
 * The deployment gate (T11-B): nothing is deployed into a hook group once its Asset Instance is registered or its hook
 * is active. The saga's deploy step is the backend's only path into a group, and it passes through here.
 */
export async function assertGroupOpenForDeployment(pool: pg.Pool, paladin: PaladinAdapter, group: HookGroup) {
  const { rows } = await pool.query<{ status: string; hook_address: string | null; series_id: string | null }>(
    'SELECT status, hook_address, series_id FROM asset_instance WHERE lower(group_address) = lower($1)',
    [group.address],
  );
  for (const { status, hook_address, series_id } of rows) {
    if (status === 'DEPLOYED' || status === 'ACTIVE' || (hook_address && (await paladin.hookActive(group, hook_address, series_id ? 'dfabi' : 'rd')))) {
      throw new Problem(409, 'group-activated', 'Nothing is deployed into an activated hook group');
    }
  }
}
