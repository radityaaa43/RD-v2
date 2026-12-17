# BI Notary with BI-Only Hook Groups, and Limited Operational Continuity

Status: provisional. Gate A was closed out of scope on 2026-12-17 without validating it ([Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18)); a later contradicting test result reopens it.

Under Noto hooks mode every operation needs the notary's node and every hook-group member online (static coordinator, 100% Pente endorsement), so no placement short of forking Paladin lets banks start new transactions while BI's node is down. We decided that BI is the notary of RD and of every DFABI Asset Instance, each with a dedicated notary Signing Identity and a BI-only hook group, and that Operational Decentralization is limited to executing atomic settlements already fully prepared and delegated, which any settlement party (or BI's executor) may execute on the base ledger without the notary. This keeps RD a single Settlement Asset, keeps BI's supervisory visibility and on-ledger policy enforcement, and keeps banks from seeing each other's flows.

## Considered Options

- **Bank-hosted RD notaries**: rejected; RD would split into one token per notary and interbank payment would become a swap.
- **Banks in the hook groups** (for observability): rejected; 100% endorsement makes every bank a liveness dependency of every transaction and shows every bank every flow, with no R2 gain.
- **Non-BI notary per DFABI Series, BI outside the hook group**: rejected for v2; bank-to-bank FoP would survive a BI outage, but BI loses supervisory visibility, ledger-level policy and lifecycle control for that Series, and the hosting bank sees its competitors' holdings.
- **Notary failover or k-of-n endorsement**: not decentralization (the same BI node identity must return) or not available without a fork.

## Consequences

- With BI's Paladin node down: new RD and DFABI transfers and new DvP preparation do not run; a DvP whose legs are fully prepared and delegated can be executed by any of its settlement parties if the base ledger keeps quorum; proceeds cannot be spent until the notary returns.
- Execution and cancellation authority are separate, both enforced in the atom and fixed at its creation. Each Organization takes part in an atom through a Signing Identity unique to that atom and never reused, never through a Wallet. Any settlement party or BI may execute; only settlement parties may cancel, so BI cancels only atoms where it is itself a party (for example a Primary Award), never a bank-to-bank trade. Execute and cancel are allowed only while pending, are mutually exclusive and irreversible, and cancel must release both locks.
- Notary, minting, custody and execution use separate signing identities on BI's node. Separation of signing identities is not enforced separation of authority: the ledger does not stop a caller on BI's node from submitting as another BI identity, so the split depends on node-level access control, and the BI node administrator remains a trusted security boundary. It also does not remove the availability dependency on that node.
- v2 hooks never use upstream `NotoLocks` unguarded public mutators (ADR-0014), and every asset hook group stays BI-only; the remaining `handleDelegateUnlock` access gap is acceptable only while that holds.

## Amendments

- 2026-12-17, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59): atom parties are per-atom Signing Identities; `NotoLocks` aligned with ADR-0014; status line points to Gate A.
- 2026-12-17, Ready for Build revision: Gate A closed out of scope; status line updated. A T7 run on the existing platform confirmed the consequence above: an identity on BI's node that the hook does not authorize could deploy into a BI-only group and mint on Noto around the hook (recorded under RR-05).
