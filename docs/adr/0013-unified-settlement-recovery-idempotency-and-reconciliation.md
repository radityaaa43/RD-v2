# Unified Settlement Recovery, Idempotency and Reconciliation

Every multi-step flow, from RD conversion to DvP, coupon and Redemption, runs as Settlement Attempts handled by one Recovery Engine in each Organization's backend, with an operation-specific handler per flow. The engine never trusts its own records or a receipt: it inspects canonical ledger state and acts on it. If the outcome is unknown it waits; it releases locks through the path their state allows, cancels only what is not final, and reconciles anything final. An obligation may need several attempts but settles at most once. Every service boundary uses stable idempotency keys bound to their payload, and a timeout is never a failure, so a repeated request or message can never cause a second mint, burn, payment or settlement. This is exactly-once business effect, not exactly-once delivery.

Reconciliation runs periodically, on restart and before every checkpoint, and sorts what it finds into expected, overdue, unknown or mismatch; only an unexplained mismatch raises an incident and the relevant pause. When BI's node returns from an outage, a startup barrier keeps every Asset Instance closed to mirror-dependent operations until the callback backlog is processed and the mirror reconciles with Noto. Manual action goes through a maker-checker Recovery Console in each Organization: value moves off-ledger only by compensation, app databases are rebuilt from the ledger, never hand-edited to replace it, and no one gains a forced transfer or forced burn.

## Considered Options

- **Recovery logic written separately for each flow**: rejected; the same lock, atom and finality cases would be handled inconsistently.
- **Treat a timeout or missing receipt as failure and retry with a new key**: rejected; a transaction that actually settled would be settled again.
- **Raise the reconciliation flag only after the node is back**: accepted only if tests prove queued transactions cannot slip past it; otherwise the barrier is redesigned before the spec is final.

## Consequences

- Delegated atoms may still settle while BI is down; their results must be reconciled before the Asset Instance reopens.
- A bank's undelegated locks stay locked while that bank is down; this availability limit is accepted.
