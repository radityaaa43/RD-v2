import type pg from 'pg';
import type { OrganizationConfig } from './config.ts';
import { requestIssuance } from './conversions.ts';
import { rdSigningIdentities } from './deployments.ts';
import { liftConversionPause } from './reconciliation.ts';
import type { BusinessRole } from './roles.ts';

/**
 * The operation allowlist (spec §3.3, AC-01.3): for each business instruction, who may make it, who may check it,
 * which Wallet's Signing Identity signs it and the one ledger method it may call. Later tickets add operations.
 */
export interface Operation {
  makers: readonly BusinessRole[];
  checkers: readonly BusinessRole[];
  /** The Wallet function whose Signing Identity becomes `from`. */
  walletFunction?: string;
  /** Or a BI Signing Identity that holds no Wallet, such as `bi.policy.admin`. */
  signingIdentity?: string;
  method: string;
  /** The Series code of the Asset Instance it acts on: refused while that instance is COMPROMISED (spec §5.11). */
  seriesCode: string;
  /** JSON Schema of the instruction payload; it never carries a Signing Identity. */
  payload: object;
  /** Runs in the approval's transaction: an approval with no business effect, or an effect without approval, never commits. */
  approved?: (db: pg.PoolClient, instruction: { id: string; payload: object }, organization: OrganizationConfig) => Promise<void>;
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
  // RD Issuance (spec §5.2): on approval the bank sends conversion.request to BI. BI's bi.rd.minter signs the mint; the
  // Wallet named here is the one that receives it.
  'rd.issuance': {
    makers: ['bank.operator'],
    checkers: ['bank.approver'],
    walletFunction: 'rd.settlement',
    method: 'conversion.request',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['amount'],
      additionalProperties: false,
      properties: {
        amount: { type: 'string', pattern: '^[1-9][0-9]*00$', maxLength: 78, description: 'Raw ledger units (scale 4), decimal string, whole sen' },
      },
    },
    // An arrow function: conversions.ts reaches this module through messaging.ts, so its export is read at call time.
    approved: (db, instruction, organization) => requestIssuance(db, instruction as { id: string; payload: { amount: string } }, organization),
  },
  // Lifting the RD conversion pause (spec §5.4, §9.8): a BI Policy Administrator makes it, a BI Approver checks it;
  // `bi.policy.admin` then clears the pause on the RD core hook.
  'rd.conversion-pause.lift': {
    makers: ['bi.policy-admin'],
    checkers: ['bi.approver'],
    signingIdentity: rdSigningIdentities.policyAdmin,
    method: 'setConversionPaused',
    seriesCode: 'RD',
    payload: {
      type: 'object',
      required: ['reason'],
      additionalProperties: false,
      properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } },
    },
    approved: (db, instruction) => liftConversionPause(db, instruction as { id: string; payload: { reason: string } }),
  },
} as const satisfies Record<string, Operation>;

export type OperationName = keyof typeof operations;

/** User → Business Role → authorized operation → Signing Identity: the only way `from` is chosen. */
export function resolveSigner(organization: OrganizationConfig, operation: Operation) {
  if (operation.signingIdentity) return { from: operation.signingIdentity, method: operation.method };
  const wallet = organization.wallets.find((w) => w.function === operation.walletFunction);
  if (!wallet) throw new Error(`${organization.id} has no ${operation.walletFunction} Wallet`);
  return { from: wallet.signingIdentity, method: operation.method };
}
