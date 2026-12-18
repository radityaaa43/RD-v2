# Local four-Organization deployment (S4)

Results of the S4 deployment checks of issue #108 (spec §3.1, §3.3, §3.6, §10.1, §11.2; ADR-0022), recorded under the result rules
of spec §11.7.

- **Where:** the local four-Organization deployment (`infra/s4`) in the kind cluster `rd-v2-devnet`: one namespace per
  Organization (`rd-v2-bi`, `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca`) against the devnet's own nodes in `rd-v2-devnet`.
- **When:** 2026-12-18.
- **How to re-run:** `pnpm s4:up`, then `pnpm s4:smoke`, which runs `apps/backend/s4/` and writes fresh evidence to
  `apps/backend/s4/evidence/`. The evidence of this run is in `evidence/108/`.

| ID | Result | Finding |
|---|---|---|
| T7 (b) | `PASSED` (local) | each Paladin node answers its own backend (`transport_nodeName` = its Organization) and refuses the three other backends, its own Organization's frontend and a pod of another namespace; Besu RPC, IPFS RPC and the application database refuse every other Organization's backend. Evidence: `evidence/108/T7b-<org>.json` |
| AC-N03.1 | `PASSED` (local) | each namespace holds only its own frontend, backend and PostgreSQL (BI's also Mock RTGS and Mock D-ETP, each with its own PostgreSQL); no setting names another Organization's namespace; every database password differs; every Paladin transport certificate is self-signed and its own; with Bank BCA's stack stopped, BI, Bank BRI and Bank Mandiri serve their users and reach their own node |
| AC-N07.1 | `sequencerManager` part `PASSED` (local); sizing part `NOT_TESTED`, deferred to cluster migration | the four Paladin nodes run the §10.1 block |
| §3.6 local Noto baseline | pinned | `noto-baseline` in every Organization namespace: the chart's Noto implementation and the keccak256 of its runtime bytecode, matching the deployed code read through each Organization's own Besu node. Evidence: `evidence/108/noto-baseline.json` |
| Backends on their own nodes | shown | each backend logged its own node's health on start (`node` = its Organization). Evidence: `evidence/108/backend-start-<org>.json` |

The host, where the S3 harness runs, keeps its access to every node: S3 tests call node RPC directly (spec §11.2). Inside the
cluster, only the Organization's own backend, the devnet's Paladin operator and the nodes' own peers reach a node.

Not covered here: Besu account permissioning. The T24 account permissioning sub-test is `NOT_TESTED`, deferred to #124
(`t24-per-atom-identities.md`).
