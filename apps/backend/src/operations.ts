import type { OrganizationConfig } from './config.ts';
import type { BusinessRole } from './roles.ts';

/**
 * The operation allowlist (spec §3.3, AC-01.3): for each business instruction, who may make it, who may check it,
 * which Wallet's Signing Identity signs it and the one ledger method it may call. Later tickets add operations.
 */
export interface Operation {
  makers: readonly BusinessRole[];
  checkers: readonly BusinessRole[];
  /** The Wallet function whose Signing Identity becomes `from`. */
  walletFunction: string;
  method: string;
  /** The Series code of the Asset Instance it acts on: refused while that instance is COMPROMISED (spec §5.11). */
  seriesCode: string;
  /** JSON Schema of the instruction payload; it never carries a Signing Identity. */
  payload: object;
}

export const operations = {
  // Sandbox seed operation; RD transfer between banks is built out in #82.
  'rd.transfer': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'transfer',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['to', 'amount'],
      additionalProperties: false,
      properties: {
        to: { type: 'string', minLength: 1, description: 'Receiving Wallet id' },
        amount: { type: 'string', pattern: '^[1-9][0-9]*$', description: 'Raw ledger units, decimal string' },
      },
    },
  },
} as const satisfies Record<string, Operation>;

export type OperationName = keyof typeof operations;

/** User → Business Role → authorized operation → Signing Identity: the only way `from` is chosen. */
export function resolveSigner(organization: OrganizationConfig, operation: Operation) {
  const wallet = organization.wallets.find((w) => w.function === operation.walletFunction);
  if (!wallet) throw new Error(`${organization.id} has no ${operation.walletFunction} Wallet`);
  return { from: wallet.signingIdentity, method: operation.method };
}
