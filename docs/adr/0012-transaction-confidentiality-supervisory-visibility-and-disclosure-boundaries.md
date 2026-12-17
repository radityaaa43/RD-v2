# Transaction Confidentiality, Supervisory Visibility and Disclosure Boundaries

The sandbox keeps amounts, holdings and transaction details confidential from every non-counterparty, while BI sees all ledger activity because it notarizes every Asset Instance. That notary view is BI's supervisory channel: we add no observer node, which would only become another endorsement dependency if it joined a hook group. BI's own staff are split by Business Role, so operators see BI's business and supervisors see the rest, with supervisory access audited; this is an application control, and BI's node administrator remains a trusted boundary. BI has no automatic access to banks' negotiations or application databases.

We do not claim anonymity. Anyone with a Besu node sees sender addresses, target contracts, calldata, events and timing. To keep public atoms from naming Wallets, each atom uses fresh per-atom executor and canceller identities whose mapping stays private, which gives transaction-level pseudonymity only: timing, funding and correlation across only four Organizations can still reveal parties. Leaks outside the ledger are closed by policy: the sandbox uses synthetic business data only, logs carry correlation ids and statuses but never amounts, Wallet mappings or payloads, and each Organization keeps its own logs.

## Considered Options

- **Dedicated BI or auditor observer node in each hook group**: rejected; it adds an endorser to every operation and duplicates what the notary already sees.
- **Wallet identities as atom executors**: rejected; they publicly link each settlement to a bank Wallet.
- **Shared log aggregator**: rejected; it would centralize confidential operational data.

## Consequences

- The specification lists the residual privacy risks and requires privacy acceptance tests from five perspectives (sending bank, receiving bank, BI as notary, non-party bank, Besu observer).
- Per-atom identities must work under the cluster's Besu account permissioning and key manager; this is still to be tested.
