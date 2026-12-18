// S3 smoke test (spec §11.2): the Paladin adapter against the real nodes of the local devnet. Needs a running devnet;
// run it with `pnpm devnet:smoke`, which also passes the node URLs.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseOrganizationConfig } from '../src/config.ts';
import { paladinAdapter } from '../src/paladin.ts';

// "bi=http://127.0.0.1:35548 bank-a=http://127.0.0.1:35648": one Paladin node per Organization.
const nodes = (process.env.DEVNET_NODES ?? 'bi=http://127.0.0.1:35548 bank-a=http://127.0.0.1:35648')
  .split(' ')
  .map((entry) => {
    const [org = '', url = ''] = entry.split('=');
    return { org, adapter: paladinAdapter(url), signingIdentities: signingIdentitiesOf(org) };
  });

/** The Organization's Signing Identities from its local configuration; a bank without one gets a settlement identity. */
function signingIdentitiesOf(org: string) {
  const file = new URL(`../../../infra/local/organizations/${org}.json`, import.meta.url);
  if (!existsSync(file)) return [`${org}.rd.settlement`];
  return parseOrganizationConfig(JSON.parse(readFileSync(file, 'utf8'))).wallets.map((w) => w.signingIdentity);
}

describe('Paladin adapter on the devnet', () => {
  test.each(nodes)('$org node is healthy, names itself and follows the chain', async ({ org, adapter }) => {
    const health = await adapter.health();
    expect(health).toMatchObject({ ok: true, node: org });
    expect(health.ok && health.blockHeight).toBeGreaterThan(0);
  });

  test.each(nodes)('$org resolves each of its Signing Identities to one stable ledger address', async (node) => {
    const resolveAll = () => Promise.all(node.signingIdentities.map((id) => node.adapter.resolveSigningIdentity(id)));
    const addresses = await resolveAll();
    for (const address of addresses) expect(address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(new Set(addresses).size).toBe(addresses.length);
    expect(await resolveAll()).toEqual(addresses);
  });

  test('each node holds its own keys: the same name resolves to a different address on every node', async () => {
    const addresses = await Promise.all(nodes.map(({ adapter }) => adapter.resolveSigningIdentity('smoke.same-name')));
    expect(new Set(addresses).size).toBe(nodes.length);
  });

  test('an unreachable node reports itself unhealthy instead of throwing', async () => {
    expect(await paladinAdapter('http://127.0.0.1:1').health()).toMatchObject({ ok: false });
  });
});
