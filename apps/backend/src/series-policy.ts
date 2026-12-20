// Policy changes on a Series' DFABI core hook. The hook takes a change only under the version after its current one, and the
// adapter reads that version before it sends: one change at a time, or the second is refused.
import { id as keccakText } from 'ethers';
import type pg from 'pg';
import { locked } from './db.ts';
import { dfabiSigningIdentities } from './instances.ts';
import type { DfabiPolicyMethod, HookGroup, PaladinAdapter } from './paladin.ts';

/**
 * Sends a policy change as `bi.policy.admin`, holding the hook's lock from reading the version to the receipt. `check`, if
 * given, runs under the lock and throws when the change must not be sent any more.
 */
export const seriesPolicyChange = (
  pool: pg.Pool,
  paladin: PaladinAdapter,
  key: string,
  series: { group: HookGroup; hook: string },
  method: DfabiPolicyMethod,
  args: unknown[],
  check?: () => Promise<void>,
) =>
  locked(pool, `series-policy:${series.hook.toLowerCase()}`, async () => {
    await check?.();
    return paladin.dfabiPolicyChange(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, method, args);
  });

/**
 * Says on the Series which RD Wallet is paid what a bank is owed: its RD Settlement Wallet. The servicer that lists payments
 * has no say in it.
 */
export const setPayee = async (paladin: PaladinAdapter, key: string, series: { group: HookGroup; hook: string }, organizationId: string) =>
  paladin.sendToHook(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setPayee', [
    await paladin.resolveSigningIdentity(`${organizationId}.dfabi.holding@${organizationId}`),
    await paladin.resolveSigningIdentity(`${organizationId}.rd.settlement@${organizationId}`),
    keccakText(key),
  ]);

/** A change made before this one reached the hook first: nothing is wrong with this one. */
export const isStaleVersion = (err: unknown) => err instanceof Error && /StalePolicyVersion|97bf3f80/i.test(err.message);
