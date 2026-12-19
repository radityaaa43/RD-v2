// Faults the S4 recovery tests force on the deployment (spec §11.1 (4)): a Business Message route cut by NetworkPolicy, the
// way a network partition between two Organizations looks. Nothing is simulated: the sender's outbox keeps retrying, and
// delivers once the route is back.
import { kubectl, namespaceOf, orgs, type Org } from './orgs.ts';
import { psql } from './api.ts';

/** Idle keep-alive connections close and kindnet applies the policy within this; a cut only refuses new connections. */
const SETTLE_MS = 12_000;

const peersPath = '/spec/ingress/1/from/0/namespaceSelector/matchExpressions/0/values';
async function admitPeers(listener: Org, from: Org[]) {
  const patch = [{ op: 'replace', path: peersPath, value: from.map(namespaceOf) }];
  await kubectl(namespaceOf(listener), 'patch', 'networkpolicy', 'backend', '--type', 'json', '-p', JSON.stringify(patch));
  await new Promise((r) => setTimeout(r, SETTLE_MS));
}

/**
 * Refuses `from`'s backend at `listener`'s Business Message listener: what `from` sends `listener` waits in its outbox.
 * Returns the restore, which also makes the held messages due at once.
 */
export async function cutRoute(from: Org, listener: Org) {
  await admitPeers(listener, orgs.filter((o) => o !== from));
  return async () => {
    await admitPeers(listener, [...orgs]);
    await psql(from, `UPDATE outbox_message SET next_attempt_at = now() WHERE delivered_at IS NULL AND failed_at IS NULL AND recipient_organization_id = '${listener}'`);
  };
}

/** Every listener admits every Organization's backend again (the policy `s4.sh up` applies). */
export async function restoreRoutes() {
  for (const listener of orgs) await admitPeers(listener, [...orgs]);
}
