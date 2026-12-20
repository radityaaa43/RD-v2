# Maturity, Atomic Redemption and Irreversible Retirement

A Series closes for trading at its Redemption checkpoint, matures, and is redeemed holder by holder in one atom each: the bank burn-locks its DFABI with its own Signing Identity, and BI's Treasury transfer-locks the principal in RD, so a holding is burned only if it is paid and paid only if it is burned. BI never burns a bank's holding; forced burn stays out of scope. If a bank does not act, its obligation stays open and the Series cannot retire. The Treasury leg is backed by a typed `REDEMPTION` authorization that is reserved when the RD lock is created and is consumed or released only after the ledger outcome is known, through the post-settlement callback and reconciliation, because the atom's execution runs no hook. A missed deadline ends one attempt, never the obligation.

Each Redemption Event, like each Coupon Event, is funded once through Mock RTGS from the issuer's simulated account (the Government for SBN, BI's monetary operations for SRBI), and the final SBN coupon is paid separately so a late redemption never delays it. Primary Award proceeds do not accumulate in the Treasury: once a Tranche's distribution is over, the RD actually received is burned and credited to the same issuer account. Retirement is irreversible and allowed only with zero supply, no open locks, no outstanding obligations and clean reconciliation; it changes status and deletes nothing.

## Considered Options

- **Pay first, then `burnFrom` the holding**: rejected; it is a forced burn of bank holdings.
- **Pay principal and final coupon in one atom**: rejected; a bank that fails to burn-lock would lose a coupon it is already owed.
- **Leave Award proceeds in the Treasury**: rejected; Treasury funds would mix with event allocations.

## Consequences

- `AssetRegistry` carries each bond Series' maturity date for the Redemption guard, in addition to the trading cutoff.
- Authorization state after an atom depends on the mirror callback; a final atom whose callback is incomplete never frees its authorization.

## Amendments

- 2026-12-20, ADR-0026: the holder no longer burn-locks. BI burns the listed units in the transaction that pays the holder, so a bank that does not act is redeemed too. A forced burn for any other reason stays impossible. The closing of trading, the separate final coupon and the conditions for Retirement stay.
