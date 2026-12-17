# Dynamic Asset Deployment and Immutable Contract Module Composition

Each Series, and the one live RD, becomes its own Asset Instance: a dedicated notary Signing Identity, a BI-only Pente group holding a reusable core policy hook plus exactly one Contract Module (Discount for SRBI, Fixed Coupon for SBN, and a Cash Module for RD only if the core hook does not already cover it), and a Noto token in hooks mode. The core hook is the only policy entry point; the module is bound at deployment, traceable by version and artifact hash, and never swapped: a new module version applies only to new Series. Asset Instances share nothing on-ledger except public contracts: an `AssetRegistry` that every Organization's backend listens to for discovery, plus the atom factory and deadline guard. The registry is a directory, never a source of ownership truth, and a status change there alone never activates or stops an instance. `bi.asset.registrar` writes registrations, metadata and status under maker-checker; an instance's bound group address may only move its own entry from `DEPLOYED` to `ACTIVE`, in the transaction that activates the hook. Registry and hook lifecycle must agree; if either update fails, the instance does not proceed with operations that depend on the change.

BI's backend deploys through an idempotent, resumable saga gated by maker-checker (and, for SBN, a simulated Issuer Representative), only once contractual terms are final: the Series' ICMA BDT v2.1 document is generated, validated against the official XSDs, approved and pinned to private IPFS first, then the contracts are deployed and the CID bound in the registry. The BDT therefore holds approved terms only, with no contract addresses, mint time or synthetic ISIN, so finishing a deployment never changes its CID. Reopening adds a Tranche to the same instance with its own approved cap. On-ledger data is limited to what contracts must read: registry fields per Asset Instance (Series code, terms version and CID, module version, bound Noto, group and hook addresses, status, and for bond Series a `tradingCutoff`, the maturity date and an optional Record Date freeze window), policy state in Pente (a per-Wallet freeze stays private there), ownership in Noto; coupon formulas and other terms stay off-ledger.

## Considered Options

- **One configurable hook (A)**: rejected; policy complexity grows with every feature in one contract.
- **Specialized hook variants per capability set (C)**: rejected; duplicated code and variant sprawl.
- **Hook group shared by several Asset Instances**: rejected; one sequencer for all, and any contract in the group could move another instance's token.
- **Pin the BDT after deployment, with addresses**: rejected; it yields a second CID for unchanged terms.

## Consequences

- Retries must never produce two active Asset Instances for one Series; abandoned partial deployments stay inactive and unregistered.
- Deployment order has no cycle, because Noto fixes its group and hook addresses at deploy: Pente group, module and core hook, Noto, a one-time `bindNoto`, registry entry as deployed, then activation. The hook refuses every operation until activated.
- Noto stays technically upgradeable (UUPS, authorized by its notary, which in hooks mode is the hook group), so its immutability is policy-enforced, not technical: v2 has no upgrade path, nothing may be deployed into an active hook group, hooks and modules never forward arbitrary calls, and every Organization checks the implementation address and bytecode hash against the deployment baseline. A bug is fixed only in a new Asset Instance; ownership migration is out of scope. The module binding is technical only while the Noto implementation stays unchanged.
- An unauthorized implementation change marks the Asset Instance `COMPROMISED` and blocks new operations in every backend; a hook pause is best effort, since a compromised group may ignore it. `COMPROMISED` is a security-incident status, distinct from `RETIRED`, the business end of life: the public settlement guard refuses pending atoms of that instance, cancel and recovery stay open, supply may be non-zero, the last clean reconciliation snapshot is investigation evidence rather than ownership, and resolution is a manual incident process outside v2; it becomes `RETIRED` only if supply is proven zero.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): registry write authority and fields (maturity date, freeze window per ADR-0010 and ADR-0011); `COMPROMISED` versus `RETIRED`.
