// S4: one Organization keeps running with another stopped, within the limits of spec §1.3 (AC-N03.1). Bank BCA's frontend,
// backend and application PostgreSQL and its Besu, Paladin and IPFS node are stopped; BI's stays up, since nothing new settles
// without BI (R2 is not met). Three of the four Besu validators keep the chain going. Run under the exclusive devnet lock: S3
// runs share Bank BCA's nodes.
import { afterAll, describe, expect, test } from 'vitest';
import { frontendUrl, fromBackend, kubectl, namespaceOf, nodeUrls, resultOf, rpc, type Org } from './orgs.ts';

const stopped: Org = 'bca';
const running: Org[] = ['bi', 'bri', 'mandiri'];
const stack = ['deployment/frontend', 'deployment/backend', 'statefulset/postgres'];
const nodes = [`statefulset/besu-${stopped}`, `statefulset/paladin-${stopped}`, `statefulset/ipfs-${stopped}`];

const scale = (replicas: number) => kubectl(namespaceOf(stopped), 'scale', ...stack, ...nodes, `--replicas=${replicas}`);
const blockNumber = async (org: Org) => Number(resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).besu, rpc('eth_blockNumber'))));

afterAll(async () => {
  await scale(1);
  for (const workload of [...nodes, ...stack]) await kubectl(namespaceOf(stopped), 'rollout', 'status', workload, '--timeout=300s');
}, 900_000);

describe('one Organization stopped (AC-N03.1)', () => {
  test('with Bank BCA\'s stack and nodes stopped, BI, Bank BRI and Bank Mandiri serve their users, reach their own Paladin node, and the chain goes on', async () => {
    await scale(0);
    await kubectl(namespaceOf(stopped), 'wait', '--for=delete', 'pod', '-l', 'app.kubernetes.io/name in (backend,frontend,postgres)', '--timeout=120s');
    await kubectl(namespaceOf(stopped), 'wait', '--for=delete', 'pod', '-l', `app in (besu,paladin,ipfs-${stopped})`, '--timeout=300s');

    await expect(fetch(`${frontendUrl(stopped)}/v1/organization`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    for (const org of running) {
      const organization = (await (await fetch(`${frontendUrl(org)}/v1/organization`)).json()) as { id: string };
      expect(organization.id).toBe(org);
      expect(resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).paladin, rpc('transport_nodeName')))).toBe(org);
    }
    // QBFT with four validators tolerates one down: blocks keep coming (an empty block at least every 10 s).
    const before = await blockNumber('bi');
    await new Promise((r) => setTimeout(r, 12_000));
    expect(await blockNumber('bi')).toBeGreaterThan(before);
  }, 480_000);
});
