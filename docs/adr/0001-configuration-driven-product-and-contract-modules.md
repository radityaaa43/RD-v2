# Configuration-Driven Product Management with Versioned Contract Modules

BI must be able to create new fixed-income Products (SRBI, SBN, and later others the ICMA Bond Data Taxonomy v2.1 can describe) from its UI without writing a new smart contract each time. We decided that a **Product** is business configuration that selects from a set of versioned, pre-approved **Contract Modules**, rather than a hard-coded contract per Product or arbitrary contracts deployed from the UI. This keeps the deployable code small, reviewed and reused, keeps governance over what can run on the ledger, and lets BI add Products by configuration alone.

## Considered Options

- **Hard-coded Products**: one contract design per Product. Rejected: every new Product needs development and audit, and SRBI and SBN would diverge in code although they differ only in configuration and role holders.
- **Arbitrary smart contract deployment from the UI**: rejected: no review or approval boundary, so policy enforcement could be weakened by any new deployment.
- **Configuration-driven Products on versioned Contract Modules**: chosen.

## Consequences

- A new Product needs no code change while existing Contract Modules cover its behavior. A new capability (for example floating rate, amortizing, callable or putable) still needs a new module, with development and validation. `InterestType` is not the only extensibility dimension: lifecycle and repayment traits are separate ones.
- Creating a Product deploys nothing. An **Asset Instance** (Noto token, Pente policy binding, Besu addresses) is deployed per **Series**, when the Series is approved for the ledger.
- Each Series is bound to the terms version and the Contract Module version it was issued with. Changing a Product never changes a Series already issued.
- How modules are composed on the ledger (one configurable hook, composable policy modules, or specialized hook variants) is not decided here; it belongs to the ticket [Dynamic asset and instrument series deployment](https://github.com/radityaaa43/RD-v2/issues/10).
