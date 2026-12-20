// BI's Asset Instances as their deployment saga recorded them, and the Signing Identities that act on them: what every flow
// looks up before it writes to a hook or a Noto. It sits below every flow, so it imports none.
import type pg from 'pg';
import type { HookGroup } from './paladin.ts';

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
  /** Servicing only: the Payment Authorizations of a Coupon Event or a Redemption Event (spec §4.3, §5.9). */
  couponServicer: 'bi.coupon.servicer',
  /** Relays the debits a bank signed for. */
  operator: 'bi.rd.operator',
  /** The second key of every decision that needs two on the ledger. */
  approver: 'bi.approver',
  /** Agrees on the replacement of a key, nothing else. */
  keyRecovery: 'bi.key.recovery',
  /** The recovery identity: mirror correction only, under maker-checker (spec §2.3, §9.7). */
  recovery: 'bi.recovery',
} as const;

/** BI's Signing Identities for a DFABI Series (spec §2.3); the notary is the Asset Instance's own. */
export const dfabiSigningIdentities = {
  deployment: 'bi.deployment',
  minter: 'bi.dfabi.minter',
  policyAdmin: 'bi.policy.admin',
  registrar: 'bi.asset.registrar',
  /** Servicing only: registers cash-flow events and records Entitlement payments (spec §4.3, §5.9). */
  couponServicer: 'bi.coupon.servicer',
  /** Burns a holding as its holder is redeemed. */
  redeemer: 'bi.dfabi.redemption',
  approver: 'bi.approver',
  keyRecovery: 'bi.key.recovery',
  recovery: 'bi.recovery',
} as const;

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

/** The Series' Asset Instance on BI: its hook group, hook and Noto. */
export async function biSeriesInstance(db: pg.Pool, seriesCode: string) {
  const { rows } = await db.query<{ instance_id: string; group_id: string; group_address: string; hook_address: string; noto_address: string }>(
    `SELECT a.instance_id, g.verification->>'groupId' AS group_id, a.group_address, a.hook_address, a.noto_address
       FROM asset_instance a JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
      WHERE a.series_code = $1 AND a.status = 'ACTIVE'`,
    [seriesCode],
  );
  const r = rows[0];
  return r && { instanceId: r.instance_id.toLowerCase(), group: { id: r.group_id, address: r.group_address } satisfies HookGroup, hook: r.hook_address, noto: r.noto_address };
}
