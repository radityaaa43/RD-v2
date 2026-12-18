# Deterministic Award Ranking

ADR-0018 has a BI Operator set the Awards by hand "from the ranked bids", but it does not fix the ranking or what the Operator may do with it. Left open, two Operators can award the same bids differently, a better bid can be passed over for a worse one, and no test can tell a correct Award set from a wrong one.

Mock D-ETP ranks the bids of an Auction deterministically. A `PRICE` Auction ranks the highest price first, a `YIELD` Auction the lowest yield first, and equal rates go to the earlier receipt. An Award set must be a prefix of that ranking: no better bid is passed over. Every Award but the last fills its bid in full, and only the last Award may be partial. BI may award all the bids, a prefix of them, or none. Maker-checker stays: the BI Operator proposes the set and a BI Approver approves it (§6.5). The backend and the UI show each bid's rank. Mock D-ETP also checks every Award's price, yield and cash settlement amount against the Series calculation convention (§2.5) and refuses a set that does not agree.

## Considered Options

- **Free BI discretion over which bids win**: rejected. It cannot be tested, it lets a better bid lose to a worse one with no record of why, and the sandbox has no business reason to allow it.
- **Automated auction engine**: rejected. As in ADR-0018, a sandbox needs no clearing engine. The prefix rule fixes the order, while BI still decides how far down the ranking to award and the Approver checks it.

## Consequences

- The cut-off is still a BI decision, made by hand under maker-checker. A partial last Award is the only pro-rating; equal rates at the cut-off are not pro-rated.
- `UNIFORM_PRICE` still sets every Award to one price; the ranking decides only which bids win.
- Mock D-ETP refuses an out-of-rank Award set outright (`award-out-of-rank`). There is no override.
- This narrows ADR-0018's manual Award determination; it does not reverse it.
- Decided by the driving developer on 2026-12-18 (decisions refinement, spec #71).
