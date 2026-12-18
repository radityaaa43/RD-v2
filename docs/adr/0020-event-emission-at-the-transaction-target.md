# Event Emission at the Transaction Target

Upstream Paladin defect #1394 reproduces on the pinned fork (T34-A `PASSED`, `docs/validation/platform-checks.md`): inside a Pente privacy group, an event emitted by a contract that another contract called is recorded against the contract the transaction was sent to, not the contract that emitted it. v2 is affected, because a DFABI core hook calls its Contract Module (§4.1) and every backend relies on event attribution (§7.4).

v2 handles this with a contract rule instead of a fork change. Every event a backend consumes is emitted by the contract the transaction is sent to. A contract called from that target, such as a Contract Module, emits no events; it returns its results to the target, which emits them. The pinned platform baseline (ADR-0015) stays unchanged.

## Considered Options

- **Cherry-pick upstream fix `489bbab99` through the §3.6 process**: rejected for now; the defect can be mitigated at contract level, so condition (B) of the fork-change rule is not met, and a cherry-pick needs a new fork image, a re-pinned digest and a rerun of every mandatory validation test.
- **Both the contract rule and the cherry-pick**: rejected; the rule alone removes v2's exposure, and a second mitigation adds the fork cost for no further effect.

## Consequences

- Contract Modules (Discount Module, Fixed Coupon Module and later ones) emit no events; their hook emits on their behalf.
- A review checks every new contract called from inside a privacy group for `emit` statements.
- If a later baseline carries the upstream fix, this rule can be relaxed; until then T34-A stays the evidence that it is needed.
- Decided by the driving developer on 2026-12-18 during the implementation of #109 (spec #71).

## Status note (2026-12-18)

The baseline moved to official Paladin v1.0.1-rc.2 (ADR-0015), which carries upstream fix `489bbab99`: T34-A now asserts that an event is recorded against its emitter. The rule stays in force; relaxing it is a separate decision.
