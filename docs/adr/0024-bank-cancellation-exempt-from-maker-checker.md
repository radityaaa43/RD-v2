# Bank Cancellation Exempt from Maker-Checker

ADR-0013 says manual action goes through a maker-checker Recovery Console. US-27 and US-35, however, let a Bank Operator cancel an RD Redemption, or a pending Primary Award atom, alone. The two are different kinds of action. A normal business cancellation stops the bank's own transaction before it settles, through a path the flow was designed with. A manual administrative recovery acts on a transaction outside its designed path.

A Bank Operator may cancel a Primary Award or an RD Redemption without a Bank Approver only when all of these hold:

1. the transaction is in a status that allows cancellation;
2. settlement is not final;
3. assets and funds return only to their original owner;
4. the cancellation breaches no obligation that already binds another party;
5. the counterparty's consent is obtained where it is required.

Manual actions through the Recovery Console keep maker-checker.

## How the code holds each condition

| Condition | Primary Award cancel (`primary-awards.ts`, `POST /v1/primary-awards/{ref}/cancel`) | RD Redemption cancel (`redemptions.ts`, `POST /v1/conversions/{id}/cancel`) |
|---|---|---|
| 1. status | only a `cancellable` status (AWARDED up to EXECUTING, or RECOVERY_PENDING); otherwise 409 `award-not-cancellable` | only `DELEGATED` with no cancel already asked (`redemptionActions`); otherwise 409 `conversion-not-cancellable` |
| 2. not final | the Recovery Engine reads the atom on Besu: a final atom settles the Award and is never cancelled (§9.3) | BI cancels only when no burn is sent or landed under the spend key; a final burn is credited instead |
| 3. original owner | each side recovers its own lock; the atom's release and the cancelCall return each leg to its owner | BI, as the named delegate, runs the lock's cancelCall, which returns the RD to the bank's Wallet |
| 4. no binding obligation | a party is bound only once the atom executes; before that the atom names the bank as a canceller (§5.6), so cancellation is part of the Award's settlement design | the bank is the only party to the redemption; BI's Giro credit follows only a final burn, which ends the right to cancel |
| 5. consent | BI gave it when it created the atom with the bank among its cancellers; BI is told with `award.refused` | the bank asks with `conversion.cancel`; BI's backend decides from canonical state |

S1 tests: `test/primary-award.test.ts` (T16-B one leg and both legs delegated; a late cancel of a final atom settles), `test/rd-redemption.test.ts` (cancel before the burn returns the RD; never after).

## Considered Options

- **A Bank Approver step on every cancel**: rejected; the bank's funds stay locked while an Approver is found, and US-35 exists to keep funds from being left locked.

## Consequences

- Any new cancel route that a single Operator may use must meet all five conditions, or go through the Recovery Console under maker-checker.
- Decided by the driving developer on 2026-12-18 at the checkpoint-2 review of spec #71.
