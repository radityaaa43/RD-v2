# Local Paladin devnet

An isolated kind cluster for S3 Paladin integration tests (spec §11.2): a Besu QBFT network with chain id 1337 and one Paladin node for each Organization, at the ADR-0015 platform baseline (spec §3.6).

```sh
pnpm devnet:up       # BI, Bank BRI, Bank Mandiri, Bank BCA: wait for the nodes and the baseline contracts (first run about 10 minutes)
pnpm devnet:smoke    # S3 tests: §10.1 configuration on every node, the Paladin adapter against each node, the upstream defect
                     # checks T33 and T34-A, Noto against its source (T35), the provenance record (AC-N06.1), the IPFS swarm
                     # and the RD deployment saga; needs forge
pnpm devnet:down     # delete the cluster and everything in it
BANKS=bri pnpm devnet:up   # smaller devnet: BI and Bank BRI only; BANKS lists the bank nodes, "bri mandiri bca" by default
```

Host ports and genesis validators are fixed when the cluster is created. To add a bank, run `pnpm devnet:down` first; `up` refuses
a running devnet that lacks one of the requested nodes.

Requires kind, kubectl, helm, Node, Docker and Foundry (`forge` builds the S3 contract fixtures). You also need a `docker login ghcr.io` that can pull the private Paladin fork image. Only that login goes into the cluster, as the pull secret `ghcr-pull`.

## What runs

All of it runs in namespace `rd-v2-devnet` of the kind cluster `rd-v2-devnet`. One Besu validator and one Paladin node run per Organization (`besu-bi`, `paladin-bi`, `besu-bri`, `paladin-bri`, ... `besu-bca`, `paladin-bca`): four Besu validators and four Paladin nodes by default, next to the Paladin operator. Each Paladin node keeps its own sidecar PostgreSQL and its own key manager (`autoHDWallet`). The operator chart in `customnet` mode deploys the registry and the Noto, Pente and Zeto factory contracts from BI's node.

| Baseline item | Value |
|---|---|
| Paladin image | `ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa37eb6d4e9312e61a704dbd2c179901f01d2b3ae17713c2711c77` (fork `89e34e2c8`) |
| operator | chart `paladin-operator` 1.0.0, image `lfdecentralizedtrust/paladin-operator:v1.0.0@sha256:e778ee81…` |
| SDK | `@lfdecentralizedtrust/paladin-sdk` 1.0.0, exact, in `apps/backend` |
| contracts | the smart contract deployments of operator chart 1.0.0 |
| Besu | `hyperledger/besu:25.8.0` by digest; QBFT, chain id 1337 |
| runtime configuration | the `sequencerManager` block of spec §10.1 on every node; `devnet:smoke` checks it in the configuration the operator generated |

Ports are on 127.0.0.1 only. Organization *i* gets Paladin RPC 35548+100*i* and Besu RPC 35545+100*i* (BI 35548 and 35545, Bank BRI 35648 and 35645, Bank Mandiri 35748 and 35745, Bank BCA 35848 and 35845). The NodePorts inside the cluster are 4000 lower.

## Private IPFS swarm

One kubo node per Organization (`ipfs-bi`, `ipfs-bri`, ...), image `ipfs/kubo:v0.38.2` by digest, each with its own volume (spec §2.10). They share one swarm key, the Secret `ipfs-swarm-key`, made once by `up` and kept: with `LIBP2P_FORCE_PNET` no node without it can connect. The bootstrap list is empty, AutoConf and delegated routing are off, and the gateway is disabled; every node peers with the others by peer id (`Peering.Peers`). Only the HTTP RPC leaves the cluster: Organization *i* at NodePort 31551+100*i* (BI 31551, Bank BRI 31651, Bank Mandiri 31751, Bank BCA 31851). It is not published on 127.0.0.1, so a devnet created before the swarm gains it with `up`, without a new cluster: from the host, use the kind node's address on Docker network `kind` (`up` prints it); the backends use `rd-v2-devnet-control-plane`.

## CI

The workflow `S3 devnet` (`.github/workflows/s3-devnet.yml`) runs `devnet:up` and `devnet:smoke` with BI and Bank BRI on every pull request that touches the adapter, the S3 tests or this folder, on `main`, and on demand. It pulls the Paladin image with the secret `GHCR_READ_TOKEN`: run `infra/devnet/setup-ci-secret.sh` to set it, and again when the token expires.

## Isolation

- The script calls kubectl and helm only with the `kind-rd-v2-devnet` context. It never uses your current context.
- The devnet has its own genesis and Besu validators and no peer outside the cluster. It is not connected to any other track's Paladin or Besu network, and it never touches the shared nodes `paladin-node1` to `paladin-node4`.
- Each backend is the sole RPC client of its own node: `compose.yaml` here gives each of the four backends only its own node's URL (`PALADIN_URL`). Both backends join kind's shared Docker network `kind` to reach the node, so on that network they can reach each other and every NodePort. Run it with `docker compose -f infra/local/compose.yaml -f infra/devnet/compose.yaml up --build --detach`; each backend logs its node's health on start. Configuration is the only boundary for these Compose backends. The local four-Organization deployment (`infra/s4`, `pnpm s4:up`) runs the backends in the cluster and adds NetworkPolicy here: each node's RPC opens to its own Organization's backend, the operator and the host only (spec §3.3), so once it is applied the Compose backends on network `kind` are refused.

## Sizing, from actual use

Spec §10.1 sets the Paladin sizing at 4 CPU / 8 GiB. The operator gives node containers no resources, so the LimitRange `node-sizing` sets these values for every container in the namespace:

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
