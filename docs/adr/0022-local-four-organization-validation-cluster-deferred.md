# Local Four-Organization Validation, Cluster Deferred

The specification placed S4 and S5 on a dedicated RD-v2 deployment on the shared cluster and its Besu network, gated by a capacity assessment, resource allocation and deployment approval (§11.2). That deployment does not exist, and most S4 and S5 items do not need it: a fact-finding pass found 43 of 47 S4/S5 rows provable on a local deployment with four Organizations.

The whole platform is developed and validated on localhost, in the kind cluster `rd-v2-devnet`: BI, Bank BRI, Bank Mandiri and Bank BCA, each with its own Besu node, Paladin node, IPFS node, backend, PostgreSQL and frontend. Migration to the shared cluster is deferred. The seam names stay S1 to S5:

- **S3 Paladin Integration** is the local kind devnet with four Organizations.
- **S4 Multi-Organization E2E** is the local four-Organization deployment in kind: one namespace per Organization holding its stack and its Besu, Paladin and IPFS node, Mock RTGS in BI's namespace, and a NetworkPolicy per §3.3 so a node's RPC is reachable only by its own backend.
- **S5 Performance** runs on localhost and is labelled local characterization. T36 and T37 numbers (Gate C, #113) are not target-hardware numbers.

Local evidence counts `PASSED` for Gate B. An item that only the shared cluster can prove is recorded `NOT_TESTED` with the reason "deferred to cluster migration", and the Gate B result is "Implementation Validated (local)" with those items open. Every other item keeps the non-waivable rules of §11.7: critical integrity, confidentiality, authorization and atomic settlement items must end `PASSED`.

Further rules:

- **Local Noto baseline.** The Noto implementation the devnet's chart deploys is the approved local baseline. Its address and bytecode hash are pinned in configuration, and T35 proves it matches upstream v1.0.0.
- **T24** runs locally: its per-atom identity part. Its Besu account permissioning sub-test (an account allowlist) is `NOT_TESTED`, deferred to #124 (`docs/validation/t24-per-atom-identities.md`). (Amended 2026-12-18 at the checkpoint-2 review: #108 did not configure the allowlist; and by the driving developer.)
- **T4** is measured on the devnet's own Besu settings (100 ms block period, 10 s empty-block period) and labelled local.
- **CI** runs no devnet. S3 and S4 run only on the host's four-Organization devnet (four Besu and Paladin node pairs: BI, Bank BRI, Bank Mandiri, Bank BCA); GitHub CI runs lint, typecheck, unit (S1) and contract (S2) checks only. Gate B evidence comes from local four-Organization runs and is stored in `docs/validation/evidence/`. (Amended 2026-12-18 by the driving developer: the two-Organization `S3 devnet` workflow was removed.)
- **Gate B acceptance (#112)** stays human-led: a person signs acceptance. It runs locally.
- **Nodes in the Organization namespaces.** Each Organization's Besu node, Paladin node (with its own database and key manager) and IPFS node run in its own namespace (`rd-v2-bi`, `rd-v2-bri`, `rd-v2-mandiri`, `rd-v2-bca`), next to its stack; no shared node namespace remains. (Amended 2026-12-18 by the driving developer.)
  - **One Paladin operator per Organization namespace.** The operator chart scopes its operator to its release namespace (a Role, and `WATCH_NAMESPACE` set to that namespace) and documents `attach` mode for a node in another namespace. BI's operator runs in `customnet` mode and deploys the registry and domain contracts from BI's node; each bank's runs in `attach` mode against those addresses. The chart's `PaladinRegistration` signs a node's root registry entry with a node of its own namespace, and the registry accepts root entries from its admin only (BI's `registry.operator`), so BI's node signs each bank's root entry (BI admits the bank) and `devnet.sh` records that transaction on the bank's `PaladinRegistration`; the bank's operator then publishes the bank node's transport as usual. Official images and chart, no fork, no patch.
  - **Besu outside the operator.** The operator's `Besu` resource peers only with Besu nodes of its own namespace, so `devnet.sh` runs each Organization's Besu validator itself, with the configuration the operator generates and the same genesis in every namespace, and each Paladin node uses its own Besu node as its ledger endpoint (`baseLedgerEndpoint: endpoint`, as the chart documents for an existing chain).

## Considered Options

- **Dedicated deployment on the shared cluster now, as §11.2 read**: deferred. It waits on a capacity assessment, resource allocation and deployment approval (RR-19) and on the shared-cluster controls (RR-22, image change control). Only four of 47 S4/S5 rows need it; local validation lets development and Gate B proceed now. The scope moves to a separate migration ticket.

## Consequences

- These items are deferred to cluster migration and recorded `NOT_TESTED`:
  - the node-sizing part of AC-N07.1. §10.1 sizes Besu at 3 CPU / 6 GiB per node, which does not fit four Organizations on a 12 CPU / 22 GB host. The `sequencerManager` part stays and passes locally;
  - the §3.6 check of the shared network's Noto implementation address (`0xca6AbE532ABA748117F9E3E7E487C048A323a953`);
  - RR-22 shared-cluster administrator reach;
  - cluster capacity (RR-19), shared-Besu namespaces, cluster secrets and kubeconfig restriction, and Paladin image change control on the shared cluster.
- T7 (b) runs locally against the NetworkPolicy of the S4 deployment, so Gate B no longer needs the shared cluster for it.
- "Implementation Validated (local)" is not "Implementation Validated": the deferred items stay open until the migration ticket closes them.
- Performance results describe one host running four Organizations, not the §10.2 target hardware.
- #108 becomes the local four-Organization deployment; the old shared-cluster scope moves to the migration ticket.
- Decided by the driving developer on 2026-12-18 during spec #71.
