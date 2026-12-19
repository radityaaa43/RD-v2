import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { assetInstanceRoutes } from './asset-instances.ts';
import { auctionRoutes } from './auctions.ts';
import type { BesuAdapter } from './besu.ts';
import { auditRoutes } from './audit.ts';
import { registerAuth } from './auth.ts';
import { calendarChangeRoutes, calendarVersionRoutes, heldVersions } from './calendar.ts';
import { modulesFor, type Config } from './config.ts';
import { conversionRoutes, issuances } from './conversions.ts';
import { deployments as createDeployments } from './deployments.ts';
import { integrityMonitor } from './integrity.ts';
import type { IpfsAdapter } from './ipfs.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { registerProblemHandlers } from './problem.ts';
import { instructionRoutes } from './instructions.ts';
import { outboxRoutes } from './messaging.ts';
import type { MockDetpAdapter } from './mock-detp.ts';
import { rtgsRoutes, type MockRtgsAdapter } from './mock-rtgs.ts';
import { primaryAwardRoutes, primaryAwards } from './primary-awards.ts';
import { couponEventRoutes, couponEventScheduler } from './coupon-events.ts';
import { couponPayments } from './coupon-payments.ts';
import { defaultConversionTimeLimitMs } from './conversions.ts';
import { dfabiPolicy, dfabiPolicyRoutes } from './dfabi-policy.ts';
import { maturityRedemptionRoutes, maturityRedemptions } from './maturity-redemptions.ts';
import { productRoutes } from './products.ts';
import { pollLoop } from './poll.ts';
import { applyRdPolicy, rdPolicyRoutes } from './rd-policy.ts';
import { mirrorCorrectionRoutes, mirrorCorrections } from './mirror-corrections.ts';
import { reconciliation, reconciliationRoutes, type Trigger } from './reconciliation.ts';
import { redemptionRoutes, redemptions } from './redemptions.ts';
import { recoveryEngine } from './recovery.ts';
import { manualRecoveries, recoveryConsoleRoutes } from './recovery-console.ts';
import { startupBarrier, startupBarrierRoutes } from './startup-barrier.ts';
import { supervisionRoutes } from './supervision.ts';
import { registryListener, registryRoutes } from './registry.ts';
import { secondaryTradeRoutes, secondaryTrades } from './secondary-trades.ts';
import { seriesRoutes } from './series.ts';
import { trancheRoutes } from './tranches.ts';
import { inventoryBurnRoutes } from './inventory-burns.ts';
import { proceedsSweepRoutes, proceedsSweeps } from './proceeds-sweeps.ts';
import { retirementRoutes, retirements } from './retirements.ts';
import { transferRoutes, transfers } from './transfers.ts';
import { userRoutes } from './users.ts';

export interface AppOptions {
  config: Config;
  pool: pg.Pool;
  /** This Organization's own Paladin node; absent, nothing reaches the ledger. */
  paladin?: PaladinAdapter;
  /** This Organization's own Besu node; absent, no implementation integrity check runs. */
  besu?: BesuAdapter;
  /** This Organization's own node of the private IPFS swarm. */
  ipfs?: IpfsAdapter;
  /** BI's only way to Mock RTGS; absent on a bank backend. */
  mockRtgs?: MockRtgsAdapter;
  /** BI's only way to Mock D-ETP; absent on a bank backend. */
  mockDetp?: MockDetpAdapter;
  /** Where log lines go; stdout when absent. */
  logStream?: { write(line: string): void };
  /** The other Organizations this backend exchanges Business Messages with; absent when it exchanges none. */
  peers?: PeerDirectory;
  /** The clock business dates are taken from; the system clock when absent. */
  now?: () => Date;
  /**
   * The Record Date Checkpoint instant, Besu seconds: 00:00:00 WIB on the day after the Record Date when absent. Only S3
   * sets it, to a recent instant, because the devnet's Besu clock is today's and a Record Date is not.
   */
  recordDateCheckpoint?: (recordDate: string) => number;
}

/** Logger options of every listener of this backend. */
export const loggerOptions = (level: string, stream?: AppOptions['logStream']) => ({
  level,
  stream,
  // Allow-list only (spec §7.7): never the raw URL, headers, body or error message, which can carry forbidden data.
  serializers: {
    req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions.url ?? 'unmatched' }),
    err: (err: FastifyError) => ({ type: err.code ?? err.name, message: '[redacted]', stack: '[redacted]' }),
  },
});

export async function buildApp({ config, pool, paladin, besu, ipfs, mockRtgs, mockDetp, peers, logStream, now = () => new Date(), recordDateCheckpoint }: AppOptions) {
  const app = Fastify({
    logger: loggerOptions(config.logLevel, logStream),
    genReqId: () => randomUUID(),
    // Unknown fields are refused, not silently dropped: a request cannot carry a field the API does not define.
    ajv: { customOptions: { removeAdditional: false } },
  });
  registerProblemHandlers(app);
  await app.register(swagger, {
    openapi: { openapi: '3.1.0', info: { title: 'RD-v2 Organization backend', version: '1' } },
    // Shared schemas appear in components under their $id, such as Problem.
    refResolver: { buildLocalReference: (json, _baseUri, _fragment, i) => (json.$id as string) || `def-${i}` },
  });

  await registerAuth(app, pool, modulesFor(config.organization.role));

  app.get('/v1/openapi.json', { config: { access: 'public' }, schema: { hide: true } }, async () => app.swagger());

  app.get(
    '/v1/organization',
    {
      config: { access: 'public' },
      schema: {
        summary: 'This Organization: identity, role and enabled modules, all from configuration',
        response: {
          200: {
            type: 'object',
            required: ['id', 'name', 'role', 'modules'],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              role: { type: 'string', enum: ['bi', 'bank'] },
              modules: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    async () => {
      const { id, name, role } = config.organization;
      return { id, name, role, modules: modulesFor(role) };
    },
  );
  app.get(
    '/v1/organizations',
    {
      config: { access: 'signed-in' },
      schema: {
        summary: 'This Organization and every peer Organization of the approved configuration (peer directory), with the names people see',
        response: {
          200: { type: 'array', items: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'string' }, name: { type: 'string' } } } },
        },
      },
    },
    async () => [
      { id: config.organization.id, name: config.organization.name },
      ...(peers?.organizationIds() ?? []).map((id) => ({ id, name: peers!.get(id)!.name })),
    ],
  );
  app.register(productRoutes, { pool });
  // The BDT's DLT platform identifier is taken from the network configuration (spec §2.5): the QBFT chain's CHAIN_ID.
  app.register(seriesRoutes, { pool, ipfs, dltPlatformIdentifier: `besu-qbft:${config.chainId}` });
  app.register(userRoutes, { pool, role: config.organization.role });
  app.register(instructionRoutes, { pool, organization: config.organization, chainId: config.chainId, peers, ipfs, now });
  app.register(auditRoutes, { pool });
  app.register(outboxRoutes, { pool });
  app.register(registryRoutes, { pool, ipfs });
  if (paladin && config.assetRegistryAddress) {
    const listener = registryListener({ pool, paladin, ipfs, registry: config.assetRegistryAddress, pollMs: config.registryPollMs ?? 5000, log: app.log });
    app.addHook('onReady', async () => listener.start());
    app.addHook('onClose', async () => listener.stop());
  }
  if (besu) {
    const registry = config.assetRegistryAddress;
    const bi = config.organization.role === 'bi' && paladin && registry ? { paladin, registry, peers } : undefined;
    const monitor = integrityMonitor({ pool, besu, pollMs: config.integrityPollMs ?? 15_000, log: app.log, bi, baseline: config.notoBaseline });
    app.addHook('onReady', async () => monitor.start());
    app.addHook('onClose', async () => monitor.stop());
  }
  // BI's startup barrier and lease (spec §9.6); its RD reconciliation run is wired below.
  let reconcile: (() => Promise<boolean>) | undefined;
  /** A run now, wired with the reconciler below: before every Checkpoint (spec §9.5) and after a mirror correction (§9.7). */
  let reconcileNow: ((trigger: Trigger) => Promise<{ runId: string | null }>) | undefined;
  const barrier =
    config.organization.role === 'bi' && paladin && config.leaseGuardAddress
      ? startupBarrier({
          pool,
          paladin,
          leaseGuard: config.leaseGuardAddress,
          pollMs: config.ledgerPollMs ?? 2000,
          renewMs: config.leaseRenewMs,
          validMs: config.leaseValidMs,
          reconcile: () => reconcile?.() ?? Promise.resolve(false), // no reconciler is never clean
          log: app.log,
        })
      : undefined;
  if (config.organization.role === 'bi') app.register(startupBarrierRoutes, { pool, barrier });
  if (barrier) {
    app.addHook('onReady', async () => barrier.start());
    app.addHook('onClose', async () => barrier.stop());
  }
  // One Recovery Engine per Organization (spec §9.2): every flow's Settlement Attempts, each through its own handler.
  const engine = recoveryEngine({ pool, paladin, barrier, pollMs: config.ledgerPollMs ?? 2000, recoveryGracePeriodMs: config.recoveryGracePeriodMs, now, log: app.log });
  app.addHook('onReady', async () => engine.start());
  app.addHook('onClose', async () => engine.stop());
  // The Recovery Console (spec §9.8): its approved recoveries run on this Organization's engine.
  app.register(recoveryConsoleRoutes, { pool, engine, organization: config.organization, canInspect: !!paladin });
  if (paladin) engine.register(manualRecoveries({ pool, engine, log: app.log }));
  if (config.organization.role === 'bi') {
    const custodian = config.organization.wallets.find((w) => w.function === 'custodian')!.signingIdentity;
    const treasury = config.organization.wallets.find((w) => w.function === 'rd.treasury')!.signingIdentity;
    const deployments = createDeployments({
      pool,
      paladin,
      besu,
      ipfs,
      registry: config.assetRegistryAddress,
      notoBaseline: config.notoBaseline,
      guard: config.settlementGuardAddress,
      leaseGuard: config.leaseGuardAddress,
      custodian,
      chainId: config.chainId,
      treasury,
      calendars: () => heldVersions(pool),
      log: app.log,
    });
    app.register(assetInstanceRoutes, { pool, deployments });
    app.register(rdPolicyRoutes, { pool });
    if (paladin) {
      // An approved rd.policy.change, or one whose reply was lost, reaches the hook; retried until it lands or is refused.
      let stopPolicy: (() => void) | undefined;
      app.addHook('onReady', async () => {
        stopPolicy = pollLoop(() => applyRdPolicy(pool, paladin), config.ledgerPollMs ?? 2000, () => app.log.warn({ errorCategory: 'rd-policy-not-applied' }, 'An RD policy change did not reach the hook; it is retried'));
      });
      app.addHook('onClose', async () => stopPolicy?.());
    }
    app.register(trancheRoutes, { pool, paladin, mockDetp });
    app.register(inventoryBurnRoutes, { pool, paladin, custodian: config.organization.wallets.find((w) => w.function === 'custodian')!.signingIdentity });
    // Primary Award proceeds sweep (spec §5.11): per Tranche, from the Treasury Wallet to the issuer.
    app.register(proceedsSweepRoutes, { pool, paladin, custodian, treasury, chainId: config.chainId });
    engine.register(proceedsSweeps({ pool, paladin, mockRtgs, treasury, barrier, log: app.log }));
    // A restart interrupts deployments; they resume from their last recorded step.
    app.addHook('onReady', () => deployments.resumeAll());
    const issuing = issuances({ pool, engine, paladin, mockRtgs, pollMs: config.ledgerPollMs ?? 2000, timeLimitMs: config.conversionSettlementLimitMs, now, log: app.log });
    app.addHook('onReady', async () => issuing.start());
    app.addHook('onClose', async () => issuing.stop());
    // Coupon funding and Coupon Payments (spec §5.9 steps 6, 7 and 9); issuing's listener indexes the RD Noto events they wait on.
    const couponPaying = couponPayments({
      pool,
      engine,
      paladin,
      mockRtgs,
      chainId: config.chainId,
      registry: config.assetRegistryAddress,
      timeLimitMs: config.conversionSettlementLimitMs ?? defaultConversionTimeLimitMs,
      now,
      log: app.log,
    });
    app.addHook('onReady', async () => couponPaying.start());
    // The Coupon Event scheduler: snapshot and registration from approved terms, with no human step (spec §5.9).
    const couponScheduler = couponEventScheduler({
      pool,
      paladin,
      besu,
      peers,
      chainId: config.chainId,
      custodian,
      checkpointOf: recordDateCheckpoint,
      reconcile: async () => reconcileNow?.('CHECKPOINT'),
      now,
      log: app.log,
    });
    app.addHook('onReady', async () => engine.register({ operationType: 'coupon-event', run: () => couponScheduler.run() }));
    app.register(reconciliationRoutes, { pool });
    const reconciling = reconciliation({
      pool,
      paladin,
      mockRtgs,
      organizationId: config.organization.id,
      intervalMs: config.reconciliationIntervalMs ?? 5 * 60_000,
      settlementLimitMs: config.conversionSettlementLimitMs ?? 15 * 60_000,
      pollMs: config.ledgerPollMs ?? 2000,
      custodian: config.organization.wallets.find((w) => w.function === 'custodian')?.signingIdentity,
      now,
      log: app.log,
    });
    reconcile = async () => (await reconciling.reconcile()).clean;
    reconcileNow = (trigger) => reconciling.reconcile(trigger);
    app.register(mirrorCorrectionRoutes, { pool, paladin });
    const correcting = mirrorCorrections({ pool, engine, paladin, reconcile: (trigger) => reconcileNow!(trigger), log: app.log });
    app.addHook('onReady', async () => correcting.start());
    // Retirement (spec §5.11): conditions, maker-checker and the Issuer's approval for SBN, then the hook and the registry.
    app.register(retirementRoutes, { pool, paladin, registry: config.assetRegistryAddress, custodian });
    engine.register(retirements({ pool, paladin, registry: config.assetRegistryAddress, custodian, reconcile: (trigger) => reconcileNow!(trigger), log: app.log }));
    // Also on every start: a restart is reconciled before the first interval (spec §9.5).
    app.addHook('onReady', async () => reconciling.start());
    app.addHook('onClose', async () => reconciling.stop());
  }
  if (config.organization.role === 'bank') {
    const paying = transfers({ pool, engine, paladin, organization: config.organization, pollMs: config.ledgerPollMs ?? 2000, log: app.log });
    app.addHook('onReady', async () => paying.start());
    app.addHook('onClose', async () => paying.stop());
    // The bank's own reconciler (D4, spec §9.5 items 3 and 5): its trades and Settlement Attempts against its node.
    app.register(reconciliationRoutes, { pool, role: 'bank' });
    const reconciling = reconciliation({
      pool,
      paladin,
      organizationId: config.organization.id,
      intervalMs: config.reconciliationIntervalMs ?? 5 * 60_000,
      settlementLimitMs: config.conversionSettlementLimitMs ?? 15 * 60_000,
      pollMs: config.ledgerPollMs ?? 2000,
      now,
      log: app.log,
    });
    app.addHook('onReady', async () => reconciling.start());
    app.addHook('onClose', async () => reconciling.stop());
  }
  app.register(transferRoutes, { pool, organization: config.organization });
  // RD Redemption on both sides (spec §5.4): the bank burn-locks and delegates, BI burns and credits.
  const redeeming = redemptions({ pool, engine, organization: config.organization, paladin, mockRtgs, pollMs: config.ledgerPollMs ?? 2000, timeLimitMs: config.conversionSettlementLimitMs, now, log: app.log });
  app.addHook('onReady', async () => redeeming.start());
  app.addHook('onClose', async () => redeeming.stop());
  app.register(redemptionRoutes, { pool, organization: config.organization });
  app.register(conversionRoutes, { pool, paladin, organization: config.organization });
  app.register(rtgsRoutes, { mockRtgs });
  app.register(auctionRoutes, { pool, organization: config.organization, mockDetp, peers });
  // Primary Award settlement on both sides (spec §5.6): BI mints and creates the atom, the winning bank verifies and delegates.
  const awarding = primaryAwards({
    pool,
    engine,
    organization: config.organization,
    chainId: config.chainId,
    paladin,
    besu,
    mockDetp,
    factory: config.atomFactoryAddress,
    guard: config.settlementGuardAddress,
    atomDeadlineMs: config.atomDeadlineMs,
    now,
    barrier,
    log: app.log,
  });
  app.addHook('onReady', async () => awarding.start());
  app.register(primaryAwardRoutes, { pool, paladin, organization: config.organization });
  // Secondary FoP and DvP (spec §5.7, §5.8): agreed bank to bank, the seller transfers or creates the atom; BI only sees
  // what reaches the ledger, and changes DFABI market status and DvP eligibility through its Policy Administrator.
  if (config.organization.role === 'bank') {
    const trading = secondaryTrades({
      pool,
      engine,
      organization: config.organization,
      chainId: config.chainId,
      paladin,
      besu,
      factory: config.atomFactoryAddress,
      guard: config.settlementGuardAddress,
      now,
      log: app.log,
    });
    app.addHook('onReady', async () => trading.start());
  }
  if (config.organization.role === 'bi') {
    const policing = dfabiPolicy({ pool, engine, paladin, log: app.log });
    app.addHook('onReady', async () => policing.start());
    app.register(dfabiPolicyRoutes, { pool });
  }
  app.register(secondaryTradeRoutes, { pool, organization: config.organization, now });
  // Coupon Events (spec §5.9): BI's scheduler takes, registers and pays them (below); each bank reads its own.
  app.register(couponEventRoutes, { pool, checkpointOf: recordDateCheckpoint });
  // Maturity and Redemption (spec §5.10): BI funds each Redemption Event once and pays each holder by atom from Maturity.
  const redeemingAtMaturity = maturityRedemptions({
    pool,
    engine,
    organization: config.organization,
    chainId: config.chainId,
    paladin,
    besu,
    mockRtgs,
    factory: config.atomFactoryAddress,
    guard: config.settlementGuardAddress,
    registry: config.assetRegistryAddress,
    atomDeadlineMs: config.atomDeadlineMs,
    now,
    barrier,
    log: app.log,
  });
  app.addHook('onReady', async () => redeemingAtMaturity.start());
  app.register(maturityRedemptionRoutes, {
    pool,
    organization: config.organization,
    paladin,
    besu,
    peers,
    registry: config.assetRegistryAddress,
    custodian: config.organization.wallets.find((w) => w.function === 'custodian')?.signingIdentity,
  });
  app.register(supervisionRoutes, { pool, paladin, organization: config.organization, peers });
  app.register(calendarChangeRoutes, { pool, now, peers });
  app.register(calendarVersionRoutes, {
    pool,
    now,
    access: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'],
  });

  app.get(
    '/v1/wallets',
    {
      config: { access: 'signed-in' },
      schema: {
        summary: "This Organization's Wallets, from configuration; Signing Identities stay in the backend",
        response: {
          200: {
            type: 'array',
            items: { type: 'object', required: ['id', 'function'], properties: { id: { type: 'string' }, function: { type: 'string' } } },
          },
        },
      },
    },
    async () => config.organization.wallets.map(({ id, function: fn }) => ({ id, function: fn })),
  );

  return app;
}
