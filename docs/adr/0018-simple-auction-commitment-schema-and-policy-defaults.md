# Simple Auction, Commitment Schema and Policy Defaults

The sandbox adds no component a four-Organization sandbox does not need. Mock D-ETP runs auctions as a plain workflow: BI opens an auction, banks send signed bids only BI can see, the window closes, and a BI Operator sets the Awards by hand from the ranked bids, consistent with the configured pricing method, for a BI Approver to approve. Settlement then always runs through the atomic DvP. RD needs no Cash Module, because its core hook already carries conversion references and typed payment authorizations. Coupon Entitlements cross from the SBN group to the RD hook as a plain authorization list whose commitment BI's backend checks, with no Merkle proofs. Equality across groups rests on trusted BI, as ADR-0014 accepts.

Every commitment (Noto data, Award, Record Date snapshot, Entitlement batch, conversion reference) is an unsigned EIP-712 struct hash with an explicit schema version, integer ledger amounts and a 32-byte random salt. It uses one canonical domain whose `verifyingContract` is fixed per commitment kind, so the same commitment hashes the same in every group and on every retry. Commitments bind data; Business Message signatures authenticate the sending Organization; Paladin signatures authorize ledger transactions. Policy values are synthetic sandbox defaults in four classes: invariant (ledger scale, sen precision), fixed at deployment (an Asset Instance's denomination, a Tranche's cap), locked per Settlement Attempt (deadline and recovery grace), and runtime configurable under a versioned, audited policy (the Garuda limits, lease and reconciliation intervals).

## Considered Options

- **Automated auction engine**: rejected; manual Award determination under maker-checker covers the sandbox.
- **Merkle proofs for Entitlements**: rejected; a direct list is simpler for four Organizations and proves nothing more while BI is trusted.
- **Ad hoc `abi.encode` hashing per commitment**: rejected; EIP-712 gives typed, domain-separated hashing with existing tooling.

## Consequences

- EIP-712 gives no replay protection; single-use enforcement stays in the hooks.
- Default denominations and the RD circulation cap are sandbox values, not official BI or Government terms.

## Amendments
- 2026-12-18, [Coupon payment and Treasury funding](https://github.com/radityaaa43/RD-v2/issues/100): the `EntitlementBatch` commitment is unchanged. The RD hook, not only BI's backend, recomputes it from the authorization list `bi.coupon.servicer` registers, and refuses a list that does not produce it or does not sum to the funded total. Each Payment Authorization is keyed by `keccak256(abi.encode(uint8(0), entitlementId, salt))`, single use.
