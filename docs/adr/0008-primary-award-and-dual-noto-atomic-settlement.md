# Primary Award and Dual-Noto Atomic Settlement

A Primary Award settles as one atomic DvP between two Noto tokens in hooks mode. BI first mints the Tranche's awarded total to its custodian Wallet; then, per Award, BI transfer-locks the nominal to the bank's DFABI Holding Wallet and the bank transfer-locks the exact RD settlement amount to BI's Treasury Wallet. One `RestrictedAtom` per Award runs a Besu-time deadline guard and both `spendLock` calls in a single transaction, so both legs settle or neither does. The amounts are fixed by the prepared lock outputs; the atom's Award commitment lets each party check, before it delegates, that the atom binds the right instances, parties, amounts, deadline and operations. Execution is open to the settlement parties and BI's executor; cancellation only to the parties, and never blocked by the deadline.

We chose mint-to-custodian with transfer-locks over `createMintLock` because secondary DvP needs the same primitive, which leaves one lock type to build and test. The cost is unsold inventory: after every Award in a Tranche is terminal and all locks are released, BI burns what remains so that minted equals settled plus burned, and that inventory never counts toward coupons or Redemption. A settled atom is final even if a later mirror update fails, so the Award states separate ledger finality from reconciliation.

## Considered Options

- **`createMintLock` per Award**: rejected for v2; no inventory to clean up, but a second lock type and the upstream mint-lock mirror defect to handle.
- **One atom for a whole Auction**: rejected; one bank's failure would block every other winner.

## Consequences

- An Award cannot become `FAILED` or `CANCELLED` while a lock is unreleased, and cannot become `FAILED` once its atom is final.
- Public atom addresses may reveal which bank settled which Award; this is assessed with privacy.

## Amendments

- 2026-12-17, [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65) (ODQ-5): `bi.dfabi.minter` is the Minting Wallet of every DFABI Series and never holds a balance. Each Series' hook checks the minter, the Series status, the approved Tranche and its reference, the amount, the caps and duplicate prevention. DFABI in `bi.custodian` is issuer inventory, not circulating supply.
- 2026-12-20, ADR-0026: a Primary Award no longer mints to a custodian. Units are issued by a mint-lock inside the atom that pays for them, so there is no unsold inventory and no inventory burn. One atom per Award, its commitment and its cancellation rules stay.
