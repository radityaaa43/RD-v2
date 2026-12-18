import { readFileSync } from 'node:fs';

export type Role = 'bi' | 'bank';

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
}

export interface Config {
  organization: OrganizationConfig;
  databaseUrl: string;
  port: number;
  logLevel: string;
  /** When set, a User per Business Role is seeded with this password (local development only). */
  seedPassword?: string;
  /** JSON-RPC URL of this Organization's own Paladin node, its only one (spec §3.3). */
  paladinUrl?: string;
  /** HTTP RPC URL of this Organization's own node of the private IPFS swarm (spec §2.10). */
  ipfsUrl?: string;
  /** The `AssetRegistry` on Besu, a public contract every backend listens to (spec §4.4); Asset Instances are discovered from it. */
  assetRegistryAddress?: string;
  /** How often the registry listener polls for events; every tenth poll also reconciles from the first block. */
  registryPollMs?: number;
}

/** Modules only BI's backend serves (spec §3.1). The role switches them on; backend authorization refuses them elsewhere. */
export const biOnlyModules = ['product-series'] as const;

export function modulesFor(role: Role): readonly string[] {
  return role === 'bi' ? biOnlyModules : [];
}

/** Wallet functions every Organization of a role holds exactly once (spec §2.3); further functions are free. */
const requiredWallets: Record<Role, string[]> = {
  bi: ['rd.treasury', 'custodian'],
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
  return { id, name, role: o.role, wallets };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`Missing required configuration ${name}`);
    return value;
  };
  return {
    organization: parseOrganizationConfig(JSON.parse(readFileSync(required('ORGANIZATION_CONFIG'), 'utf8'))),
    databaseUrl: required('DATABASE_URL'),
    port: Number(env.PORT ?? 3000),
    logLevel: env.LOG_LEVEL ?? 'info',
    seedPassword: env.SEED_USER_PASSWORD || undefined,
    paladinUrl: env.PALADIN_URL || undefined,
    ipfsUrl: env.IPFS_URL || undefined,
    assetRegistryAddress: env.ASSET_REGISTRY_ADDRESS || undefined,
  };
}
