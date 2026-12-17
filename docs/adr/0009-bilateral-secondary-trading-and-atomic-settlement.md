# Bilateral Secondary Trading and Atomic Settlement

Banks trade DFABI with each other without a BI matching service: terms are agreed by signed Business Messages (a versioned proposal and an acceptance that binds it), and every amount, including SBN accrued interest, is computed off-ledger and must match exactly on both sides before acceptance. BI stays a supervisory notary: it sees what reaches the ledger, not the negotiation, and is never a counterparty. A DvP trade reuses the Primary Award primitive: the seller creates one `RestrictedAtom` with a deadline guard and both `spendLock` calls, and each side verifies it before delegating; execution is open to both banks and BI's executor, cancellation only to the two banks. A FoP trade is a plain Noto transfer with no atom; buyer consent is a backend control, not a ledger invariant.

The trading cutoff before Maturity is enforced on Besu in both modes rather than by a BI status change alone. For DvP the guard is the atom's first operation, bounded by the earlier of the trade deadline and the Series cutoff. For FoP the DFABI hook itself calls the public time guard before the Noto transfer in the same transaction, so a transfer past cutoff reverts even if BI's scheduler is late. The hook can enforce only the Series cutoff there, because a trade deadline would come from untrusted transfer data; the seller's backend enforces the FoP trade deadline.

## Considered Options

- **BI-hosted matching or trade reporting**: rejected; it centralizes negotiation, and BI already sees ledger activity as notary.
- **FoP through an atom to get the time guard**: rejected; a hook external call gives the same Besu-time check without a second transaction.
- **Cutoff only by a BI-set "trading closed" flag**: rejected as the sole control; a late scheduler would let transfers through. The flag stays for operational market status.

## Consequences

- No partial fills: one trade settles in one atom or one transfer.
- A settled trade never becomes failed because a later reconciliation or mirror update fails.
