# Local four-Organization deployment (S4)

The S4 seam of spec §11.2 on localhost (ADR-0022): BI, Bank BRI, Bank Mandiri and Bank BCA each run their own stack in the kind
cluster of the devnet, against their own devnet nodes.

```sh
pnpm devnet:up   # the nodes: one Besu, Paladin and IPFS node per Organization (infra/devnet)
pnpm s4:up       # build the images, deploy or update every Organization's stack and the NetworkPolicy around the nodes
pnpm s4:smoke    # S4 tests (apps/backend/s4): topology, own nodes, nothing shared, T7 (b), one Organization stopped
```

`s4:up` needs all four Organizations on the devnet (not `BANKS=bri`), Docker, kind and Node. It is safe to run again: it rolls a
Deployment only when its image changed, and keeps every secret and the Noto baseline pin.

## What runs

| Namespace | Holds |
|---|---|
| `rd-v2-bi` | BI's frontend, backend and application PostgreSQL; Mock RTGS and Mock D-ETP, each with its own PostgreSQL (spec §3.5) |
| `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca` | that bank's frontend, backend and application PostgreSQL |
| `rd-v2-devnet` | the nodes, as `pnpm devnet:up` made them: `besu-<org>`, `paladin-<org>` (own database and key manager), `ipfs-<org>` |

The nodes are the devnet's own four per-Organization sets, not a second network: the S3 tests keep using them. One backend image and
one frontend image serve every Organization (next to BI's Mock RTGS and Mock D-ETP images; spec §3.1), built from this checkout and loaded into kind
with a content tag. Each backend gets its Organization configuration (`infra/local/organizations/<org>.json`) and the URLs of its
own Paladin, Besu and IPFS node and no other. Frontends are on the kind node, NodePort 31580+100*i* (BI 31580, Bank BRI 31680,
Bank Mandiri 31780, Bank BCA 31880); `s4:up` prints the URLs.

Secrets are made once per namespace and never leave it: `app-db` (database password, `seed-user-password` for the seeded Users)
and, in BI's namespace, `mock-rtgs` and `mock-detp` (database password and API token each). Read a seed password with
`kubectl --context kind-rd-v2-devnet -n rd-v2-bri get secret app-db -o jsonpath='{.data.seed-user-password}' | base64 -d`.

## Isolation (spec §3.3, T7 b)

NetworkPolicy in `rd-v2-devnet` opens each Organization's Paladin RPC (8548, 8549), Besu RPC (8545, 8546) and IPFS RPC (5001) to
that Organization's backend pod and refuses every other pod, in any namespace. Also allowed:

- the nodes' own peers: Paladin transport (9000) between Paladin nodes, Besu p2p (30303) between Besu nodes, the IPFS swarm (4001);
- Paladin to its own Besu node;
- the devnet's Paladin operator to Paladin RPC: it registers the nodes and deploys the baseline contracts through it;
- the host, at its address on Docker network `kind`: the S3 harness and the published ports. A container on that network
  (the Compose overlay in `infra/devnet/compose.yaml`) is refused.

In each Organization namespace the application database answers its own backend only, and Mock RTGS and Mock D-ETP answer BI's backend only.

## Noto baseline

`s4:up` pins the Noto implementation the devnet's chart deployed (spec §3.6 local baseline) in ConfigMap `noto-baseline` in every
Organization namespace: `NOTO_IMPLEMENTATION` (address) and `NOTO_IMPLEMENTATION_CODEHASH` (keccak256 of its runtime bytecode),
passed to every backend. T35 (`pnpm devnet:smoke`) proves it matches upstream v1.0.1-rc.2. A later `s4:up` that finds another
implementation refuses to run. The pin is per devnet: Noto is UUPS, so its runtime bytecode holds its own address.

## Lease guard

`s4:up` deploys BI's `LeaseGuard` once through BI's node (keeper `bi.lease.keeper`, spec §9.6) and pins its address in ConfigMap
`lease-guard` in BI's namespace, passed to BI's backend as `LEASE_GUARD_ADDRESS`. BI's backend refuses to start with a Paladin
node and no lease guard unless `LEASE_GUARD=off`; it walks the startup barrier and renews the lease. A devnet reset needs the
ConfigMap deleted before the next `s4:up`.

## Known gaps

- Besu account permissioning is not configured: the T24 account permissioning sub-test is `NOT_TESTED`, deferred to #124
  (`docs/validation/t24-per-atom-identities.md`).
- The backends run without a peer listener (`PEER_PORT`): no Business Messages between the S4 stacks yet, and no
  `ASSET_REGISTRY_ADDRESS`.
- Node sizing of §10.1 (AC-N07.1, sizing part) is deferred to cluster migration (ADR-0022).
- The one-Organization-stopped test stops Bank BCA's stack, not its devnet nodes, which other S3 runs share.
