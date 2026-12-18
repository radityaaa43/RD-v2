// S3 smoke test (spec §11.2): the Paladin adapter against the real nodes of the local devnet. Needs a running devnet;
// run it with `pnpm devnet:smoke`, which also passes the node URLs. S3 tests may call the SDK and node RPC directly.
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseOrganizationConfig } from '../src/config.ts';
import { paladinAdapter } from '../src/paladin.ts';

// "bi=<Paladin RPC>,<Besu RPC> bri=..." for every Organization, set by devnet.sh smoke.
if (!process.env.DEVNET_NODES) throw new Error('Run the S3 tests with pnpm devnet:smoke, which sets DEVNET_NODES');
const nodes = process.env.DEVNET_NODES
  .split(' ')
  .map((entry) => {
    const [org = '', urls = ''] = entry.split('=');
    const [paladinUrl = '', besuUrl = ''] = urls.split(',');
    return { org, besuUrl, adapter: paladinAdapter(paladinUrl), signingIdentities: signingIdentitiesOf(org) };
  });

/** One JSON-RPC call to a Besu node. */
async function besu(url: string, method: string, params: unknown[] = []) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await res.json()) as { result: unknown }).result;
}

/** The Organization's Signing Identities from its local configuration. */
function signingIdentitiesOf(org: string) {
  const file = new URL(`../../../infra/local/organizations/${org}.json`, import.meta.url);
  return parseOrganizationConfig(JSON.parse(readFileSync(file, 'utf8'))).wallets.map((w) => w.signingIdentity);
}

describe('Besu network of the devnet', () => {
  test.each(nodes)('$org Besu runs chain id 1337 with one QBFT validator per Organization', async ({ besuUrl }) => {
    expect(await besu(besuUrl, 'eth_chainId')).toBe('0x539');
    expect(await besu(besuUrl, 'qbft_getValidatorsByBlockNumber', ['latest'])).toHaveLength(nodes.length);
  });
});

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
