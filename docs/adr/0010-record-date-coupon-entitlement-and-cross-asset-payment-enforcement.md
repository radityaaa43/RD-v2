# Record Date, Coupon Entitlement and Cross-Asset Payment Enforcement

A coupon is fixed from canonical Noto ownership at one final Besu block, the checkpoint at the end of the Record Date, derived on BI's notary node as a replay projection of Noto history at that checkpoint, accounting for lock status and finality, and reconciled with the hook mirror once callbacks for atoms settled up to that block have landed; if either fails, Entitlements are not finalized. Locked DFABI counts for the lock owner, and unsold custodian inventory counts for nobody. Calculation and rounding happen off-ledger per beneficiary Organization. Each Coupon Event is funded once: Mock RTGS debits a simulated Government account and BI mints exactly the approved total to its Treasury Wallet, so the RD supply invariant holds.

The coupon is a DFABI obligation but is paid in RD, and the two Asset Instances live in isolated Pente groups that cannot read each other. So the Entitlement root is committed in the SBN group's Fixed Coupon Module, while the RD hook holds single-use payment authorizations verified against the same root and consumes each one in the same Pente transition as its Treasury transfer, so a failed transfer never marks an Entitlement paid and no Entitlement is paid twice. That the two roots match is guaranteed by BI's orchestration and reconciliation, not by the ledger; the specification states this trust boundary. Ex-coupon pricing and an optional Record Date freeze window are Product conventions, enforced by the Besu settlement guard, which then also needs the window dates in `AssetRegistry`.

## Considered Options

- **Payment controls only in the Fixed Coupon Module**: rejected; the payment is an RD transfer, and the SBN group cannot control the RD hook.
- **Record Date as a mandatory transfer freeze**: rejected as the baseline; a snapshot is enough, with freeze available per Product.
- **Pay coupons from Award proceeds or mint per holder**: rejected; each event has one funding reference and one mint.

## Consequences

- This moves coupon payment control from the Asset Instance's own group (ADR-0004) to the RD hook.
- An Entitlement blocked by freeze, eligibility or dispute stays an obligation with its funds reserved; a Coupon Event closes only when every obligation is settled.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): Paladin has no historical state query, so the checkpoint is a replay projection derived from canonical Noto history; pending callbacks are not a mismatch.
