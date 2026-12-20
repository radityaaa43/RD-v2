# Automatic COMPROMISED Containment

The specification says two things about the move to `COMPROMISED`. §4.4 lists it among the `bi.asset.registrar` status changes made under maker-checker. §10 says that on an unauthorized Noto implementation change the instance is marked `COMPROMISED`, every Organization is notified and new operations are blocked. The public settlement guard (§4.6) refuses pending atoms only once the `AssetRegistry` says `COMPROMISED`, so a maker-checker step on that write leaves a window in which pending atoms of a tampered instance can still execute.

The move to `COMPROMISED` on detected tampering is automatic containment and is exempt from maker-checker. When a backend detects an unauthorized implementation change (ERC-1967 slot, code hash, or an `Upgraded` event after deployment initialization), it marks its own record `COMPROMISED` and blocks new operations at once. BI's backend also writes `COMPROMISED` to the `AssetRegistry` through `bi.asset.registrar` at once, retried until it lands, and notifies every bank with a signed `instance.compromised` message. Every other registrar status change, including `COMPROMISED` → `RETIRED`, stays under maker-checker, and resolving the incident stays a manual process (§12).

## Considered Options

- **Maker-checker on the registry write, as §4.4 reads**: rejected; until the approval lands, the settlement guard still executes pending atoms of a tampered instance, which is the integrity failure the status exists to stop.

## Consequences

- A false positive in the monitor stops the instance without a human decision; the instance cannot return to service (§4.4: `COMPROMISED` moves only to `RETIRED`), so a false positive costs a redeployment.
- The automatic write is triggered only by ledger evidence the backend reads itself (its own Besu node), never by an incoming message; banks apply `instance.compromised` only when BI signed it.
- §4.4's maker-checker rule reads as covering every registrar status change except this one.
- Decided by the driving developer on 2026-12-18 during the implementation of #103 (spec #71).

## Amendments

- 2026-12-20, ADR-0026: what a backend does alone and at once is now to suspend the instance: the registry flag, which the settlement guard obeys, and the pause of the hook. A false positive is lifted again. `COMPROMISED` became a decision that needs the approver's key.
- 2026-12-20: how a false positive is lifted. A BI Operator asks with a reason and a BI Approver approves, only while the instance is not declared `COMPROMISED`. BI's backend reads the contract again and refuses while it differs from the baseline; otherwise it opens the hook, except for a pause two persons approved, lifts the registry flag and tells every bank. A bank's backend also reads the contract itself before it resumes. An upgrade after the finding is a new finding.
