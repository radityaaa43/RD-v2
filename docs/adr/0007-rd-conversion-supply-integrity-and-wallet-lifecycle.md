# RD Conversion, Supply Integrity and Wallet Lifecycle

Mock RTGS and the ledger cannot move atomically, so each RD conversion is an idempotent saga keyed by one Conversion Reference, ordered so that no step can create unbacked RD or pay twice. Issuance funds first and mints second: Mock RTGS debits the Giro Account, then BI's Minting Wallet mints, and the hook binds the reference to the confirmed Wallet and amount and rejects reuse. A mint timeout is not a failure; the debit is compensated only once the mint is proven unable to land. Redemption burns first and credits second: the bank burn-locks its RD and delegates the lock to BI's redemption delegate, BI burns to finality, and only that canonical burn, never a mirror callback, triggers exactly one Giro credit, retried until it succeeds and never answered by a re-mint.

Each bank holds one RD Settlement Wallet; BI has a minter that never holds RD, a redemption delegate that never owns it, and a Treasury Wallet that receives Award proceeds and pays coupons and redemptions but cannot mint. Transfers between banks are plain Noto transfers checked by hooks. Public transaction `data` carries only salted commitments. Supply integrity is checked by `T = S + I_p + R_p`: the RTGS technical account equals Noto supply plus debits awaiting mint plus burns awaiting credit; unexplained or overdue differences are incidents handled under a dedicated conversion pause flag.

## Considered Options

- **Credit the Giro Account before burning**: rejected; it creates a temporary double liability and makes the credit depend on a burn that has not happened.
- **Redeem by transfer to a BI Wallet, then burn**: rejected; ownership leaves the bank before BI accepts the request, and it bypasses the lock machinery DvP also uses.
- **Compensate a debit on mint timeout**: rejected; a pending mint could land after the refund.

## Consequences

- The RD core hook is v2's own contract and must implement transfer, mint and burn locks and the mirror correctly (upstream sample hooks do not; see PR LFDT-Paladin/paladin#1392), with mirror drift caught by reconciliation.
- The Treasury Wallet's funding source must be fixed in the servicing decisions and kept within the invariant.
