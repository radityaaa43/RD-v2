# Local Paladin devnet

An isolated kind cluster for S3 Paladin integration tests (spec §11.2): a Besu QBFT network with chain id 1337 and one Besu, Paladin and IPFS node for each Organization, in that Organization's own namespace, at the ADR-0015 platform baseline (spec §3.6).

```sh
pnpm devnet:up       # BI, Bank BRI, Bank Mandiri, Bank BCA: wait for the nodes and the baseline contracts (first run about 10 minutes)
pnpm devnet:smoke    # S3 tests (apps/backend/s3), after checking the §10.1 configuration on every node; needs forge
pnpm devnet:smoke --no-file-parallelism s3/devnet.test.ts   # only the S3 files named
pnpm devnet:down     # delete the cluster and everything in it
BANKS=bri pnpm devnet:up   # smaller devnet: BI and Bank BRI only; BANKS lists the bank nodes, "bri mandiri bca" by default
```

Host ports and genesis validators are fixed when the cluster is created. To add a bank, run `pnpm devnet:down` first; `up` refuses
a running devnet that lacks one of the requested nodes.

Requires kind, kubectl, helm, Node, Docker and Foundry (`forge` builds the S3 contract fixtures). Every image is public: no registry login.

## What runs

Each Organization's nodes run in its own namespace of the kind cluster `rd-v2-devnet`: `rd-v2-bi`, `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca` (ADR-0022). The local four-Organization deployment (`infra/s4`) adds each Organization's stack to the same namespace. Per Organization:

| Workload | What |
|---|---|
| `besu-<org>` | its Besu QBFT validator; the four peer by static node list across the namespaces and share one genesis (ConfigMap `besu-genesis` in each namespace). Node key in Secret `besu-<org>-id`, made once and kept |
| `paladin-<org>` | its Paladin node, with its own sidecar PostgreSQL and its own key manager (`autoHDWallet`, seed in Secret `<org>.keys`), on its own Besu node; transport mTLS certificate in Secret `paladin-<org>-mtls`, self-signed |
| `paladin-operator` | the Paladin operator of that namespace: the chart's operator watches its own namespace only |
| `ipfs-<org>` | its kubo node in the private swarm (below) |

BI's operator runs the chart in `customnet` mode: it deploys the registry and the Noto, Pente and Zeto factory contracts from BI's node. Each bank's operator runs it in `attach` mode against those addresses. The registry takes root entries from its admin only, BI's `registry.operator`, while the chart signs a node's root entry with a node of the node's own namespace: so `up` has BI's node register each bank node (BI admits the bank) and records that transaction on the bank's `PaladinRegistration`, whose operator then publishes the bank node's transport itself. The operator's `Besu` resource peers only inside one namespace, so the devnet runs Besu itself, with the configuration the operator would generate; each Paladin node uses its own Besu node as its ledger endpoint.

A devnet made before the nodes moved into the Organization namespaces (all of them in `rd-v2-devnet`) needs `pnpm devnet:down` and `up`.

| Baseline item | Value |
|---|---|
| Paladin image | official release v1.0.1-rc.2, unmodified (a pre-release, ADR-0015): `lfdecentralizedtrust/paladin:v1.0.1-rc.2@sha256:bf3c7bf9…` (built from `LFDT-Paladin/paladin@67b3c0cf3`) |
| operator | chart and CRDs `paladin-operator` 1.0.1-rc.2, image `lfdecentralizedtrust/paladin-operator:v1.0.1-rc.2@sha256:d23f40c2…` |
| SDK | `@lfdecentralizedtrust/paladin-sdk` 1.0.1-rc.2, exact, in `apps/backend` |
| contracts | the smart contract deployments of operator chart 1.0.1-rc.2 |
| Besu | `hyperledger/besu:25.8.0` by digest; QBFT, chain id 1337 |
| runtime configuration | the `sequencerManager` block of spec §10.1 on every node; `devnet:smoke` checks it in the configuration the operator generated |

Ports are on 127.0.0.1 only. Organization *i* gets Paladin RPC 35548+100*i* and Besu RPC 35545+100*i* (BI 35548 and 35545, Bank BRI 35648 and 35645, Bank Mandiri 35748 and 35745, Bank BCA 35848 and 35845). The NodePorts inside the cluster are 4000 lower.

## Private IPFS swarm

One kubo node per Organization (`ipfs-bi`, `ipfs-bri`, ...), image `ipfs/kubo:v0.38.2` by digest, each with its own volume (spec §2.10). They share one swarm key, the Secret `ipfs-swarm-key` in every Organization namespace, made once by `up` and kept: with `LIBP2P_FORCE_PNET` no node without it can connect. The bootstrap list is empty, AutoConf and delegated routing are off, and the gateway is disabled; every node peers with the others by peer id (`Peering.Peers`), at `ipfs-<org>.rd-v2-<org>.svc.cluster.local`. Only the HTTP RPC leaves the cluster: Organization *i* at NodePort 31551+100*i* (BI 31551, Bank BRI 31651, Bank Mandiri 31751, Bank BCA 31851). It is not published on 127.0.0.1, so a devnet created before the swarm gains it with `up`, without a new cluster: from the host, use the kind node's address on Docker network `kind` (`up` prints it); the backends use `rd-v2-devnet-control-plane`.

## CI

GitHub CI runs no devnet (ADR-0022). Run S3 on this host with `pnpm devnet:smoke [s3 file ...]` and S4 with `pnpm s4:smoke`.

- **The devnet lock.** The scripts take one host-wide lock (`RDV2_DEVNET_LOCK`, default `/tmp/rd-v2-devnet.lock`). S3 files share it, so several S3 runs go in parallel. `up`, S4, the whole S3 suite, `bi-outage` and `upstream-defects` take it alone. `vitest` collects `s3/` and `s4/` only under that lock; a bare `vitest run` runs S1.
- **What to run.** After a change, run the S3 files it touches, and leave files that already passed on unchanged code. The whole suite runs once, at the final review. Each file deploys its own contracts and databases, because its tests change ledger state.

## Isolation

- The script calls kubectl and helm only with the `kind-rd-v2-devnet` context. It never uses your current context.
- The devnet has its own genesis and Besu validators and no peer outside the cluster. It is not connected to any other track's Paladin or Besu network, and it never touches the shared nodes `paladin-node1` to `paladin-node4`.
- Each backend is the sole RPC client of its own node: `compose.yaml` here gives each of the four backends only its own node's URL (`PALADIN_URL`). Both backends join kind's shared Docker network `kind` to reach the node, so on that network they can reach each other and every NodePort. Run it with `docker compose -f infra/local/compose.yaml -f infra/devnet/compose.yaml up --build --detach`; each backend logs its node's health on start. Configuration is the only boundary for these Compose backends. The local four-Organization deployment (`infra/s4`, `pnpm s4:up`) runs the backends in the cluster and adds NetworkPolicy to every Organization namespace: each node's RPC opens to its own Organization's backend, that namespace's operator and the host only (spec §3.3), so once it is applied the Compose backends on network `kind` are refused.

## Sizing, from actual use

Spec §10.1 sets the Paladin sizing at 4 CPU / 8 GiB. The operator gives node containers no resources, so the LimitRange `node-sizing` in every Organization namespace sets these values for every container that names none (the S4 stack's containers name their own):

- limits: 4 CPU / 8 GiB, the §10.1 Paladin figure. Besu gets the same ceiling, not its §10.1 3 CPU / 6 GiB, because one LimitRange covers both.
- requests: 100m CPU / 512 MiB, from the use measured below.

Measured on 2026-12-18 with BI and Bank BRI, idle, after the baseline contracts deployed (working set, `crictl stats`):

| Container | Memory |
|---|---|
| Paladin | ~160 MiB each |
| Paladin sidecar PostgreSQL | 35-50 MiB each |
| Besu | ~410 MiB each |
| operator | ~31 MiB |
| whole kind node, Kubernetes included | 2.8 GiB, ~24% of one CPU |

With three Organizations the whole kind node used 3.6 GiB; with the default four (BI, Bank BRI, Bank Mandiri, Bank BCA), 4.1 GiB. AC-N07.1 on
the devnet means the `sequencerManager` block; the sizing follows actual use (spec §11.2).

## Known gaps

- The operator chart also deploys the Zeto contracts. v2 does not use them.
- The contract baseline is the chart's. T35 matches the deployed Noto implementation to its source on every `devnet:smoke`; the
  provenance record of every deployed artifact is checked there too (AC-N06.1). Results: `docs/validation/platform-checks.md`.
- The S3 deployment tests deploy their own `AssetRegistry` per run, so runs leave contracts on the devnet chain and never meet each other.
