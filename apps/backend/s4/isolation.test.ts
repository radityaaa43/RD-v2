// S4: T7 (b) and spec §3.3. Each backend is the sole in-cluster RPC client of its own Paladin node, and reaches only its own
// Besu and IPFS node; NetworkPolicy refuses another Organization's backend and every other pod, in its own namespace or any
// other. The nodes reach each other across the Organization namespaces on their peer ports only.
import { describe, expect, test } from 'vitest';
import { fromBackend, fromPaladin, fromWget, namespaceOf, nodeUrls, orgs, others, resultOf, rpc, saveEvidence, type Org } from './orgs.ts';

const nodeName = rpc('transport_nodeName');
/** curl's exit code for a connection that timed out: NetworkPolicy drops what it refuses. */
const TIMED_OUT = 28;

describe('T7 (b): a Paladin node\'s RPC is reachable only by its own Organization\'s backend', () => {
  test.each(orgs)('%s Paladin node answers its own backend and refuses every other backend, its own frontend and IPFS node, and another namespace', async (org: Org) => {
    const url = nodeUrls(org).paladin;
    const [own, ...refused] = await Promise.all([
      fromBackend(namespaceOf(org), url, nodeName),
      ...others(org).map((other) => fromBackend(namespaceOf(other), url, nodeName)),
      fromWget(namespaceOf(org), 'deploy/frontend', url, nodeName),
      fromWget(namespaceOf(org), `ipfs-${org}-0`, url, nodeName),
      // A pod of another namespace that is not a backend: the next Organization's IPFS node.
      fromWget(namespaceOf(others(org)[0]!), `ipfs-${others(org)[0]}-0`, url, nodeName),
    ]);
    expect(resultOf(own!)).toBe(org);
    for (const answer of refused) expect(answer.ok).toBe(false);
    saveEvidence(`T7b-${org}`, {
      test: 'T7 (b)',
      target: url,
      ownBackend: own,
      refused: [
        ...others(org).map((o) => `${namespaceOf(o)}/backend`),
        `${namespaceOf(org)}/frontend`,
        `${namespaceOf(org)}/ipfs-${org}-0`,
        `${namespaceOf(others(org)[0]!)}/ipfs-${others(org)[0]}-0`,
      ].map((from, i) => ({ from, answer: refused[i] })),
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

describe('the nodes reach each other across the Organization namespaces on their peer ports only', () => {
  test.each(orgs)('another Organization\'s Paladin node reaches %s Paladin node\'s transport but not its RPC, nor its Besu node\'s RPC', async (org: Org) => {
    const other = others(org)[0]!;
    const host = (name: string) => `${name}-${org}.${namespaceOf(org)}.svc.cluster.local`;
    const [transport, paladinRpc, besuRpc, ownBesu] = await Promise.all([
      // The transport answers TLS (it wants a client certificate): any outcome but a timed-out connection is reachable.
      fromPaladin(other, `https://${host('paladin')}:9000`),
      fromPaladin(other, nodeUrls(org).paladin, nodeName),
      fromPaladin(other, nodeUrls(org).besu, rpc('eth_chainId')),
      fromPaladin(other, nodeUrls(other).besu, rpc('eth_chainId')),
    ]);
    expect(transport.exit).not.toBe(TIMED_OUT);
    expect(paladinRpc.exit).toBe(TIMED_OUT);
    expect(besuRpc.exit).toBe(TIMED_OUT);
    expect(resultOf(ownBesu)).toBe('0x539');
    saveEvidence(`node-peers-${org}`, { from: `${namespaceOf(other)}/paladin-${other}-0`, transport, paladinRpc, besuRpc, ownBesu });
  });
});
