export type Role = 'bi' | 'bank';

export interface Config {
  organization: { id: string; name: string; role: Role };
  databaseUrl: string;
  port: number;
  logLevel: string;
}

/** Modules only BI's backend serves (spec §3.1). The role switches them on; backend authorization refuses them elsewhere. */
export const biOnlyModules = ['product-series'] as const;

export function modulesFor(role: Role): readonly string[] {
  return role === 'bi' ? biOnlyModules : [];
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`Missing required configuration ${name}`);
    return value;
  };
  const role = required('ORGANIZATION_ROLE');
  if (role !== 'bi' && role !== 'bank') throw new Error('ORGANIZATION_ROLE must be "bi" or "bank"');

  return {
    organization: { id: required('ORGANIZATION_ID'), name: required('ORGANIZATION_NAME'), role },
    databaseUrl: required('DATABASE_URL'),
    port: Number(env.PORT ?? 3000),
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
