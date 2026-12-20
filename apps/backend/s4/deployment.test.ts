// S4: the local four-Organization deployment (spec §3.1, §3.6, §10.1, §11.2; ADR-0022). BI, Bank BRI, Bank Mandiri and Bank
// BCA each run their frontend, backend, application PostgreSQL, Besu node, Paladin node and IPFS node in their own namespace.
import { X509Certificate, randomUUID } from 'node:crypto';
import { keccak256 } from 'ethers';
import { describe, expect, test } from 'vitest';
import { minutes, until } from './api.ts';
import {
  frontendUrl,
  fromBackend,
  fromBackendPeer,
  kubectl,
  namespaceOf,
  nodeUrls,
  orgs,
  others,
  peerUrl,
  resource,
  resultOf,
  rpc,
  saveEvidence,
  workloadsOf,
  type Org,
} from './orgs.ts';

type Env = { name: string; value?: string; valueFrom?: unknown };
type Workload = { metadata: { name: string }; spec: { template: { spec: { containers: { env?: Env[]; envFrom?: unknown[] }[] } } } };

const backendEnv = async (org: Org) =>
  Object.fromEntries(
    ((await resource<Workload>(namespaceOf(org), 'deployment', 'backend')).spec.template.spec.containers[0]!.env ?? []).map((e) => [e.name, e.value]),
  );

describe('one namespace per Organization (spec §3.1)', () => {
  test.each(orgs)('%s runs its frontend, backend, application PostgreSQL, Besu node, Paladin node and IPFS node, ready; BI also Mock RTGS and Mock D-ETP', async (org) => {
    const pods = await resource<{ items: { metadata: { labels: Record<string, string> }; status: { conditions?: { type: string; status: string }[] } }[] }>(
      namespaceOf(org),
      'pods',
    );
    const ready = pods.items
      .filter((p) => p.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))
      .map((p) => p.metadata.labels['app.kubernetes.io/name'])
      .sort();
    expect(ready).toEqual(workloadsOf(org));
  });
});

describe('every stack runs against its own Organization\'s nodes (spec §3.3)', () => {
  test.each(orgs)('%s backend started against its own Paladin node, which names itself after the Organization', async (org) => {
    const env = await backendEnv(org);
    expect([env.PALADIN_URL, env.BESU_URL, env.IPFS_URL]).toEqual(Object.values(nodeUrls(org)));
    // An earlier test may have restarted the backend a moment ago: it names its node once it has started.
    const started = await until(
      async () =>
        (await kubectl(namespaceOf(org), 'logs', 'deploy/backend'))
          .split('\n')
          .filter((line) => line.includes('"Paladin node"'))
          .map((line) => (JSON.parse(line) as { paladin: unknown }).paladin),
      (nodes) => nodes.length > 0,
      minutes(0.5),
    );
    expect(started.at(-1)).toMatchObject({ ok: true, node: org });
    saveEvidence(`backend-start-${org}`, { org, nodes: nodeUrls(org), paladin: started.at(-1) });
  });

  test.each(orgs)('%s backend reaches its own Besu node and IPFS node', async (org) => {
    expect(resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).besu, rpc('eth_chainId')))).toBe('0x539');
    const id = await fromBackend(namespaceOf(org), `${nodeUrls(org).ipfs}/api/v0/id`, {});
    expect(id).toMatchObject({ ok: true, status: 200 });
  });

  test.each(orgs)('%s frontend serves its own backend, inside the cluster and from the host', async (org) => {
    const inside = await fromBackend(namespaceOf(org), 'http://frontend:8080/v1/organization');
    expect(JSON.parse(inside.body!)).toMatchObject({ id: org });
    const outside = (await (await fetch(`${frontendUrl(org)}/v1/organization`)).json()) as { id: string };
    expect(outside.id).toBe(org);
  });
});

describe('nothing shared between Organizations (AC-N03.1)', () => {
  test('each namespace holds only its own workloads: no shared database, identity provider, message broker or log aggregator', async () => {
    for (const org of orgs) {
      const workloads = await resource<{ items: Workload[] }>(namespaceOf(org), 'deployments,statefulsets');
      expect(workloads.items.map((w) => w.metadata.name).sort()).toEqual(workloadsOf(org));
      // No setting names another Organization's namespace.
      const settings = JSON.stringify(workloads);
      for (const other of orgs.filter((o) => o !== org)) expect(settings).not.toContain(namespaceOf(other));
      expect((await backendEnv(org)).DATABASE_URL).toMatch(/@postgres:5432\//);
    }
  });

  test('every application database has its own password', async () => {
    const passwords = await Promise.all(
      orgs.map(async (org) => (await resource<{ data: { password: string } }>(namespaceOf(org), 'secret', 'app-db')).data.password),
    );
    expect(new Set(passwords).size).toBe(orgs.length);
  });

  test('no certificate authority is shared: every Paladin node\'s transport certificate is its own and self-signed', async () => {
    const certs = await Promise.all(
      orgs.map(async (org) => {
        const { data } = await resource<{ data: Record<string, string> }>(namespaceOf(org), 'secret', `paladin-${org}-mtls`);
        const cert = new X509Certificate(Buffer.from(data['tls.crt']!, 'base64'));
        const ca = new X509Certificate(Buffer.from(data['ca.crt']!, 'base64'));
        // Self-signed: issued to itself and signed by its own key.
        expect(cert.issuer).toBe(cert.subject);
        expect(cert.verify(cert.publicKey)).toBe(true);
        expect(ca.fingerprint256).toBe(cert.fingerprint256);
        return cert.fingerprint256;
      }),
    );
    expect(new Set(certs).size).toBe(orgs.length);
  });
});

describe('the nodes the stacks use', () => {
  test.each(orgs)('%s Paladin node runs the §10.1 sequencerManager block (AC-N07.1, sequencerManager part)', async (org) => {
    const config = (await resource<{ data: Record<string, string> }>(namespaceOf(org), 'configmap', `paladin-${org}`)).data['pldconf.paladin.yaml']!;
    const block = config.split('\nsequencerManager:\n')[1]!.split(/\n(?! )/)[0]!.split('\n').map((l) => l.trim());
    expect(block).toEqual(expect.arrayContaining(['stateTimeout: 60s', 'maxInflightTransactions: 2000', 'blockRange: 100000', 'maxDispatchAhead: 200']));
  });

  test.todo('node sizing of §10.1 (AC-N07.1, sizing part): deferred to cluster migration (ADR-0022)');

  test.each(orgs)('%s IPFS node is in the private swarm of the four Organizations, with no public peering (spec §2.10)', async (org) => {
    const call = async (path: string) => JSON.parse((await fromBackend(namespaceOf(org), `${nodeUrls(org).ipfs}${path}`, {})).body!) as Record<string, unknown>;
    expect((await call('/api/v0/bootstrap/list')).Peers ?? []).toEqual([]);
    expect((await call('/api/v0/config?arg=Addresses.Gateway')).Value).toEqual([]);
    const peers = ((await call('/api/v0/swarm/peers')).Peers ?? []) as { Addr: string; Peer: string }[];
    // It lists connections: two nodes that dialled each other at once hold two.
    expect(new Set(peers.map((p) => p.Peer)).size).toBe(orgs.length - 1);
    // Any port: a peer that dialled this node shows the port it dialled from.
    for (const { Addr } of peers) expect(Addr).toMatch(/^\/ip4\/10\.\d+\.\d+\.\d+\/tcp\/\d+$/);
  });

  test('every Organization pins the devnet chart\'s Noto implementation as its local baseline, by address and bytecode hash (spec §3.6)', async () => {
    const deployed = (await resource<{ status: { contractAddress: string } }>(namespaceOf('bi'), 'smartcontractdeployment', 'noto')).status.contractAddress.toLowerCase();
    const pins = [];
    for (const org of orgs) {
      const pin = (await resource<{ data: Record<string, string> }>(namespaceOf(org), 'configmap', 'noto-baseline')).data;
      const code = resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).besu, rpc('eth_getCode', [deployed, 'latest']))) as string;
      expect(pin).toEqual({ NOTO_IMPLEMENTATION: deployed, NOTO_IMPLEMENTATION_CODEHASH: keccak256(code) });
      const backend = await resource<Workload>(namespaceOf(org), 'deployment', 'backend');
      expect(backend.spec.template.spec.containers[0]!.envFrom).toContainEqual({ configMapRef: { name: 'noto-baseline' } });
      pins.push({ org, ...pin });
    }
    saveEvidence('noto-baseline', pins);
  });
});

describe('the ledger contracts every backend is configured with', () => {
  test('every backend has the AssetRegistry, SettlementDeadlineGuard and RestrictedAtomFactory deployed once on this chain, and BI\'s backend the LeaseGuard, the MandateGuard and AwardPayments', async () => {
    const names = ['ASSET_REGISTRY_ADDRESS', 'ATOM_FACTORY_ADDRESS', 'SETTLEMENT_GUARD_ADDRESS'];
    const bi = (await resource<{ data: Record<string, string> }>(namespaceOf('bi'), 'configmap', 'ledger-contracts')).data;
    expect(Object.keys(bi).sort()).toEqual([...names, 'AWARD_PAYMENTS_ADDRESS', 'LEASE_GUARD_ADDRESS', 'MANDATE_GUARD_ADDRESS'].sort());
    for (const org of orgs) {
      const contracts = (await resource<{ data: Record<string, string> }>(namespaceOf(org), 'configmap', 'ledger-contracts')).data;
      // The same contracts for every Organization; only BI's backend renews the lease (spec §9.6) and deploys hooks that need the other two.
      expect(contracts).toEqual(org === 'bi' ? bi : Object.fromEntries(names.map((n) => [n, bi[n]])));
      const backend = await resource<Workload>(namespaceOf(org), 'deployment', 'backend');
      expect(backend.spec.template.spec.containers[0]!.envFrom).toContainEqual({ configMapRef: { name: 'ledger-contracts' } });
      for (const address of Object.values(contracts)) {
        const code = resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).besu, rpc('eth_getCode', [address, 'latest'])));
        expect(code, `${org} ${address}`).toMatch(/^0x[0-9a-f]{2,}$/);
      }
    }
    saveEvidence('ledger-contracts', bi);
  });
});

describe('Business Messages between the stacks (spec §7.2)', () => {
  test.each(orgs)('%s backend\'s peer listener admits every other Organization\'s backend over mTLS', async (org: Org) => {
    const answers = await Promise.all(others(org).map((other) => fromBackendPeer(namespaceOf(other), `${peerUrl(org)}/v1/messages/${randomUUID()}`)));
    // Authenticated as a known peer: an unknown message is "not found", not "unauthenticated" (401).
    for (const answer of answers) expect(answer).toMatchObject({ ok: true, status: 404 });
    saveEvidence(`peer-listener-${org}`, { listener: peerUrl(org), from: others(org).map((o, i) => ({ backend: namespaceOf(o), answer: answers[i] })) });
  });
});
