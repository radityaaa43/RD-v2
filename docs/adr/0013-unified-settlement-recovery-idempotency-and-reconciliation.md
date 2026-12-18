# Unified Settlement Recovery, Idempotency and Reconciliation

Every multi-step flow, from RD conversion to DvP, coupon and Redemption, runs as Settlement Attempts handled by one Recovery Engine in each Organization's backend, with an operation-specific handler per flow. The engine never trusts its own records or a receipt: it inspects canonical ledger state and acts on it. If the outcome is unknown it waits; it releases locks through the path their state allows, cancels only what is not final, and reconciles anything final. An obligation may need several attempts but settles at most once. Every service boundary uses stable idempotency keys bound to their payload, and a timeout is never a failure, so a repeated request or message can never cause a second mint, burn, payment or settlement. This is exactly-once business effect, not exactly-once delivery.

Reconciliation runs periodically, on restart and before every checkpoint, and sorts what it finds into expected, overdue, unknown or mismatch; only an unexplained mismatch raises an incident and the relevant pause. Mirror-dependent operations fail closed around a BI outage through two controls: a lease guard on Besu, renewed by BI's backend only while BI's node is healthy and reconciliation is clean, and a startup barrier that keeps queued transactions from running on a stale mirror after a restart, since a lease may still be valid when the node returns. Paladin has no admission gate, so both stay provisional until T26-A and T17-A pass under Gate B, and must pass before Implementation Validated; callbacks, cancellation and recovery never depend on them. Manual action goes through a maker-checker Recovery Console in each Organization: value moves off-ledger only by compensation, app databases are rebuilt from the ledger, never hand-edited to replace it, and no one gains a forced transfer or forced burn.

## Considered Options

- **Recovery logic written separately for each flow**: rejected; the same lock, atom and finality cases would be handled inconsistently.
- **Treat a timeout or missing receipt as failure and retry with a new key**: rejected; a transaction that actually settled would be settled again.
- **Raise the reconciliation flag only after the node is back**: rejected; queued transactions run on restart before any flag the backend can raise.

## Consequences

- Delegated atoms may still settle while BI is down; their results must be reconciled before the Asset Instance reopens.
- A bank's undelegated locks stay locked while that bank is down; this availability limit is accepted.
- A prepared, undelegated lock can be recovered by its owner only while BI's notary is online; while BI is down it stays locked, and is never cleared by editing an app DB or bypassing policy.
- A failed `handleDelegateUnlock` callback is final, so a mirror can lag for good. A restricted mirror correction fixes it: an authorized recovery identity, maker-checker, the instance in reconciliation or pause, never changing Noto ownership or supply, reconciliation rerun afterwards, a private audit trail.
- A BI backend outage alone also delays settlement once the lease lapses; accepted for the sandbox.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): reopened: fail-closed lease guard plus startup barrier (provisional); undelegated-lock recovery needs BI online; restricted mirror correction for failed callbacks.
- 2026-12-18, checkpoint-2 review: a Bank Operator's cancel of a Primary Award or an RD Redemption is a normal business cancellation, exempt from maker-checker under five conditions ([ADR-0024](0024-bank-cancellation-exempt-from-maker-checker.md)); manual action through the Recovery Console keeps maker-checker.
- 2026-12-17, Ready for Build revision: Gate A closed out of scope; the proof of the lease guard and startup barrier moves to Gate B and is required before Implementation Validated. A failure reopens this ADR for correction and retest.
