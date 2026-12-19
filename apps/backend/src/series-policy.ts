// Policy changes on a Series' DFABI core hook. The hook takes a change only under the version after its current one, and the
// adapter reads that version before it sends: one change at a time, or the second is refused.
import type pg from 'pg';
import { locked } from './db.ts';
import { dfabiSigningIdentities } from './deployments.ts';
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

/** A change made before this one reached the hook first: nothing is wrong with this one. */
export const isStaleVersion = (err: unknown) => err instanceof Error && /StalePolicyVersion|97bf3f80/i.test(err.message);
