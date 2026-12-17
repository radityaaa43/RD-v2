# Security Threat Model, Trust Boundaries and Residual Risk Acceptance

v2's trust model is mutually distrustful participants with a trusted central bank operator. Banks, their backends and their node administrators are untrusted, and the ledger rules protect each bank against the others. BI, as notary, policy authority, operator and supervisor, is trusted, and its node administrator is the security boundary. The ledger gives no independent protection against BI misuse in five areas: false RD funding confirmations, misused notary or hook-group authority, mismatched Entitlement roots across Pente groups, misused policy administration, and an unauthorized Noto upgrade. Reconciliation and audit trails detect such misuse only while their sources stay accurate. They are detective controls, not cryptographic prevention, and that is accepted for the sandbox.

Every hook follows one security standard: authenticate the notary on protocol-facing entry points, never authorize on `sender` or `data` alone, allow no generic or upgrade calls, use no unguarded upstream lock mutators, consume each authorization once, and keep every asset hook group BI-only. Each rule is proven by negative tests. Keys follow a sandbox lifecycle with no shared CA. A compromised Wallet key is frozen, not migrated, and a compromised notary key retires its Asset Instance.

Validation separates gates that cannot be waived from risks that can be accepted. Unauthorized mint or state transition, double spending, broken atomicity, private data disclosure and lost finality require a fix if a test shows them. Metadata correlation, availability limits, manual rotation and the trusted administrator are recorded in a risk register and accepted by the driving developer, for the synthetic-data sandbox only. An untested or inconclusive result never counts as passed.

## Considered Options

- **Treat the BI backend as fully trusted and unattackable**: rejected; it is a trusted component that can be compromised, and the spec must say so.
- **Allow written acceptance for any failed security test**: rejected for integrity and confidentiality breaches.
- **Shared CA for mTLS and message keys**: rejected; it adds a central component the sandbox does not need.

## Consequences

- Independent funding attestation is the path to reducing trust in BI's backend in a later version.
- This acceptance is not a Bank Indonesia security approval for production.
