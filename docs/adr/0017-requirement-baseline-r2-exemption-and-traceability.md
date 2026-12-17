# Requirement Baseline, R2 Exemption and Traceability

v2 traces to the five requirements of the shared benchmark, quoted verbatim: R1 visibility, R2 settlement while BI is offline, R3 atomic DvP, PRIV as R1's test method, and TPS as performance characterization with no target. Below them sits a sandbox catalogue of fifteen functional requirements and seven non-functional ones, each with verification criteria. Every ADR must answer to one of these or to an approved architectural constraint.

R2 is not met, and v2 says so. BI is the Noto notary, so nothing new settles while BI's node is down; a live run on the existing platform showed exactly that. v2 does not soften R2 into a limited version that keeps its label. It adds two narrower requirements instead: pre-delegated atoms can still execute while BI is offline, and a BI outage never loses, duplicates or double-spends assets. R1 holds on the existing platform with documented metadata residuals, but stays pending for RD-v2 until its own implementation is tested. Evidence from the existing platform never proves an RD-v2 requirement, and nothing untested is stated as met.

## Considered Options

- **Redefine R2 as "R2-LIMITED"**: rejected; the label implies R2 is partly met when no new settlement happens without BI.
- **Meet R2 with a non-BI or failover notary**: rejected; out of scope since the notary placement decision (ADR-0002).
- **Trace only to R1-R3**: rejected; coupon, maturity, conversion and the platform decisions would trace to nothing.

## Consequences

- The specification states that v2 does not meet R2 and limits operational decentralization to executing pre-delegated atoms.
- Organization-level decentralization (NFR-03) covers each Organization's own stack and operations, not settlement independence from BI.
