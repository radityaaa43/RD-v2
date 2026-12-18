// S4: T7 (b) and spec §3.3. Each backend is the sole in-cluster RPC client of its own Paladin node, and reaches only its own
// Besu and IPFS node; NetworkPolicy refuses another Organization's backend and every other pod.
import { describe, expect, test } from 'vitest';
import { devnetNamespace, fromBackend, fromWget, namespaceOf, nodeUrls, orgs, others, resultOf, rpc, saveEvidence, type Org } from './orgs.ts';

const nodeName = rpc('transport_nodeName');

describe('T7 (b): a Paladin node\'s RPC is reachable only by its own Organization\'s backend', () => {
  test.each(orgs)('%s Paladin node answers its own backend and refuses every other backend, its own frontend and another namespace', async (org: Org) => {
    const url = nodeUrls(org).paladin;
    const [own, ...refused] = await Promise.all([
      fromBackend(namespaceOf(org), url, nodeName),
      ...others(org).map((other) => fromBackend(namespaceOf(other), url, nodeName)),
      fromWget(namespaceOf(org), 'deploy/frontend', url, nodeName),
      // A pod of another namespace: the next Organization's IPFS node in the devnet's own namespace.
      fromWget(devnetNamespace, `ipfs-${others(org)[0]}-0`, url, nodeName),
    ]);
    expect(resultOf(own!)).toBe(org);
    for (const answer of refused) expect(answer.ok).toBe(false);
    saveEvidence(`T7b-${org}`, {
      test: 'T7 (b)',
      target: url,
      ownBackend: own,
      refused: [...others(org).map((o) => `${namespaceOf(o)}/backend`), `${namespaceOf(org)}/frontend`, `${devnetNamespace}/ipfs-${others(org)[0]}-0`].map(
        (from, i) => ({ from, answer: refused[i] }),
      ),
    });
  });
});

describe('a backend reaches no other Organization\'s Besu node, IPFS node or database', () => {
  test.each(orgs)('%s Besu and IPFS nodes and application database refuse every other Organization\'s backend', async (org: Org) => {
    const answers = await Promise.all(
      others(org).flatMap((other) => [
        fromBackend(namespaceOf(other), nodeUrls(org).besu, rpc('eth_chainId')),
        fromBackend(namespaceOf(other), `${nodeUrls(org).ipfs}/api/v0/id`, {}),
        fromBackend(namespaceOf(other), `http://postgres.${namespaceOf(org)}.svc.cluster.local:5432`),
      ]),
    );
    for (const answer of answers) expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/^TimeoutError/) });
  });
});
