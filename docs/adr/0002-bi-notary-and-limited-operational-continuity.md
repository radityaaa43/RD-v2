# BI Notary with BI-Only Hook Groups, and Limited Operational Continuity

Status: provisional until the live notary-availability checks pass ([Live notary-availability checks on the cluster](https://github.com/radityaaa43/RD-v2/issues/18)); a contradicting result reopens it.

Under Noto hooks mode every operation needs the notary's node and every hook-group member online (static coordinator, 100% Pente endorsement), so no placement short of forking Paladin lets banks start new transactions while BI's node is down. We decided that BI is the notary of RD and of every DFABI Asset Instance, each with a dedicated notary Signing Identity and a BI-only hook group, and that Operational Decentralization is limited to executing atomic settlements already fully prepared and delegated, which any settlement party (or BI's executor) may execute on the base ledger without the notary. This keeps RD a single Settlement Asset, keeps BI's supervisory visibility and on-ledger policy enforcement, and keeps banks from seeing each other's flows.

## Considered Options

- **Bank-hosted RD notaries**: rejected; RD would split into one token per notary and interbank payment would become a swap.
- **Banks in the hook groups** (for observability): rejected; 100% endorsement makes every bank a liveness dependency of every transaction and shows every bank every flow, with no R2 gain.
- **Non-BI notary per DFABI Series, BI outside the hook group**: rejected for v2; bank-to-bank FoP would survive a BI outage, but BI loses supervisory visibility, ledger-level policy and lifecycle control for that Series, and the hosting bank sees its competitors' holdings.
- **Notary failover or k-of-n endorsement**: not decentralization (the same BI node identity must return) or not available without a fork.

## Consequences

- With BI's Paladin node down: new RD and DFABI transfers and new DvP preparation do not run; a DvP whose legs are fully prepared and delegated can be executed by any of its settlement parties if the base ledger keeps quorum; proceeds cannot be spent until the notary returns.
- Atom execution is open to every settlement party plus a designated BI executor identity, never outsiders; cancel is limited to parties before finality, mutually exclusive with execute, and must release both locks.
- Notary, minting, custody and execution use separate signing identities on BI's node. This is separation of duties only; it does not remove the availability dependency on that node.
- The `NotoLocks` and `handleDelegateUnlock` access gaps are acceptable only while hook groups are BI-only and must be fixed before any non-BI identity joins one.
