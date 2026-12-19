# Record Date, Coupon Entitlement and Cross-Asset Payment Enforcement

A coupon is fixed from canonical Noto ownership at one final Besu block, the checkpoint at the end of the Record Date, derived on BI's notary node as a replay projection of Noto history at that checkpoint, accounting for lock status and finality, and reconciled with the hook mirror once callbacks for atoms settled up to that block have landed; if either fails, Entitlements are not finalized. Locked DFABI counts for the lock owner, and unsold custodian inventory counts for nobody. Calculation and rounding happen off-ledger per beneficiary Organization. Each Coupon Event is funded once: Mock RTGS debits a simulated Government account and BI mints exactly the approved total to its Treasury Wallet, so the RD supply invariant holds.

The coupon is a DFABI obligation but is paid in RD, and the two Asset Instances live in isolated Pente groups that cannot read each other. So the Entitlement root is committed in the SBN group's Fixed Coupon Module, while the RD hook holds single-use payment authorizations verified against the same root and consumes each one in the same Pente transition as its Treasury transfer, so a failed transfer never marks an Entitlement paid and no Entitlement is paid twice. That the two roots match is guaranteed by BI's orchestration and reconciliation, not by the ledger; the specification states this trust boundary. Ex-coupon pricing and an optional Record Date freeze window are Product conventions, enforced by the Besu settlement guard, which then also needs the window dates in `AssetRegistry`.

## Considered Options

- **Payment controls only in the Fixed Coupon Module**: rejected; the payment is an RD transfer, and the SBN group cannot control the RD hook.
- **Record Date as a mandatory transfer freeze**: rejected as the baseline; a snapshot is enough, with freeze available per Product.
- **Pay coupons from Award proceeds or mint per holder**: rejected; each event has one funding reference and one mint.

## Consequences

- This moves coupon payment control from the Asset Instance's own group (ADR-0004) to the RD hook.
- An Entitlement blocked by freeze or eligibility stays an obligation with its funds reserved; a Coupon Event closes only when every obligation is settled.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): Paladin has no historical state query, so the checkpoint is a replay projection derived from canonical Noto history; pending callbacks are not a mismatch.
- 2026-12-18, [Coupon payment and Treasury funding](https://github.com/radityaaa43/RD-v2/issues/100): approve once, execute automatically, control by exception. The coupon terms are approved once, at issuance; there is no per-event approval of Entitlements. BI's scheduler takes the snapshot after the checkpoint, calculates, registers the Coupon Event, funds it, authorizes the payments and pays on the payment date (WIB, BI calendar), each step audited. A dedicated Signing Identity, `bi.coupon.servicer`, alone registers Coupon Events, records Entitlement payments and registers the RD hook's Payment Authorizations; `bi.policy.admin` no longer can. The RD hook recomputes the `EntitlementBatch` commitment from the authorization list and refuses a mismatch, so "root" above is that commitment; equality across the two groups still rests on BI's orchestration. An Entitlement is BI's internal payment authorization record: a bank receives its own calculation details and a payment confirmation, and nothing waits on it. An anomaly holds and never pays: a snapshot failure, a commitment mismatch or missing funding holds the whole Coupon Event, a blocked beneficiary only its Entitlement. A held event resumes only through a maker-checker override.
- 2026-12-19, final review fix pass (D7): a bank no longer marks its Entitlement `DISPUTED`. Nothing waits on a bank, so a calculation it cannot match is a bank-side alert only; the Entitlement state machine has no `DISPUTED` state (spec §5.9).
