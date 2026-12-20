import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type Role = 'bi' | 'bank';

/** Bank Indonesia's Organization id: the one BI of the sandbox, the source of the Business Calendar. */
export const biOrganizationId = 'bi';

/** Raw ledger units per rupiah: every Noto keeps ledger scale 4 (ADR-0003). */
export const ledgerUnitsPerRupiah = 10_000n;
/** A bank's RD Settlement Wallet (spec §2.3): the only destination of its RD Issuance and source of its RD Redemption. */
export const settlementWallet = (bank: string) => `${bank}.rd.settlement`;
/** A bank's DFABI Holding Wallet (spec §2.3). */
export const holdingWallet = (bank: string) => `${bank}.dfabi.holding`;

/** A ledger account for one business function, bound to the Signing Identity that signs for it (spec §2.3). */
export interface Wallet {
  id: string;
  function: string;
  /** Name of the key in the Paladin key manager; the key itself never reaches the backend. */
  signingIdentity: string;
}

export interface OrganizationConfig {
  id: string;
  name: string;
  role: Role;
  wallets: Wallet[];
  /**
   * A bank's own RD transfer limits (spec §6.1 rule 5, §6.3), raw ledger units as decimal strings, enforced by its backend
   * before submission: `daily` caps what it pays per WIB business date; `counterparties` lists the only banks it pays, each
   * with its own daily limit ('0': no limit of its own). Without `counterparties` it pays no one.
   */
  rdTransferLimits?: RdTransferLimits;
}

export interface Config {
  organization: OrganizationConfig;
  databaseUrl: string;
  /** The EIP-712 chain id of every commitment (spec §2.8): the Besu network's, checked against this Organization's node at start. */
  chainId: number;
  port: number;
  logLevel: string;
  /** When set, a User per Business Role is seeded with this password (local development only). */
  seedPassword?: string;
  /** JSON-RPC URL of this Organization's own Paladin node, its only one (spec §3.3). */
  paladinUrl?: string;
  /** HTTP RPC URL of this Organization's own node of the private IPFS swarm (spec §2.10). */
  ipfsUrl?: string;
  /** The approved Noto implementation the deployment saga verifies every new Noto against (spec §3.6, §5.1 step 8). */
  notoBaseline?: NotoBaseline;
  /** JSON-RPC URL of this Organization's own Besu node, read for the ERC-1967 slot and bytecode (spec §8.7); never sent to. */
  besuUrl?: string;
  /** How often every Noto proxy's implementation is checked; it is also checked on start. */
  integrityPollMs?: number;
  /** The `AssetRegistry` on Besu, a public contract every backend listens to (spec §4.4); Asset Instances are discovered from it. */
  assetRegistryAddress?: string;
  /** The public settlement guard on Besu (spec §4.6), bound into every DFABI core hook at deployment. */
  settlementGuardAddress?: string;
  /** The `RestrictedAtomFactory` on Besu (spec §4.5): BI creates every Primary Award atom through it. */
  atomFactoryAddress?: string;
  /** The atom deadline `D_trade` (spec §6.2: 30 minutes), locked into each Primary Award's Settlement Attempt. */
  atomDeadlineMs?: number;
  /** The lease guard on Besu (spec §9.6), bound into every core hook at deployment; BI's backend renews its lease. */
  leaseGuardAddress?: string;
  /** BI only, on Besu: what a module replacement waits for, and which RD lock pays for which units. Deployment needs both. */
  mandateGuardAddress?: string;
  awardPaymentsAddress?: string;
  /** How long before its time a module replacement of RD is approved and announced, at least; 24 hours by default. */
  moduleNoticeMs?: number;
  /**
   * When the RD service hours end (WIB, HH:MM), midnight by default: BI's decision, the same on every backend. A bank signs
   * a queued transfer until then, and BI refuses one that would wait longer.
   */
  rdServiceCloses?: string;
  /** BI only: the purpose codes of which a bank may make an RD transfer urgent; every one when absent. */
  rdUrgentPurposes?: string[];
  /** How often BI's backend renews the lease (spec §6.2: 5 minutes). */
  leaseRenewMs?: number;
  /** How long a renewed lease holds (spec §6.2: 10 minutes). */
  leaseValidMs?: number;
  /** How often the registry listener polls for events; every tenth poll also reconciles from the first block. */
  registryPollMs?: number;
  /** How often BI's RD Issuance saga and its ledger listener run. */
  ledgerPollMs?: number;
  /** How often BI's RD supply reconciliation runs (spec §6.2: 5 minutes). */
  reconciliationIntervalMs?: number;
  /** The conversion settlement time limit (spec §6.2: 15 minutes), past which a pending conversion is OVERDUE. */
  conversionSettlementLimitMs?: number;
  /** The recovery grace period (spec §6.2: 5 minutes), locked into each Settlement Attempt; it only delays automatic recovery. */
  recoveryGracePeriodMs?: number;
  /** Mock RTGS, reached only by BI's backend through its adapter (spec §3.5). */
  mockRtgs?: { url: string; token: string };
  /** Mock D-ETP, reached only by BI's backend through its adapter (spec §3.5). */
  mockDetp?: { url: string; token: string };
  /** The listener and keys for Business Messages with other Organizations (spec §7.2); absent when PEER_PORT is unset. */
  messaging?: MessagingConfig;
}

export interface RdTransferLimits {
  daily?: string;
  counterparties?: Record<string, string>;
}

/** The approved Noto implementation from the platform baseline: its address and the keccak256 of its runtime bytecode. */
export interface NotoBaseline {
  implementation: string;
  codeHash: string;
}

export interface MessagingConfig {
  port: number;
  /** The peer directory file (src/peers.ts), read again on SIGHUP. */
  peersFile: string;
  /** This Organization's mTLS certificate and key, PEM. */
  tls: { key: string; cert: string };
  signingKeyId: string;
  signingKey: KeyObject;
}

/** Modules only BI's backend serves (spec §3.1). The role switches them on; backend authorization refuses them elsewhere. */
export const biOnlyModules = ['product-series', 'mock-rtgs', 'business-calendar', 'mock-detp', 'rd-policy'] as const;

export function modulesFor(role: Role): readonly string[] {
  return role === 'bi' ? biOnlyModules : [];
}

/** Wallet functions every Organization of a role holds exactly once (spec §2.3); further functions are free. */
export const requiredWallets: Record<Role, string[]> = {
  bi: ['rd.treasury'],
  bank: ['rd.settlement', 'dfabi.holding'],
};

export function parseOrganizationConfig(raw: unknown): OrganizationConfig {
  const o = raw as Partial<Record<keyof OrganizationConfig, unknown>>;
  const text = (value: unknown, problem: string) => {
    if (typeof value !== 'string' || !value) throw new Error(problem);
    return value;
  };
  const id = text(o.id, 'Organization configuration needs an id');
  const name = text(o.name, `${id} needs a name`);
  if (o.role !== 'bi' && o.role !== 'bank') throw new Error(`${id} role must be "bi" or "bank"`);
  if (!Array.isArray(o.wallets)) throw new Error(`${id} needs a wallets list`);

  const wallets: Wallet[] = o.wallets.map((w: Partial<Wallet>) => {
    const walletId = text(w.id, `${id} has a Wallet without an id`);
    return {
      id: walletId,
      function: text(w.function, `Wallet ${walletId} needs a function`),
      signingIdentity: text(w.signingIdentity, `Wallet ${walletId} needs a signingIdentity`),
    };
  });
  const seen = new Set<string>();
  for (const w of wallets) {
    if (seen.has(w.id)) throw new Error(`duplicate Wallet id ${w.id}`);
    seen.add(w.id);
  }
  for (const fn of requiredWallets[o.role]) {
    if (wallets.filter((w) => w.function === fn).length !== 1) throw new Error(`${id} needs exactly one ${fn} Wallet`);
  }
  const limits = o.rdTransferLimits as RdTransferLimits | undefined;
  const units = /^(0|[1-9][0-9]*)$/;
  if (limits !== undefined && ((limits.daily !== undefined && !units.test(limits.daily)) || !Object.values(limits.counterparties ?? {}).every((l) => units.test(l)))) {
    throw new Error(`${id} rdTransferLimits must be raw ledger units as decimal strings`);
  }
  return { id, name, role: o.role, wallets, ...(limits && { rdTransferLimits: limits }) };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`Missing required configuration ${name}`);
    return value;
  };
  const organization = parseOrganizationConfig(JSON.parse(readFileSync(required('ORGANIZATION_CONFIG'), 'utf8')));
  const chainId = required('CHAIN_ID');
  if (!/^[1-9][0-9]{0,15}$/.test(chainId)) throw new Error('CHAIN_ID must be a positive integer');
  if (env.RD_SERVICE_CLOSES && !/^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/.test(env.RD_SERVICE_CLOSES)) throw new Error('RD_SERVICE_CLOSES must be HH:MM, WIB');
  // BI's backend fails closed around an outage (spec §9.6): with a Paladin node it needs its lease guard, unless turned off on purpose.
  if (organization.role === 'bi' && env.PALADIN_URL && !env.LEASE_GUARD_ADDRESS && env.LEASE_GUARD !== 'off') {
    throw new Error('Missing required configuration LEASE_GUARD_ADDRESS (set LEASE_GUARD=off to run BI without the lease guard)');
  }
  return {
    organization,
    databaseUrl: required('DATABASE_URL'),
    chainId: Number(chainId),
    port: Number(env.PORT ?? 3000),
    logLevel: env.LOG_LEVEL ?? 'info',
    seedPassword: env.SEED_USER_PASSWORD || undefined,
    paladinUrl: env.PALADIN_URL || undefined,
    ipfsUrl: env.IPFS_URL || undefined,
    besuUrl: env.BESU_URL || undefined,
    notoBaseline: env.NOTO_IMPLEMENTATION
      ? { implementation: env.NOTO_IMPLEMENTATION, codeHash: required('NOTO_IMPLEMENTATION_CODEHASH') }
      : undefined,
    assetRegistryAddress: env.ASSET_REGISTRY_ADDRESS || undefined,
    settlementGuardAddress: env.SETTLEMENT_GUARD_ADDRESS || undefined,
    atomFactoryAddress: env.ATOM_FACTORY_ADDRESS || undefined,
    atomDeadlineMs: env.ATOM_DEADLINE_MS ? Number(env.ATOM_DEADLINE_MS) : undefined,
    leaseGuardAddress: env.LEASE_GUARD_ADDRESS || undefined,
    mandateGuardAddress: env.MANDATE_GUARD_ADDRESS || undefined,
    awardPaymentsAddress: env.AWARD_PAYMENTS_ADDRESS || undefined,
    moduleNoticeMs: env.MODULE_NOTICE_MS ? Number(env.MODULE_NOTICE_MS) : undefined,
    rdServiceCloses: env.RD_SERVICE_CLOSES || undefined,
    rdUrgentPurposes: env.RD_URGENT_PURPOSES === undefined ? undefined : env.RD_URGENT_PURPOSES.split(',').filter(Boolean),
    leaseRenewMs: env.LEASE_RENEW_MS ? Number(env.LEASE_RENEW_MS) : undefined,
    leaseValidMs: env.LEASE_VALID_MS ? Number(env.LEASE_VALID_MS) : undefined,
    reconciliationIntervalMs: env.RECONCILIATION_INTERVAL_MS ? Number(env.RECONCILIATION_INTERVAL_MS) : undefined,
    conversionSettlementLimitMs: env.CONVERSION_SETTLEMENT_LIMIT_MS ? Number(env.CONVERSION_SETTLEMENT_LIMIT_MS) : undefined,
    recoveryGracePeriodMs: env.RECOVERY_GRACE_PERIOD_MS ? Number(env.RECOVERY_GRACE_PERIOD_MS) : undefined,
    mockRtgs: env.MOCK_RTGS_URL ? { url: env.MOCK_RTGS_URL, token: required('MOCK_RTGS_TOKEN') } : undefined,
    mockDetp: env.MOCK_DETP_URL ? { url: env.MOCK_DETP_URL, token: required('MOCK_DETP_TOKEN') } : undefined,
    messaging: env.PEER_PORT ? loadMessagingConfig(env, organization, required) : undefined,
  };
}

function loadMessagingConfig(env: NodeJS.ProcessEnv, organization: OrganizationConfig, required: (name: string) => string): MessagingConfig {
  const signingKeyId = required('MESSAGE_SIGNING_KEY_ID');
  // ADR-0019: the Business Message signing key is never a ledger Signing Identity.
  if (organization.wallets.some((w) => w.signingIdentity === signingKeyId)) {
    throw new Error('The Business Message signing key must be separate from every Signing Identity');
  }
  const signingKey = createPrivateKey(readFileSync(required('MESSAGE_SIGNING_KEY_FILE'), 'utf8'));
  if (signingKey.asymmetricKeyType !== 'ed25519') throw new Error('MESSAGE_SIGNING_KEY_FILE must hold an Ed25519 private key');
  return {
    port: Number(env.PEER_PORT),
    peersFile: required('PEERS_CONFIG'),
    tls: { key: readFileSync(required('TLS_KEY_FILE'), 'utf8'), cert: readFileSync(required('TLS_CERT_FILE'), 'utf8') },
    signingKeyId,
    signingKey,
  };
}
