# Local four-Organization deployment (S4)

The S4 seam of spec §11.2 on localhost (ADR-0022): BI, Bank BRI, Bank Mandiri and Bank BCA each run their own stack in the kind
cluster of the devnet, in their own namespace, next to their own Besu, Paladin and IPFS node.

```sh
pnpm devnet:up   # the nodes: one Besu, Paladin and IPFS node per Organization (infra/devnet)
pnpm s4:up       # build the images, deploy or update every Organization's stack and every Organization namespace's NetworkPolicy
pnpm s4:smoke    # S4 tests (apps/backend/s4): topology, own nodes, nothing shared, ledger contracts, Business Messages, T7 (b),
                 # one Organization stopped (its stack and its nodes), and the multi-Organization use-case suite of #111
pnpm s4:smoke s4/rd.test.ts   # only the S4 files named
pnpm s4:reset    # after a contract change: empty the application databases, then s4:up with fresh ledger contracts
```

The use-case suite (`docs/validation/multi-org-e2e.md`) drives every RD and DFABI use case through the deployed frontends as
the seeded Users, each bank on its own stack and node and Bank BCA as the non-party, and checks the five perspectives of spec
§11.1 (5). It uses synthetic data named after the run, needs about three hours, and changes the deployment while it runs (it
cuts Business Message routes with NetworkPolicy, kills and scales backends, and moves a test Series' dates in AssetRegistry).
On a devnet with fewer than four Organizations (CI runs two) each of its files skips with a message.

`s4:up` needs all four Organizations on the devnet (not `BANKS=bri`), Docker, kind, Node, openssl and Foundry. It is safe to run
again: it rolls a Deployment only when its image or pinned configuration changed, and keeps every secret, the Noto baseline pin and
the ledger contracts. Run both, `s4:reset` and `s4:smoke`, under the exclusive devnet lock: the outage test stops Bank BCA's nodes.

## What runs

| Namespace | Holds |
|---|---|
| `rd-v2-bi` | BI's frontend, backend and application PostgreSQL; Mock RTGS and Mock D-ETP, each with its own PostgreSQL (spec §3.5) |
| `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca` | that bank's frontend, backend and application PostgreSQL |

Each namespace also holds that Organization's nodes, as `pnpm devnet:up` made them: `besu-<org>`, `paladin-<org>` (own database
and key manager), `ipfs-<org>` and the namespace's Paladin operator. They are the devnet's own four per-Organization sets, not a
second network: the S3 tests keep using them. One backend image and
one frontend image serve every Organization (next to BI's Mock RTGS and Mock D-ETP images; spec §3.1), built from this checkout and loaded into kind
with a content tag. Each backend gets its Organization configuration (`infra/local/organizations/<org>.json`) and the URLs of its
own Paladin, Besu and IPFS node and no other, and runs its Business Message listener (`PEER_PORT` 8443). Frontends are on the kind node, NodePort 31580+100*i* (BI 31580, Bank BRI 31680,
Bank Mandiri 31780, Bank BCA 31880); `s4:up` prints the URLs.

Secrets are made once per namespace and never leave it: `app-db` (database password, `seed-user-password` for the seeded Users),
`peer-identity` (the backend's self-signed mTLS certificate and key for Business Messages, its Ed25519 message signing key and
that key's public part; no shared CA) and, in BI's namespace, `mock-rtgs` and `mock-detp` (database password and API token each).
ConfigMap `peers` holds the backend's peer file, rebuilt by every `s4:up`: every other Organization's backend URL
(`https://backend.rd-v2-<org>.svc.cluster.local:8443`), pinned certificate and message signing key. Read a seed password with
`kubectl --context kind-rd-v2-devnet -n rd-v2-bri get secret app-db -o jsonpath='{.data.seed-user-password}' | base64 -d`.

## Isolation (spec §3.3, T7 b)

Every Organization namespace refuses all incoming traffic (`default-deny`) except what a policy admits:

- the frontend, from anywhere: it is the users' entry (NodePort);
- the backend: HTTP (3000) from its own frontend; its Business Message listener (8443) from the other Organizations' backends;
- Paladin RPC (8548, 8549), Besu RPC (8545, 8546) and IPFS RPC (5001): from that Organization's backend only, plus the
  namespace's Paladin operator to Paladin RPC (it registers the node and deploys contracts through it), Paladin to its own Besu
  node, and the host at its address on Docker network `kind` (the S3 harness and the published ports). A container on that
  network (the Compose overlay in `infra/devnet/compose.yaml`) is refused;
- across the four Organization namespaces, the nodes' peer ports only: Paladin transport (9000) between Paladin nodes, Besu p2p
  (30303) between Besu nodes, the IPFS swarm (4001) between IPFS nodes;
- the application database from its own backend only; Mock RTGS and Mock D-ETP from BI's backend only.

So a bank's backend never reaches another Organization's Paladin, Besu or IPFS RPC or database, and another Organization's
Paladin node reaches a Paladin node's transport but not its RPC (`apps/backend/s4/isolation.test.ts`).

## Ledger contracts

The first `s4:up` on a chain deploys the AssetRegistry, SettlementDeadlineGuard, RestrictedAtomFactory (admitted to the registry
with two keys), LeaseGuard (keeper `bi.lease.keeper`), MandateGuard and AwardPayments from BI's node with BI's Signing
Identities (`apps/backend/s4/ledger-contracts.ts`) and keeps their addresses in ConfigMap `ledger-contracts` in every
Organization namespace: `ASSET_REGISTRY_ADDRESS`, `SETTLEMENT_GUARD_ADDRESS` and `ATOM_FACTORY_ADDRESS` for every backend, and
`LEASE_GUARD_ADDRESS`, `MANDATE_GUARD_ADDRESS` and `AWARD_PAYMENTS_ADDRESS` for BI's only (it renews the lease, spec §9.6, and
deploys the hooks that use the other two). Deployed code never changes, and the RD Asset Instance is reused too. So `s4:up`
records a hash of these contracts, `RdCoreHook` and `RdServicing` on BI's ConfigMap, and refuses when the checkout's differ: the tests would pass against the old code. Then run
`pnpm s4:reset`. It empties every application database (Mock RTGS and Mock D-ETP too), drops ConfigMap `ledger-contracts` and
runs `s4:up`; the first S4 test that needs RD deploys it again. The nodes, Secrets and Noto baseline pin stay. If it is
interrupted, run it again. A changed `DfabiCoreHook` or `CashflowModule` needs no reset, only `s4:up`: each run deploys its own
Series. Nor does a changed `RdPolicy` or `RdObligation`: the first S4 test that needs RD replaces the module in use, as two
persons at BI would (ADR-0025), after the 30 seconds of notice this deployment asks for.

Between `s4:up` with a build that brings a new module and that replacement, the backends run with the earlier module, and what
only the new one knows is refused. That is acceptable here, because nobody uses this RD. Once an RD is in real use, every build
has to work with the module in use and with the next one (ADR-0025).

A later `s4:up` on a chain without them (a new devnet) refuses until `ledger-contracts` and `noto-baseline` are deleted in every
Organization namespace.

## Noto baseline

`s4:up` pins the Noto implementation the devnet's chart deployed (spec §3.6 local baseline) in ConfigMap `noto-baseline` in every
Organization namespace: `NOTO_IMPLEMENTATION` (address) and `NOTO_IMPLEMENTATION_CODEHASH` (keccak256 of its runtime bytecode),
passed to every backend. T35 (`pnpm devnet:smoke`) proves it matches upstream v1.0.1-rc.2. A later `s4:up` that finds another
implementation refuses to run. The pin is per devnet: Noto is UUPS, so its runtime bytecode holds its own address.

## Known gaps

- Besu account permissioning is not configured: the T24 account permissioning sub-test is `NOT_TESTED`, deferred to #124
  (`docs/validation/t24-per-atom-identities.md`).
- Node sizing of §10.1 (AC-N07.1, sizing part) is deferred to cluster migration (ADR-0022).
