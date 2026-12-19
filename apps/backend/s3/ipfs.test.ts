// S3: the private IPFS swarm of the devnet (spec §2.10): one node per Organization, a shared swarm key, no public
// peering and no public gateway.
import { describe, expect, test } from 'vitest';
import { documentCid, fetchVerified, ipfsAdapter, pinVerified } from '../src/ipfs.ts';
import { nodes as devnetNodes } from './devnet.ts';

const rpc = async (url: string, path: string) => (await (await fetch(new URL(path, url), { method: 'POST' })).json()) as Record<string, unknown>;

describe('private IPFS swarm of the devnet', () => {
  test.each(devnetNodes)('$org node has no public bootstrap peers, no gateway, and peers only with the other Organizations', async ({ ipfsUrl }) => {
    expect((await rpc(ipfsUrl, '/api/v0/bootstrap/list')).Peers ?? []).toEqual([]);
    expect((await rpc(ipfsUrl, '/api/v0/config?arg=Addresses.Gateway')).Value).toEqual([]);
    const ids = await Promise.all(devnetNodes.map(async (n) => (await rpc(n.ipfsUrl, '/api/v0/id')).ID as string));
    const self = (await rpc(ipfsUrl, '/api/v0/id')).ID as string;
    const peers = ((await rpc(ipfsUrl, '/api/v0/swarm/peers')).Peers ?? []) as { Peer: string; Addr: string }[];
    // Peers, not connections: libp2p may hold two connections to one peer (dialled both ways, or through its Service address).
    expect(new Set(peers.map((p) => p.Peer))).toEqual(new Set(ids.filter((id) => id !== self)));
    // Cluster-internal addresses only: pod and Service IPs of the kind cluster (an inbound connection shows the dialler's port).
    for (const { Addr } of peers) expect(Addr).toMatch(/^\/ip4\/10\.\d+\.\d+\.\d+\/tcp\/\d+$/);
  });

  test('a document BI pins is fetched, and verified, through every other node', async () => {
    const document = new TextEncoder().encode(JSON.stringify({ s3: 'private swarm', at: new Date().toISOString() }));
    const [bi, ...banks] = devnetNodes;

    const cid = await pinVerified(ipfsAdapter(bi!.ipfsUrl), document);

    expect(cid).toBe(documentCid(document));
    for (const bank of banks) expect(await fetchVerified(ipfsAdapter(bank.ipfsUrl), cid)).toEqual(document);
  });
});
