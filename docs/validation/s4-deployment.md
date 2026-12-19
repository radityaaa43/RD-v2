# Local four-Organization deployment (S4)

Results of the S4 deployment checks of issue #108 (spec §3.1, §3.3, §3.6, §10.1, §11.2; ADR-0022), recorded under the result rules
of spec §11.7.

- **Where:** the local four-Organization deployment (`infra/s4`) in the kind cluster `rd-v2-devnet`: one namespace per
  Organization (`rd-v2-bi`, `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca`), each holding that Organization's stack and its own Besu,
  Paladin and IPFS node (ADR-0022), on official Paladin v1.0.1-rc.2.
- **When:** 2026-12-18. Run again on 2026-12-19 on the integration tip `2c16fc0`, after fresh ledger contracts were deployed
  ([final-verification.md](final-verification.md)): every file passed.
- **How to re-run:** `pnpm s4:up`, then `pnpm s4:smoke`, which runs `apps/backend/s4/` and writes fresh evidence to
  `apps/backend/s4/evidence/`. The evidence of the latest run is in `evidence/108/`.

| ID | Result | Finding |
|---|---|---|
| T7 (b) | `INCONCLUSIVE`, with a recorded exception | Exception, against §3.3 "opens node RPC to that backend only": the host keeps RPC access to every node, and each namespace's Paladin operator reaches its own node (see below). §11.7 has no `PASSED` with an exception, and an authorization item cannot be excepted by risk acceptance. Otherwise: each Paladin node answers its own backend (`transport_nodeName` = its Organization) and refuses the three other backends, its own Organization's frontend and IPFS node, and a pod of another namespace; Besu RPC, IPFS RPC and the application database refuse every other Organization's backend; another Organization's Paladin node reaches a Paladin node's transport but neither its RPC nor its Besu node's RPC. Evidence: `evidence/108/T7b-<org>.json`, `evidence/108/node-peers-<org>.json` |
| AC-N03.1 | `PASSED` (local) | each namespace holds only its own frontend, backend, PostgreSQL, Besu, Paladin and IPFS node and Paladin operator (BI's also Mock RTGS and Mock D-ETP, each with its own PostgreSQL); no setting names another Organization's namespace; every database password differs; every Paladin transport certificate is self-signed and its own; with Bank BCA's stack and its Besu, Paladin and IPFS node stopped, BI, Bank BRI and Bank Mandiri serve their users and reach their own node, and the chain goes on |
| Ledger contracts | configured | every backend has the AssetRegistry, SettlementDeadlineGuard and RestrictedAtomFactory deployed once on the chain, BI's backend also the LeaseGuard; code present at each address through each Organization's own Besu node. Evidence: `evidence/108/ledger-contracts.json` |
| Business Messages | shown | each backend's peer listener admits every other Organization's backend over mTLS (an unknown message answers 404, not 401). Evidence: `evidence/108/peer-listener-<org>.json` |
| AC-N07.1 | `sequencerManager` part `PASSED` (local); sizing part `NOT_TESTED`, deferred to cluster migration | the four Paladin nodes run the §10.1 block |
| §3.6 local Noto baseline | pinned | `noto-baseline` in every Organization namespace: the chart's Noto implementation and the keccak256 of its runtime bytecode, matching the deployed code read through each Organization's own Besu node. Evidence: `evidence/108/noto-baseline.json` |
| Backends on their own nodes | shown | each backend logged its own node's health on start (`node` = its Organization). Evidence: `evidence/108/backend-start-<org>.json` |

The host, where the S3 harness runs, keeps its access to every node: S3 tests call node RPC directly (spec §11.2). Inside the
cluster, only the Organization's own backend, its namespace's Paladin operator and the nodes' own peers (on their peer ports)
reach a node.

Not covered here: Besu account permissioning. The T24 account permissioning sub-test is `NOT_TESTED`, deferred to #124
(`t24-per-atom-identities.md`).
