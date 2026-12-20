# Bank Cancellation Exempt from Maker-Checker

ADR-0013 says manual action goes through a maker-checker Recovery Console. US-27, however, lets a Bank Operator cancel an RD Redemption alone. The two are different kinds of action. A normal business cancellation stops the bank's own transaction before it settles, through a path the flow was designed with. A manual administrative recovery acts on a transaction outside its designed path.

A Bank Operator may cancel an RD Redemption or a secondary DvP without a Bank Approver only when all of these hold:

1. the transaction is in a status that allows cancellation;
2. settlement is not final;
3. assets and funds return only to their original owner;
4. the cancellation breaches no obligation that already binds another party;
5. the counterparty's consent is obtained where it is required.

Manual actions through the Recovery Console keep maker-checker.

## How the code holds each condition

| Condition | RD Redemption cancel (`redemptions.ts`, `POST /v1/conversions/{id}/cancel`) | Secondary DvP cancel (`secondary-trades.ts`, `POST /v1/secondary-trades/{id}/cancel`) |
|---|---|---|
| 1. status | only `DELEGATED` with no cancel already asked (`redemptionActions`); otherwise 409 `conversion-not-cancellable` | ACCEPTED up to EXECUTING, and only before `D_trade`; otherwise 409 `trade-not-cancellable`, or `trade-in-recovery` past `D_trade` or in RECOVERY_PENDING |
| 2. not final | BI cancels only when no burn is sent or landed under the spend key; a final burn is credited instead | the Recovery Engine reads the atom on Besu: an executed atom settles the trade and is never cancelled (§9.3) |
| 3. original owner | BI, as the named delegate, runs the lock's cancelCall, which returns the RD to the bank's Wallet | each bank cancels the atom (or, before it exists, recovers its own lock); the release and the cancelCall return each leg to its owner |
| 4. no binding obligation | the bank is the only party to the redemption; BI's Giro credit follows only a final burn, which ends the right to cancel | until the atom executes, seller and buyer are both its cancellers (§5.8), so neither is bound; the Trade Acceptance is a backend workflow control. Past `D_trade` the trade is in recovery, which is the Recovery Console's |
| 5. consent | the bank asks with `conversion.cancel`; BI's backend decides from canonical state | each bank verified the atom, with both banks as cancellers, before it delegated; the other bank is told with `trade.cancellation` |

S1 tests: `test/rd-redemption.test.ts` (cancel before the burn returns the RD; never after), `test/secondary-dvp.test.ts` (a cancel after both legs are delegated; T27-B; past `D_trade` the single-Operator cancel is refused).

## Considered Options

- **A Bank Approver step on every cancel**: rejected; the bank's funds stay locked while an Approver is found.

## Consequences

- Any new cancel route that a single Operator may use must meet all five conditions, or go through the Recovery Console under maker-checker.
- Decided by the driving developer on 2026-12-18 at the checkpoint-2 review of spec #71. The secondary DvP column was added at the final review (decision D2): past `D_trade`, a secondary DvP cancel is a recovery action under maker-checker (`settlement-attempt.recover`).
- Amended on 2026-12-20: a Primary Award is no longer among them. Two officers of BI recorded it, and the bank's bid binds the bank, so it fails condition 4: before its cut-off no single officer of either side cancels it. An Award that nobody paid ends after the cut-off, checked on Besu, and the bank's RD returns by itself (US-35). The bank's backend still refuses, by itself and before it locks anything, an Award that does not match the bank's bid, the announcement or the Business Calendar.
