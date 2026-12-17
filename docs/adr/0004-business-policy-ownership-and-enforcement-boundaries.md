# Business Policy Ownership and Enforcement Boundaries

Status: accepted; the security parts are conditional until the live validation checks pass, including the transport tests.

v2 has no OPA, no external policy engine and no custom RPC authorizer plugin. Rules that decide whether an asset movement is valid (minting authority, eligibility, BI's RD limits, freeze and pause, sen precision, denomination, supply cap, Maturity and Retirement status) are enforced by Pente hooks on the BI notary (Maturity by BI-set status plus a Besu-time guard that refuses Redemption atoms before the maturity date; duplicate coupon and Redemption payments by an Entitlement commitment in the SBN group and single-use enforcement in the RD hook, per ADR-0010), with their changeable parameters in each Asset Instance's private state, managed only by a dedicated `bi.policy.admin` identity without redeploy and with a private audit trail. Each Organization's backend is the sole RPC client of its own node and owns operational authorization: authentication, Business Roles, caller-to-Signing-Identity binding, the method allowlist, the bank's own limits, orchestration and financial calculation. Auction rules stay in Mock D-ETP; Kubernetes NetworkPolicy limits who reaches node RPC. No application authorization decision may override a ledger-enforced asset invariant.

Freeze, pause, market close and Maturity block only new settlement operations. A fully prepared and delegated atom remains executable, because `Atom.execute()` runs no hook; to bound that, every atom carries a deadline guard on Besu `block.timestamp` (Pente time is not trustworthy), and cancellation and lock recovery stay open after the deadline and regardless of freeze or eligibility changes. No cumulative time-based limit lives on the ledger.

## Considered Options

- **Keep OPA in front of every node**: rejected; it duplicates hook rules, cannot see the true caller, and is bypassable inside the cluster. It may return later.
- **Custom Paladin RPC authorizer plugin**: rejected by default; the sole-client backend plus NetworkPolicy covers external access, and the remaining bypasses fall inside the documented node-administrator trust boundary.
- **Read a public freeze registry at atom execution**: rejected; it would publish frozen participants on Besu. The deadline guard bounds delegated atoms instead.

## Consequences

- Any registered Paladin peer can ask BI's node to run and sign a Pente endorsement for a BI-only group; this is accepted only conditionally. If the transport tests show a breach of integrity, confidentiality, authorization or finality, the Paladin fork must be patched before the specification is Ready for Build.
- Hooks must reconcile against Noto, which stays canonical, before using the private mirror for enforcement.
- Banks enforce their own daily and counterparty limits; the ledger does not.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): Maturity enforcement and duplicate-payment placement made explicit; Ready for Build wording.
