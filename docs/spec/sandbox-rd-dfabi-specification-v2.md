# Sandbox RD & DFABI Specification v2

| | |
|---|---|
| **Status** | **READY FOR BUILD** |
| **Readiness** | Design complete. Platform feasibility was not validated live: Gate A was closed out of scope on 2026-12-17, and every `[PROVISIONAL]` capability stays unvalidated. |
| **Date** | 2026-12-17 |
| **Map** | [Sandbox RD & DFABI Specification v2](https://github.com/radityaaa43/RD-v2/issues/1) |
| **Assembly ticket** | [Specification assembly and final review](https://github.com/radityaaa43/RD-v2/issues/52) |
| **Decision records** | `docs/adr/0001` to `docs/adr/0019` |
| **Vocabulary** | `GLOSSARY.md` (terms are capitalized as defined there) |

This document is the implementation baseline of the RD & DFABI sandbox v2. It consolidates the decisions of ADR-0001 to ADR-0019 and of the closed tickets of the map. It decides nothing new: where assembly found a gap, the gap is listed in [Appendix B](#appendix-b-open-design-questions-and-editorial-reconciliations) and is not filled by assumption.

## Document control

### Status ladder

| Status | Meaning | Condition |
|---|---|---|
| Draft | design consolidated, platform feasibility unproven | superseded |
| Ready for Build | design complete; open design questions resolved; platform feasibility not validated live | the open design questions of Appendix B.1 resolved in [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65) (met 2026-12-17). Gate A is not a condition (decision of 2026-12-17, §11.3) |
| Implementation Validated | functional, security and integration acceptance; every mandatory provisional capability proven | Gate B passed (§11.7): every criterion of §11.4, every Core criterion of §11.5 and every mandatory item of §11.3 |
| Performance Characterized | throughput, latency and saturation measured | Gate C procedures executed (§11.6) |

Gate B and Gate C are defined here and executed after build, outside the map. Implementation tickets derived from this document may be labelled `ready-for-agent`. A later test result that contradicts an accepted ADR reopens that ADR and revises this document.

### Conventions

- **MUST**, **MUST NOT**, **MAY** are normative.
- **[Core]** is required for implementation acceptance. **[Extended]** is documented so the architecture supports it, and never blocks Core acceptance. **Out of scope** is listed in §14.
- **[PROVISIONAL: Tn]** marks a capability whose feasibility or security depends on the named test, defined in §11.3 and not executed. The full register is [Appendix A](#appendix-a-provisional-capability-register).
- Performance figures carry an evidence class: *measured live*, *measured offline* or *estimated*.
- Validation statuses: `MET`, `MET WITH DOCUMENTED RESIDUALS`, `NOT MET`, `PENDING VALIDATION`. Test results: `PASSED`, `FAILED`, `INCONCLUSIVE`, `NOT_TESTED`. Only `PASSED` counts as passed. Nothing untested is stated `MET`. Evidence from the existing platform never proves an RD-v2 requirement by itself.
- Policy values are synthetic sandbox defaults, not official Bank Indonesia or Government terms.
- Ticket references use the ticket's name; ADR references use `ADR-nnnn`.

---

## 1. Business and functional requirements

### 1.1 Problem statement

BI and three banks need a non-production sandbox to issue, settle and service Rupiah Digital (**RD**) and digital financial assets (**DFABI**: SRBI and SBN) on a shared ledger. The current sandbox runs one central application for every participant, hard-codes each bond design in its own contract, and mixes notary, minting, custody and execution in one identity. Participants cannot operate their own stack, BI cannot add a bond Product without development, and the security and recovery behavior of the platform under failure is not specified.

### 1.2 Solution

A sandbox in which each **Organization** (BI, Bank A, Bank B, Bank C) runs its own frontend, backend, application database, Paladin node, key manager and IPFS node on a shared Besu network. BI creates Products by configuration from approved **Contract Modules** and deploys one **Asset Instance** per **Series**. Every asset is a Noto token in hooks mode whose policy runs in a BI-only Pente group. BI is the **Notary** of every Asset Instance. RD is the single **Settlement Asset**. Every **DvP** settles atomically on Besu through a restricted, deadline-guarded atom. Transaction integrity, privacy, policy enforcement, authorization, double-spend prevention and atomic settlement are real ledger properties, not frontend simulation.

The sandbox covers the full lifecycle: RD Issuance, transfer and RD Redemption; Auction and Primary Award; Secondary Settlement by FoP and DvP; Coupon Payment; Maturity, Redemption and Retirement; policy administration; recovery and reconciliation; supervisory visibility.

### 1.3 Source requirements

Quoted verbatim from the shared benchmark `Rupiah-Digital-Eksplorasi/benchmarks/requirements/README.md` (ADR-0017, [Requirement baseline and traceability](https://github.com/radityaaa43/RD-v2/issues/56)).

| ID | Requirement (verbatim) | Role in v2 | Status |
|---|---|---|---|
| R1 | Visibility: only BI, the sender and the receiver see the full transaction; every other bank sees nothing useful | confidentiality and transaction visibility, cross-cutting | existing platform: `MET WITH DOCUMENTED RESIDUALS`; RD-v2: `PENDING VALIDATION` |
| R2 | BI offline: the system keeps settling bank-to-bank while BI's node is down | **accepted exemption** | **`NOT MET`** |
| R3 | Atomic DvP: the RD and DFABI legs settle together or not at all | mandatory invariant | `PENDING VALIDATION` |
| PRIV | Per-transaction privacy: for one transfer A -> B, each party's node (or gateway) and the public chain are queried; only the sender, the receiver (and BI as R1 needs) may read sender, receiver and amount. | test method for R1 | `PENDING VALIDATION` |
| TPS | Highest committed TPS before saturation | Gate C characterization; no mandatory numerical target | not a pass/fail requirement |

**R2 is not met.** v2 does not meet R2; operational decentralization is limited to executing pre-delegated atoms. BI is the Noto notary of every Asset Instance, so nothing new settles while BI's Paladin node is down. A live run on the existing platform showed this: with BI's node down, an RD transfer got no receipt for 90 s while the chain kept producing blocks, then settled after BI returned with no fund loss. Meeting R2 needs a non-BI or failover notary, which is out of scope (ADR-0002). No derived requirement carries the R2 label. The driving developer owns this exemption within the sandbox.

Two derived requirements exist. Neither is a substitute for R2.

| ID | Requirement | Status |
|---|---|---|
| `BI-OUTAGE-EXEC` | Fully prepared and delegated atoms can be executed while BI is offline, as long as the base ledger runs. | `PENDING VALIDATION` [PROVISIONAL: T1] |
| `BI-OUTAGE-SAFETY` | A BI node outage causes no asset loss, double spending, duplicate settlement or ownership inconsistency; queued operations complete after BI returns, mirror-dependent ones only after reconciliation behind a fail-closed barrier. | `PENDING VALIDATION` [PROVISIONAL: T1, T26-A] |

With BI's Paladin node down:

| Operation | Behavior |
|---|---|
| start a new RD transfer | does not run |
| start a new DFABI transfer | does not run |
| prepare a new DvP | does not run |
| execute a DvP whose legs are fully prepared and delegated | runs, if the executing party reaches a live Besu node [PROVISIONAL: T1] |
| recover a delegated lock | through atom cancellation by a settlement party [PROVISIONAL: T16-A] |
| recover a prepared, undelegated lock | waits for BI's notary [PROVISIONAL: T16-A-U] |
| spend proceeds received through such an atom | waits for BI's notary |
| Besu finality | continues while QBFT quorum holds |

### 1.4 Functional requirements

All fifteen functional requirements are **[Core]**. Verification criteria are in §11.5; traceability is in §12.

| ID | Requirement | Specified in |
|---|---|---|
| FR-01 | Organization, User and Wallet management | §2.3, §3.4, §6.5 |
| FR-02 | Product and Asset Instance management | §2.1, §2.2, §4, §5.1 |
| FR-03 | RD Issuance | §5.2 |
| FR-04 | RD transfer | §5.3 |
| FR-05 | RD Redemption | §5.4 |
| FR-06 | Auction and Award management | §5.5 |
| FR-07 | Primary DvP settlement | §5.6 |
| FR-08 | Secondary FoP settlement | §5.7 |
| FR-09 | Secondary DvP settlement | §5.8 |
| FR-10 | Coupon and Entitlement | §5.9 |
| FR-11 | Maturity and Redemption | §5.10 |
| FR-12 | Asset Retirement | §5.11 |
| FR-13 | Policy administration, including the six Garuda limits | §6 |
| FR-14 | Recovery and reconciliation | §9 |
| FR-15 | Supervisory visibility | §8.2, §8.4 |

### 1.5 Non-functional requirements

| ID | Requirement | Decision | Specified in |
|---|---|---|---|
| NFR-01 | Extensibility through configuration | ADR-0001, ADR-0006 | §2.2, §4 |
| NFR-02 | Asset data standard and document integrity (ICMA BDT v2.1, IPFS) | ADR-0006 | §2.5 |
| NFR-03 | **Organization-Level Decentralization and Autonomy**: each Organization's own application, database, Paladin node, Signing Identities, user management and internal operations. It does not promise settlement independence from BI's notary. | ADR-0005, ADR-0017 | §3 |
| NFR-04 | Security | ADR-0014 | §8 |
| NFR-05 | Recovery and reconciliation | ADR-0013 | §9 |
| NFR-06 | Platform reuse and provenance | ADR-0015 | §3.6, §3.7 |
| NFR-07 | Operational and performance baseline | ADR-0016 | §10 |

### 1.6 Scope classes

| Class | Content |
|---|---|
| **Core** | FR-01 to FR-15: the full RD, SRBI and SBN lifecycle; Primary Award; secondary DvP and FoP; dynamic Product and Series deployment; coupon, Record Date and Entitlement; ex-coupon and the configurable Record Date freeze window; Maturity, Redemption and Retirement; IPFS and BDT v2.1; per-atom Signing Identities (Core, provisional on T24) |
| **Extended** | reopening and subsequent Tranches; non-competitive bids; application-level earmarks |
| **Out of scope** | §14 |

### 1.7 Design principles

1. Configuration over customization: a Product is configuration, not code.
2. On-ledger minimalism: only data a hook, private contract or public contract must read to enforce policy or settle goes on-ledger.
3. No unnecessary components: no OPA, no external policy engine, no shared broker, no shared identity provider, no shared CA, no automated auction engine, no Merkle proofs.
4. Ledger as canonical truth: off-ledger calculates; the ledger validates and settles.
5. Organization autonomy with a trusted BI notary, without claiming R2.
6. Evidence-based validation: provisional decisions stay marked until a test proves them.

### 1.8 User stories

Each story names its requirement and its acceptance criteria. `Tnn` ids are the tests of §11.3 and §11.4, all part of Gate B; `AC-` ids are functional acceptance criteria (§11.5). Roles are the Business Roles of §6.5.

**Organization, access and identity**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-01 | As a Bank User Administrator, I want to manage my bank's Users and Business Roles, so that access follows least privilege. | FR-01 | AC-01.2 |
| US-02 | As a Bank Approver, I want the User Administrator unable to grant itself transaction authority, so that segregation of duties holds. | FR-01, NFR-04 | AC-01.2 |
| US-03 | As a User, I want to sign in with a local account of my own Organization, so that no shared identity provider is a point of control. | FR-01, NFR-03 | AC-01.1, AC-N03.1 |
| US-04 | As a Bank Operator, I want the backend to select the Signing Identity for my authorized operation, so that I never handle or choose ledger keys. | FR-01 | AC-01.3 |
| US-05 | As a Bank Viewer/Auditor, I want read-only access to my bank's transactions and audit logs, so that I can audit without being able to move value. | FR-01 | AC-01.2 |
| US-06 | As a BI Infrastructure Administrator, I want every Organization's stack deployed from one codebase with BI-only modules enabled by configuration, so that there is no shared application runtime. | NFR-03 | AC-N03.1 |
| US-07 | As a Bank Operator, I want one RD Settlement Wallet and one DFABI Holding Wallet for my bank, so that my holdings of every Series are in one place per function. | FR-01 | AC-01.4 |

**Product, Series and Asset Instance**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-08 | As a BI Operator, I want to create a Product by choosing an Asset Template and approved Contract Modules, so that a new Product needs no code. | FR-02, NFR-01 | AC-02.1, AC-N01.1 |
| US-09 | As a BI Operator, I want to prepare a Series with its terms and submit it for approval, so that deployment follows approved terms only. | FR-02 | AC-02.2 |
| US-10 | As a BI Approver, I want to approve only Series I did not submit, so that maker-checker holds. | FR-02 | AC-02.2 |
| US-11 | As an Issuer Representative, I want to approve an SBN Series on behalf of the Government, so that BI never acts as the SBN Issuer. | FR-02 | AC-02.2 |
| US-12 | As a BI Operator, I want the BDT v2.1 document validated, approved and pinned before any contract is deployed, so that the terms CID never changes when deployment completes. | FR-02, NFR-02 | AC-02.3, AC-N02.1 |
| US-13 | As a BI Operator, I want an interrupted deployment to resume without creating a second Asset Instance, so that a Series has at most one active instance. | FR-02 | AC-02.4, T11-B |
| US-14 | As a BI Operator, I want an Asset Instance unusable until it is activated, so that no mint or transfer happens on a half-deployed instance. | FR-02 | AC-02.5 |
| US-15 | As a Bank Operator, I want my application to discover a new Asset Instance from the registry, so that no address is configured by hand. | FR-02 | AC-02.6 |
| US-16 | As a Bank Viewer/Auditor, I want to fetch a Series' approved terms by CID and check them against the registry, so that I can trust the term sheet I read. | NFR-02 | AC-N02.1 |
| US-17 | As any Organization, I want an unauthorized Noto implementation change detected and the instance marked `COMPROMISED`, so that I stop operating on a tampered asset. | FR-02, NFR-04 | T12-B, B-COMP |
| US-18 | As a BI Operator, I want to reopen a Series with a new Tranche under its own cap, so that later issuance reuses the Asset Instance. **[Extended]** | FR-02 | AC-X.1 |

**RD conversion and transfer**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-19 | As a Bank Operator, I want to request RD Issuance from my Giro Account, so that my bank holds RD for settlement. | FR-03 | AC-03.1, AC-03.2 |
| US-20 | As a Bank Approver, I want to approve each conversion request before it leaves my bank, so that no single User moves value. | FR-03, FR-05 | AC-01.2 |
| US-21 | As a BI Operator, I want RD minted only after Mock RTGS confirms the debit, so that no unbacked RD exists. | FR-03 | AC-03.2 |
| US-22 | As a Bank Operator, I want a repeated issuance request to have one effect, so that a retry never debits or mints twice. | FR-03 | AC-03.1, T30 |
| US-23 | As a BI Approver, I want a debit compensated only after the pending mint is proven unable to land, so that a refund never coexists with a late mint. | FR-03 | AC-03.3, T14-B |
| US-24 | As a Bank Operator, I want to transfer RD to another bank, so that we can settle interbank obligations. | FR-04 | AC-04.1 |
| US-25 | As a Bank Approver, I want my bank's own limits and counterparty restrictions enforced by our backend, so that our internal risk policy applies before the ledger. | FR-04 | AC-04.2 |
| US-26 | As a Bank Operator, I want to redeem RD into my Giro Account with the credit following a final burn, so that RD and giro are never both live. | FR-05 | AC-05.1, T13-B |
| US-27 | As a Bank Operator, I want to cancel an RD Redemption before the burn is final, so that my RD returns to my Wallet. | FR-05 | AC-05.1 |
| US-28 | As a BI Supervisor, I want to see the supply invariant `T = S + I_p + R_p` and any unexplained difference, so that unbacked RD is detected. | FR-03, FR-05, FR-14 | AC-03.4 |

**Auction and Primary Award**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-29 | As a BI Operator, I want to open an Auction for a Series and Tranche with a bid window and pricing method, so that banks can bid. | FR-06 | AC-06.1 |
| US-30 | As a Bank Operator, I want to submit a bid that only BI and my bank can see, so that competitors learn nothing. | FR-06 | AC-06.1, AC-06.2 |
| US-31 | As a BI Operator, I want to set Awards from the ranked bids for a BI Approver to approve, so that Awards follow the configured pricing method under maker-checker. | FR-06 | AC-06.1, AC-06.3 |
| US-32 | As a Bank Operator, I want to verify the atom against the approved Award and the prepared DFABI leg before I delegate my RD, so that I never rely on BI's message alone. | FR-07 | AC-07.2 |
| US-33 | As a bank, I want my Primary Award to settle both legs or neither, so that I never pay without receiving DFABI. | FR-07, R3 | T16-B, AC-07.2 |
| US-34 | As a Bank Operator, I want to execute a fully delegated atom myself while BI's node is down, so that a prepared settlement completes. | `BI-OUTAGE-EXEC` | T1, AC-14.4 |
| US-35 | As a bank, I want my RD back by itself once an Award did not settle by its cut-off, so that my funds are never left locked. | FR-07, FR-14 | T16-B |
| US-36 | As a BI Operator, I want unsold custodian inventory burned after every Award of a Tranche is terminal, so that minted equals settled plus burned. | FR-07 | AC-07.3 |
| US-37 | As a BI Operator, I want Primary Award proceeds swept per Tranche to the issuer's account, so that Treasury funds never mix with coupon or Redemption allocations. | FR-12 | AC-12.2 |
| US-38 | As a Bank Operator, I want to submit a non-competitive bid. **[Extended]** | FR-06 | AC-X.2 |

**Secondary Settlement**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-39 | As a selling Bank Operator, I want to propose a trade directly to another bank, so that no BI matching service is involved. | FR-08, FR-09 | AC-09.1 |
| US-40 | As a buying Bank Operator, I want my acceptance to bind one exact proposal version, so that terms cannot change after I accept. | FR-08, FR-09 | AC-09.1 |
| US-41 | As a selling Bank Operator, I want to deliver DFABI free of payment after a verified acceptance, so that a FoP trade settles in one transfer. | FR-08 | AC-08.1 |
| US-42 | As a bank, I want a FoP transfer past the trading cutoff or inside a freeze window to revert on the ledger, so that a late scheduler cannot let it through. | FR-08 | T17-B, T20 |
| US-43 | As a bank, I want a secondary DvP to settle both legs or neither, so that delivery and payment are atomic. | FR-09, R3 | T16-B, T27-B |
| US-44 | As a bank, I want BI able to execute but never cancel a trade it is not party to, so that only the two counterparties control cancellation. | FR-09 | AC-09.2 |
| US-45 | As a buying bank, I want a trade priced cum-coupon never to settle ex-coupon at the old amount, so that I am not overcharged. | FR-09, FR-10 | AC-09.3 |
| US-46 | As a bank, I want no other bank or Besu observer to learn the amount, holder or Wallet of my trade, so that my positions stay confidential. | R1, PRIV | T25-B, AC-PRIV |
| US-47 | As a Bank Operator, I want application earmarks deducted from my available balance before a Noto lock exists. **[Extended]** | FR-09 | AC-X.3 |

**Coupon**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-48 | As a BI Operator, I want a Coupon Event to fix ownership at the Record Date checkpoint, so that Entitlements follow canonical holdings. | FR-10 | T18-B, AC-10.2 |
| US-49 | As a BI Approver, I want each Coupon Event funded once for exactly the approved total, so that the RD supply invariant holds. | FR-10 | AC-10.1 |
| US-50 | As a Bank Viewer/Auditor, I want to receive only my bank's Entitlements with their checkpoint and commitment, so that I can verify them. | FR-10 | AC-10.4 |
| US-51 | As a bank, I want each Entitlement paid exactly once, so that a retry never pays twice and a failed transfer never marks it paid. | FR-10 | T19-B |
| US-52 | As a BI Operator, I want a blocked Entitlement held while the others are paid, so that one dispute never delays every holder. | FR-10 | AC-10.3 |

**Maturity, Redemption and Retirement**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-53 | As a Bank Operator, I want to redeem my holding at Maturity in one atom, so that my DFABI is burned only if I am paid. | FR-11, R3 | T21 |
| US-54 | As a bank, I want BI never to burn my holding, so that redemption is always my own authorized act. | FR-11 | AC-11.1 |
| US-55 | As a Bank Operator, I want a missed deadline to end only that attempt, so that I can redeem again without losing the payment right. | FR-11 | T22 |
| US-56 | As a BI Operator, I want Redemption refused before the maturity date, so that principal is never paid early. | FR-11 | T23 |
| US-57 | As a bank, I want my final SBN coupon paid independently of my principal, so that a late burn-lock never delays a payable coupon. | FR-10, FR-11 | AC-11.2 |
| US-58 | As a BI Approver, I want Retirement allowed only when every obligation is settled and supply is zero, so that no holder is left unpaid. | FR-12 | AC-12.1 |
| US-59 | As an Issuer Representative, I want to approve the Retirement of an SBN Series, so that the issuer's consent is recorded. | FR-12 | AC-12.1 |

**Policy administration**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-60 | As a BI Policy Administrator, I want to change limits, eligibility and status flags without redeploying, with an audit trail, so that policy evolves under control. | FR-13 | AC-13.1 |
| US-61 | As a BI Policy Administrator, I want immutable parameters impossible to change through policy functions, so that scale and denomination stay fixed. | FR-13 | AC-13.2 |
| US-62 | As a bank, I want a freeze or policy change never to block cancellation or the return of my locked assets, so that policy cannot trap my funds. | FR-13, FR-14 | AC-13.3 |
| US-63 | As a BI Policy Administrator, I want a dedicated conversion pause, so that a supply incident does not close the whole market. | FR-13 | AC-13.1 |

**Recovery and reconciliation**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-64 | As a Bank Operator, I want a Recovery Console showing my Settlement Attempts and stale locks, so that I can recover them under maker-checker. | FR-14 | AC-14.2 |
| US-65 | As any Organization, I want a timeout held as `UNKNOWN` and checked before any retry, so that a settled transaction is never settled again. | FR-14, NFR-05 | T28 |
| US-66 | As any Organization, I want my application views rebuilt from canonical ledger state after a restart, so that my database never replaces ledger truth. | FR-14 | T29 |
| US-67 | As a BI Operator, I want no queued transaction to run on a stale mirror after BI's node restarts, so that policy is never enforced on wrong balances. | `BI-OUTAGE-SAFETY` | T26-B |
| US-68 | As a BI Operator, I want a restricted mirror correction for a failed callback, so that a permanent mirror lag is fixed without touching ownership. | FR-14 | AC-14.3 |
| US-69 | As a settlement party, I want a near-simultaneous execute and cancel to give one outcome both backends agree on, so that state never forks. | FR-14, R3 | T27-B |

**Supervision, security and platform**

| # | Story | Req | Acceptance |
|---|---|---|---|
| US-70 | As a BI Supervisor, I want to see all ledger activity BI sees as notary, with my access audited, so that supervision is possible and accountable. | FR-15 | AC-15.1 |
| US-71 | As a bank, I want BI to have no automatic access to my negotiations or application database, so that supervision stops at the ledger. | FR-15, R1 | AC-15.2 |
| US-72 | As any Organization, I want operational logs free of amounts, Wallet mappings and payloads, so that logs are not a leak path. | NFR-04 | AC-N04.2 |
| US-73 | As a BI Infrastructure Administrator, I want every runtime and contract artifact pinned with recorded provenance, so that what runs can be proven. | NFR-06 | AC-N06.1, T32-B |
| US-74 | As a BI Infrastructure Administrator, I want every v2 node on the mandatory sequencer configuration and sizing, so that the RD hook group does not stall under load. | NFR-07 | AC-N07.1 |

---

## 2. Domain model and canonical data model

### 2.1 Asset model

`Asset Class` (Cash, Bond) → `Asset Template` (Cash Token, Fixed Income Bond) → `Product` (RD; SRBI; SBN) → `Series` → `Asset Instance`.

- A **Product** is BI-defined configuration: identifier and name, supported BDT attributes, default values and configurable parameters, selected Contract Modules, participant eligibility, lifecycle configuration and supported settlement mechanisms. Creating a Product deploys nothing (ADR-0001).
- A **Series** is one issue of a bond Product with its own terms and lifecycle. It may exist as a business record before its Auction. Its **Asset Instance** is deployed once its terms are final and approved, before Primary Award settlement.
- A **Tranche** is one issuance into a Series, with its own approved cap. The first issuance is the first Tranche. Later Tranches (reopening) are **[Extended]**.
- **RD** is the Product of the Cash Token template. There is exactly one active RD Asset Instance, deployed through the same flow as a Series. RD has Cash Token metadata and no securities BDT document.
- Each Series is bound to the terms version and the Contract Module version it was issued with. Changing a Product never changes a Series already issued. A new module version applies only to new Series.
- Product display names are configuration. The glossary term stays SBN; the display name ("SBN Simulasi") and Series code pattern (`SBN-SIM-{sequence}`) keep the simulation marker visible in every application.

### 2.2 Contract composition per Asset Instance

| Asset | Composition | `InterestType` |
|---|---|---|
| RD | Noto + RD core hook | n/a |
| SRBI | Noto + DFABI core hook + Discount Module | `ZERO_COUPON` |
| SBN | Noto + DFABI core hook + Fixed Coupon Module | `FIXED` |

There is no Cash Module (ADR-0006 amendment, ADR-0018). A new capability (floating rate, amortizing, callable, putable) needs a new Contract Module with its own development and validation. `InterestType` is not the only extensibility dimension: lifecycle and repayment traits are separate ones.

### 2.3 Parties, Wallets and Signing Identities

Organization, User, Business Role, Wallet and Signing Identity are distinct entities. Holders are wholesale only.

**Wallets** own assets. A Wallet is never an atom executor or canceller.

| Wallet | Owner | Function |
|---|---|---|
| `<bank>.rd.settlement` | each bank | RD Issuance, transfer, DvP cash leg, RD Redemption, coupon and Redemption receipts |
| `<bank>.dfabi.holding` | each bank | holds every Series (each Series is a separate Noto) |
| `bi.rd.treasury` | BI | Treasury Wallet: receives Primary Award proceeds, pays coupons and Redemptions; never mints |
| `bi.custodian` | BI | DFABI inventory between mint and distribution; issuer inventory, never circulating supply |

More function Wallets per bank MAY be added by configuration. Eligibility is evaluated per Wallet, Product, Series and operation type.

**Signing Identities** on BI's node, one per function (ADR-0002):

| Signing Identity | Function | Constraint |
|---|---|---|
| `<series>.<instance>.notary` (for example `rd.<instance id>.notary`, `srbi-001.<instance id>.notary`) | notary of one Asset Instance | unique per Asset Instance, RD included; the notary key of a `COMPROMISED` instance is never reused by its replacement (replacement and migration of a notary key are out of scope) (decisions of 2026-12-18); never a Minting Wallet; no issuer rights at hook-policy level |
| `bi.rd.minter` | authorizes RD mint | never holds a balance; never registers or voids a Conversion Reference |
| `bi.rd.conversion.registrar` | registers Conversion References in the RD hook against verified Mock RTGS funding; voids an eligible reference under the approved compensation workflow (§5.2) | never mints, never holds a balance; distinct from `bi.rd.minter`, the notary and the deployment identity; no Business Role of its own |
| `bi.dfabi.minter` | authorizes the mint of every DFABI Series (the Series' Minting Wallet), only to `bi.custodian` | never holds a balance; one identity for all Series in the sandbox, each Series' hook still checks its own authorization and caps |
| `bi.rd.redemption` | delegate for RD Redemption burn-locks | never owns RD |
| `bi.policy.admin` | changes private policy parameters; registers the approved Tranche and authorizes its mint, each behind a business maker-checker (§6.5) (decisions of 2026-12-18); in the RD hook, registers the `REDEMPTION` Payment Authorizations of an approved and funded Redemption Event (§5.10) (final review, 2026-12-19) | cannot change immutable parameters; distinct from `bi.dfabi.minter`, so the identity that authorizes a mint never mints; registers no Coupon Event and authorizes no coupon payment |
| `bi.coupon.servicer` | coupon servicing only (§5.9): in a DFABI core hook, `registerCouponEvent` and `recordEntitlementPayment`; in the RD hook, the coupon Payment Authorizations | changes no policy, Tranche or status, mints nothing and holds no token; the `COUPON` transfers stay `bi.rd.treasury`'s, and the hook lets them through only under its authorizations |
| `bi.asset.registrar` | writes `AssetRegistry` registrations, metadata and status | under maker-checker |
| deployment identity | the only identity that deploys into a hook group; binds Noto to the hook and activates it | only through the deployment saga, which BI's backend orchestrates |
| recovery identity | restricted mirror correction | §9.7 |
| `<org>.atom.<atomRef>` | executor or canceller of one atom | unique per atom, never reused [PROVISIONAL: T24] |

A Signing Identity another node must reach is addressed as `<walletId>@<orgId>` (for example `rd.<instance id>.notary@bi`) (decisions of 2026-12-18).

Separation of Signing Identities is logical. All BI identities live on BI's Paladin node; the ledger does not stop a caller on that node from submitting as another BI identity. The separation is a BI operational control enforced by backend allowlists and node access control, and the BI node administrator is a trusted boundary (§8.3).

Issuer, custodian and notary are distinct functions. For SBN the Government stays the business **Issuer**; BI is **Tokenization Operator** and provides the simulated **Issuer Representative**.

### 2.4 Canonical data and enforcement responsibilities

| Store | Canonical for | Never |
|---|---|---|
| **Noto** | ownership, supply, spendability, mint, transfer, burn and lock state | |
| **Pente** (BI-only group per Asset Instance) | private policy state and business-rule enforcement; Entitlement commitments; payment authorizations | a source of ownership: the hook mirror is derived and must be reconciled against Noto before it is used for enforcement |
| **Besu** | finality, atomic settlement, the public settlement guard, `AssetRegistry` | |
| **`AssetRegistry`** | Terms Manifest CID, Asset Instance binding, metadata, lifecycle status | a source of ownership; a status change there alone never activates or stops an instance |
| **Mock RTGS** | simulated Giro Account balances and funding accounts | |
| **Mock D-ETP** | Auctions and Awards | settlement status, which comes from the ledger |
| **IPFS** (private swarm) | approved terms and non-confidential documents | confidential data, even encrypted |
| **Application database** (per Organization) | business workflow, operational records, read models, commitment preimages and salts | the source of balances or ownership; never hand-edited to replace ledger truth |
| **BI backend** | the versioned Business Calendar (authoritative source; distributed per §7.9) | |

Three architecture invariants hold throughout:

1. **Noto is canonical** for ownership, supply and spendability.
2. **Pente enforces private policy**: eligibility, limits, lifecycle, operational controls.
3. **Besu enforces finality and atomic settlement**: atoms, the public guard, deadlines, the registry.

### 2.5 Series terms and the BDT document

A Series' approved contractual terms are recorded as an ICMA Bond Data Taxonomy v2.1 XML document, pinned to the private IPFS swarm and bound on-ledger through the Terms Manifest that references its CID (ADR-0006, [Dynamic asset and instrument series deployment](https://github.com/radityaaa43/RD-v2/issues/10)). Three things are kept apart: structured BDT data (canonical, machine-readable, used for calculation), the human-readable term sheet, and the ledger reference to the version in force. Calculations read structured data.

**Series terms (minimum).**

| Field | Applies to | BDT mapping or note |
|---|---|---|
| Series code and name | all | `SecurityShortName`; `OtherIdentifier` with `OtherIdentifierSchema` `BI SRBI series code` or `SBN-SIM series code`; unique, immutable after activation; `ISIN` omitted, no synthetic ISIN |
| Product reference, terms version | all | `BDTVersion` `2.1.0` |
| pricing type | all | `InterestType`: `ZERO_COUPON` (SRBI), `FIXED` (SBN) |
| Denomination | all | `Issuance/SpecifiedDenomination`; immutable after deployment |
| issue date | all | contractual Issue Date; unchanged on reopening |
| maturity date | all | `Product/Maturity` |
| redemption at par | all | `Issuance/Redemption` |
| coupon rate, frequency, payment dates, first coupon date and stub, day count | coupon Products | `FixedRatePayment`; default day count ACT/ACT ICMA |
| Record Date | coupon Products | `Issuance/RecordDate` |
| business day center | all | `BusinessDayCenter` `CityCalendar` = `IDJA`; names the center only |
| parties and roles | all | BI: `PartyType` `FINANCIAL_INSTITUTION` (sandbox mapping); SRBI roles `ISSUER`, `TOKENISATION_MANAGER`, `PLATFORM_OPERATOR`; SBN roles `TOKENISATION_MANAGER`, `PLATFORM_OPERATOR`. Republic of Indonesia: `SOVEREIGN`, SBN `ISSUER`, marked as simulated issuance |
| DLT platform | all | `DLTPlatform`: `Type` Hyperledger Besu; `Accessibility` `PERMISSIONED`; `Role` "Registration, Clearing and Settlement" (custody is expressed here as text); `Operator` Bank Indonesia, `PLATFORM_OPERATOR`; `Identifier/Custom` `besu-qbft:1337`, taken from network configuration |

**Rules.**

- The BDT holds approved terms only: no `SmartContract` entries, no contract addresses, no mint time (`Issuance/ExecutionTime` is omitted), no per-bank prices, nominals or Award results.
- The generator MUST pass the three official BDT v2.1 XSDs and business validation before a document can be approved and used by the deployment saga.
- Every change yields a new BDT CID, a new Terms Manifest and CID, and a new terms version; earlier versions remain available for audit, reconciliation and historical reconstruction. A new version never changes terms that already bind earlier holders.
- Three times are kept apart: contractual Issue Date (Series terms), Mint Timestamp (actual ledger mint, which may precede the Primary Award) and Settlement Timestamp (Primary Award finality).
- Terms BDT v2.1 cannot express are sandbox extensions carried in the Terms Manifest (below): the discount convention, coupon rounding, the business days in the Record Date offset, the ex-coupon convention, ledger scale, token symbol and the Business Calendar reference. Auction mechanics and per-winner prices are not terms and stay in BI's backend and Mock D-ETP.

**Terms Manifest** ([Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65), ODQ-1). One JSON document per terms version, pinned to the private IPFS swarm. The ledger binds exactly one `termsManifestCid` per Asset Instance (`AssetRegistry`, §2.6) and is the authoritative reference to the version in force; IPFS lets every Organization fetch and verify the document independently.

| Manifest | Content |
|---|---|
| DFABI Series | manifest version; Series identity (code, Product reference); BDT CID; extension terms: discount convention, coupon rounding, Record Date offset in business days, ex-coupon convention, ledger scale, token symbol; Business Calendar reference; applicable configuration references |
| RD Cash Token | the same structure with an RD attribute schema: token name, symbol, currency (IDR), ledger scale, Mock RTGS conversion account reference; Business Calendar reference |

- Every approved change yields a new manifest and CID; earlier manifests stay available.
- `ledgerScale` never changes through a manifest change on a token instance already in circulation.
- A manifest holds only information authorized for distribution to the Organizations concerned (§2.10).

**Product presets** (configuration, from [Pre-deploy configuration fields for Cash and Bond asset templates](https://github.com/radityaaa43/RD-v2/issues/21) and [Roles and policy parameters per asset template: best practice](https://github.com/radityaaa43/RD-v2/issues/22)):

| | SRBI | SBN |
|---|---|---|
| Issuer | BI | Government (simulated); BI is Tokenization Operator |
| pricing | true discount, 360-day basis, redeemed at par | fixed coupon |
| coupon | none | semi-annual; ACT/ACT ICMA; long first coupon allowed |
| default Denomination | Rp1.000.000.000 | Rp1.000.000 |
| trading cutoff | end of day (WIB) on the business day before Maturity | the final coupon Record Date |
| Record Date | 1 business day before Maturity | 2 business days before each coupon |
| primary eligibility | monetary-operation banks | Dealer Utama |

The cutoff and Record Date values are sandbox conventions, not a claim about every real instrument.

**Calculation convention** (decisions of 2026-12-18). Price, yield and cash settlement amount are computed from the Terms Manifest convention and the Auction's settlement date; Mock D-ETP refuses a bid or an Award that disagrees with them:

| | SRBI (true discount, ACT/360) | SBN (fixed coupon, ACT/ACT ICMA) |
|---|---|---|
| price from yield | `P = 100 / (1 + y · d / 360)`, `d` the days from the settlement date to Maturity; exact, rounded half up to five decimals | the coupon flows and redemption discounted at `y / 2` per quasi-coupon period, the first period fractional, long first coupon by quasi-coupon dates; clean price rounded half up to five decimals |
| cash settlement amount | `Nominal × P / 100` | `Nominal × P / 100` plus accrued interest since the last (quasi-)coupon date, ACT/ACT ICMA |
| rounding | `Nominal × P / 100` must be whole sen: a bid or Award whose amount is not is refused, never rounded | the same for the principal; accrued interest rounded half up to whole sen |

The settlement date is on or after the WIB date the bid window closes, on or after the issue date and before Maturity.

**Cash Token (RD) metadata**: token name, symbol, currency (IDR), ledger scale and the Mock RTGS conversion account. No initial supply, no interest, no maturity.

### 2.6 On-ledger data

Only data a contract must read to enforce policy or settle goes on-ledger.

| Location | Data |
|---|---|
| **`AssetRegistry`** (Besu, public) per Asset Instance | Asset Instance id and Series code; terms version and `termsManifestCid`; module version; bound Noto, group and hook addresses; lifecycle status. For bond Series also: `tradingCutoff`, maturity date, and an optional Record Date freeze window (Record Date checkpoint and payment date). RD has no `tradingCutoff`. |
| **Atom** (Besu, public) | operation list, per-atom executor and canceller addresses, settlement deadline, Award or trade commitment, cancellation calldata |
| **Pente private state** | authorized Signing Identities; eligibility registry; Denomination; supply caps per Tranche and cumulative; limits; freeze and pause flags (a per-Wallet freeze stays private); market status; lifecycle status; Conversion References; Entitlement batch commitments; payment authorizations; policy version; the mirror |
| **Noto** | asset identity, ownership, spendability, mint, transfer, burn and lock state |
| **Off-ledger** (app DB; IPFS for non-confidential only) | coupon rate and schedule, day count, issue date, formulas and rounding, full term sheet, Awards, trades, Entitlements, commitment preimages and salts |

Registry status MUST match the hook's private lifecycle status. If either update fails, the instance does not proceed with operations that depend on the change.

### 2.7 Amounts and precision

| Parameter | Decision (ADR-0003) |
|---|---|
| ledger scale | 4 for RD and every DFABI Series (Noto `decimals()`); 1 raw unit = Rp0.0001; immutable |
| business cash precision | whole sen everywhere (decisions of 2026-12-18): every RD settlement amount, cash settlement amount of an Award, coupon and Redemption amount and Mock RTGS movement is a multiple of 100 raw units |
| DFABI quantity | Nominal: the face amount in rupiah, a multiple of the Series Denomination; unit count = Nominal / Denomination (derived) |
| calculation and rounding | off-ledger, exact integer or decimal arithmetic; contracts never recompute a formula |
| atom amounts | the exact approved amounts; no repricing, re-rounding or change after preparation |
| representation in applications | BigInt or decimal strings; raw amounts exceed JavaScript's safe integer range |

Examples: Rp1 = 10,000 raw; Rp100,000,000 Nominal = 1,000,000,000,000 raw; Rp97,123,450.00 = 971,234,500,000 raw. RD and DFABI share the numeric scale but stay different assets.

### 2.8 Commitments

Every commitment is an **unsigned EIP-712 struct hash** (ADR-0018).

| Property | Rule |
|---|---|
| domain | `{name: "RD-v2", version, chainId, verifyingContract}`; one canonical domain so hashes match in every group |
| `chainId` | configuration (`CHAIN_ID`), the same in every Organization; each backend compares it with its own Besu node's `eth_chainId` at start and refuses to start on a mismatch; the domain never changes, so a stored commitment still verifies after a restart with the same configuration (decisions of 2026-12-18) |
| `verifyingContract` | fixed deterministically per commitment kind, not taken from whichever contract stores it |
| struct types | `NotoData`, `AwardCommitment`, `RecordSnapshot`, `EntitlementBatch`, `ConversionReference`, each with an explicit schema and schema version |
| amounts | integers in ledger units, never floating point |
| salt | 32-byte CSPRNG value per commitment |
| retry | the same commitment keeps the same salt and hash |
| storage | salt and preimage stored privately in the app DB of the parties concerned |

EIP-712 gives structured hashing and domain separation, not replay protection: single-use enforcement stays in the hooks. A hash grants no authority: a hook verifies a commitment against approved private data and never trusts a user-supplied hash.

Three separate cryptographic mechanisms exist and are never substituted for each other:

| Mechanism | Purpose |
|---|---|
| EIP-712 commitment | data integrity and binding |
| Business Message signature | authenticates the sending Organization |
| Paladin transaction signature | authorizes the ledger transaction |

**Noto `data`** carries only a `NotoData` commitment binding transaction context, operation type, reference, Wallet, amount and salt. Never in `data`: a plaintext Conversion Reference, Organization identity, Wallet identifier, amount or payment instruction.

### 2.9 Off-ledger records

Each Organization's application database holds the records below. Fields listed are the decided minimum; physical schema is an implementation matter. Monetary fields are integers in raw units or decimal strings.

| Record | Held by | Minimum content |
|---|---|---|
| Organization, User, Business Role assignment | each Organization | local accounts; role assignments; User → Business Role → authorized operation → Signing Identity mapping |
| Wallet reference | each Organization | Wallet, function, its Signing Identity reference (keys stay in the Paladin key manager) |
| Product | BI | §2.1 content; selected Contract Module versions |
| Series, Tranche | BI (banks hold a read model from the registry, the Terms Manifest and the BDT) | Series terms (§2.5); terms version, Terms Manifest CID and BDT CID; Tranche Reference; approved cap; approval trail |
| Deployment saga | BI | status `DRAFT → PENDING_APPROVAL → APPROVED → DEPLOYING → DEPLOYED → ACTIVE`; per step: deployment reference, transaction id, receipt, contract address, verification status |
| Asset Instance read model | each Organization | registry fields; implementation address and bytecode hash baseline; integrity status |
| Auction, bid | Mock D-ETP (source of truth); bidder holds its own bids | Series, Tranche, date, target Nominal, bid window, method; bid Nominal and yield or price |
| **Award** | Mock D-ETP (source of truth); BI backend and the winning bank hold settlement state | Award reference; Series and Tranche; bank; Nominal; price; exact RD settlement amount; settlement date; state (§5.6); `AwardCommitment` preimage and salt |
| **Conversion** | BI backend; the requesting bank | `requestId`; Conversion Reference; conversion type; Wallet; amount; Mock RTGS confirmation; state (§5.2, §5.4); `ConversionReference` preimage and salt |
| Trade | the two counterparties only | Trade Proposal and Trade Acceptance (§5.8); state |
| Coupon Event, Redemption Event | BI | event id; Asset Instance and Series; Record Date; funding Conversion Reference; approved total; state |
| Record snapshot | BI | Coupon Event id, Asset Instance and Series, Record Date, checkpoint block number, hash and timestamp, terms version, eligible Nominal per holder, snapshot commitment |
| **Entitlement** | BI; each bank holds only its own | Coupon or Redemption Event id, Entitlement id, Asset Instance, snapshot checkpoint, paying Wallet, recipient Wallet, approved amount, terms version, payment purpose; state (§5.9) |
| **Settlement Attempt** | each Organization | business object reference and operation type; attempt id and number; Signing Identities; ledger transaction references; lock and atom references; idempotency keys; settlement deadline; recovery status; canonical finality evidence |
| Business Message outbox and inbox | each Organization | envelope (§7.2); delivery and processing state |
| Listener checkpoints | each Organization | per listener position; deduplication keys |
| Reconciliation run and finding | each Organization | scope; checkpoint; class (`EXPECTED`, `OVERDUE`, `UNKNOWN`, `MISMATCH`); incident link |
| Policy change audit | BI | `policyVersion`; parameter; old and new value; maker and checker; time |
| Provenance record | BI | §3.7 |
| Sensitive audit trail | each Organization | separate private storage with access control and a retention policy |

### 2.10 IPFS data placement

A private IPFS swarm (shared swarm key, no public peering, no public gateway), one node per Organization, each pinning what concerns it.

| On IPFS | Never on IPFS, not even encrypted |
|---|---|
| approved term sheets, BDT documents, Terms Manifests, instrument metadata, reference documents | Award results, holdings, RD and DFABI balances, transaction details, Entitlements, confidential Wallet data, settlement instructions, private business agreements |

---

## 3. Application and deployment architecture

### 3.1 Topology

One codebase, four independent deployments (ADR-0005, [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59)).

| Component | Placement |
|---|---|
| frontend, backend | dedicated per Organization |
| application PostgreSQL | dedicated per Organization |
| Paladin node, with its own database | dedicated per Organization |
| key manager | dedicated per Organization (Paladin key manager) |
| IPFS node | dedicated per Organization; private swarm |
| Besu QBFT validator network (chain id 1337) | **shared** |
| Mock RTGS, Mock D-ETP | independent services with their own databases, in BI's environment |

- End state: each Organization runs its stack, Paladin node included, on its own infrastructure, and reaches only its own Paladin node; no Organization has a route to another's node RPC. Hosting the sandbox on two shared clusters is a current limitation, not the target.
- Planned namespaces: `rd-v2-bi`, `rd-v2-bank-a`, `rd-v2-bank-b` on cluster c1-jakarta; `rd-v2-bank-c` on cluster c2-singapore.
- The four dedicated RD-v2 Paladin nodes are the **target architecture, not a finished deployment**. Deploying them is outside specification assembly and needs a capacity assessment, resource allocation and deployment approval first: a read-only check on 2026-12-17 showed node memory use at 55-84% and memory limits overcommitted 100-300%. RD-v2 development and testing never use the shared nodes `paladin-node1` to `paladin-node4`.
- An Organization's application PostgreSQL and its Paladin database are functionally separate.
- There is no shared application database, backend, identity provider, message broker, log aggregator or certificate authority.
- One frontend image and one backend image serve every Organization. BI-only modules (Product and Series management, deployment, conversion, policy administration, servicing, Mock adapters) are switched on by deployment configuration and enforced by backend authorization, not by hiding menus.
- One TypeScript monorepo holds the backend and frontend apps, shared packages (Business Messages, JSON Schemas, financial calculations), the contracts, the Mock RTGS and Mock D-ETP services, infrastructure and cross-seam tests. The layout is a starting point, built as the slices need it. Shared packages share code and data contracts only, never operational state or credentials.
- Every Paladin call goes through the backend's Paladin adapter.
- No high availability, disaster recovery or hardening beyond this document.

### 3.2 Communication planes

| Plane | Carries | Protection |
|---|---|---|
| 1. Inter-Organization backend communication | signed **Business Messages**, backend to backend | mTLS, message signature, replay protection, idempotency, persistent outbox and inbox |
| 2. Paladin peer transport | private state distribution, endorsement, notarization | Paladin transport; peer checks under test [PROVISIONAL: T8, T9, T10-A] |
| 3. Shared Besu QBFT network | public contracts, atomic settlement, finality | QBFT consensus; trust in the validator set and quorum |

A Business Message never counts as settlement. Paladin privacy-group messaging is not used for Business Messages.

### 3.3 Backend components

Every Organization's backend contains:

| Component | Responsibility |
|---|---|
| Authentication and RBAC | local accounts, sessions, Business Roles, maker-checker (§3.4, §6.5) |
| Signing Identity binding | maps User → Business Role → authorized operation → Signing Identity; sets `from`; method and operation allowlist |
| **Paladin adapter** | the only code that touches the Paladin SDK; exposes domain-level ownership, lock, receipt and spendability queries and hides SDK shapes such as `IState.locks` (ADR-0015) |
| Event intake | Paladin receipt and event listeners with persistent checkpoints, deduplication, automatic reconnect and event recovery |
| Business Message service | signing, verification, replay protection, outbox and inbox |
| Registry listener | discovers Asset Instances from `AssetRegistry` events plus periodic reconciliation |
| Implementation integrity monitor | §8.7 |
| **Recovery Engine** | Settlement Attempts, canonical state inspection, retry, cancellation, lock recovery, escalation (§9) |
| Reconciliation | periodic, on restart and before every checkpoint (§9.5) |
| Recovery Console | §9.8 |
| Workflow modules | conversion requests, bidding, trading, Entitlement views, Redemption |

BI's backend additionally contains: Product and Series management; the BDT generator and validator; the deployment saga; conversion orchestration and the Mock RTGS adapter; the Mock D-ETP adapter; Award settlement orchestration; coupon and Redemption servicing (snapshot projection, calculation, authorization registration); policy administration; the business calendar; supervisory views; the lease renewal and startup barrier (§9.6).

Each backend is the **sole RPC client** of its own Paladin node. Kubernetes NetworkPolicy opens node RPC to that backend only. v2 uses no OPA, no external policy engine and no custom RPC authorizer plugin.

### 3.4 Authentication and keys

- Local accounts per Organization: Argon2id hashing; server-side sessions with secure HTTP-only cookies and CSRF protection; seeded users; RBAC by Business Role. No shared SSO or central identity provider.
- User authentication is separate from ledger Signing Identities. The frontend never chooses a Signing Identity.
- Ledger private keys stay in each Organization's Paladin key manager; the backend never stores or receives them.
- The Business Message signing key is separate from every ledger Signing Identity.
- End users (including BI Supervisor and BI Operator) have no raw Paladin RPC or database access.

### 3.5 Mock RTGS and Mock D-ETP

- Separate services in BI's environment, each with its own database, API contract and lifecycle, reached by BI's backend through service adapters so that real systems can replace them.
- Banks reach auction and conversion functions only through BI's backend.
- Mock RTGS holds: each bank's Giro Account; BI's RD technical account; a simulated Government account (Rekening Kas Umum Negara); a simulated BI Monetary Operations account.
- Mock D-ETP runs the simple auction workflow of §5.5. Auction rules (bid window, eligibility, minimum bid and increment) are enforced there, not on the ledger.

### 3.6 Platform baseline

Pinned through v2 development and validation (ADR-0015, [Platform baseline and compatibility risks](https://github.com/radityaaa43/RD-v2/issues/50)): the official Paladin release v1.0.1-rc.2, unmodified. It is a pre-release, chosen by the driving developer on 2026-12-18. No fork, no patch, no custom build; no other Paladin version during v2 without a new ADR-0015 decision.

| Component | Baseline |
|---|---|
| Paladin | official release `v1.0.1-rc.2`, image built from `LFDT-Paladin/paladin@67b3c0cf3` (the tag, `979a6692c`, adds only `examples/`), image `docker.io/lfdecentralizedtrust/paladin:v1.0.1-rc.2@sha256:bf3c7bf9e3557d2f3974cf635b0cdce1a1793bca405bb22ed8d5c5dc4d01c5fb` |
| Paladin operator | chart and CRDs `paladin-operator` `1.0.1-rc.2`, image `docker.io/lfdecentralizedtrust/paladin-operator:v1.0.1-rc.2@sha256:d23f40c2be0910039b8c796da21d1c435cfed8553aa35b78606cf72e667fbdd1` |
| Paladin TypeScript SDK | `@lfdecentralizedtrust/paladin-sdk@1.0.1-rc.2` |
| upstream API reference | `v1.0.1-rc.2` |
| Noto | variant 2, `notaryMode: hooks`; implementation `0xca6AbE532ABA748117F9E3E7E487C048A323a953` [PROVISIONAL: T35] |
| privacy domain | Pente |
| base ledger | existing Besu QBFT, chain id 1337 |
| atomic settlement | RD-v2's own `RestrictedAtom`, never unadapted upstream `Atom` |

**Local baseline** (ADR-0022). Until migration to the shared cluster, the base ledger is the local devnet's own Besu QBFT, and the Noto implementation is the one the devnet's chart deploys, pinned by address and bytecode hash in configuration; T35 proves it matches upstream v1.0.1-rc.2. The check of the shared network's implementation above is deferred to cluster migration.

**Prepare-only rule.** v2 flows never send prepare-only transactions.

| Mechanism | Status |
|---|---|
| `ptx_prepareTransaction` | forbidden |
| external submit mode for prepare-only private transactions | forbidden |
| Noto `prepareUnlock` | allowed |
| Noto `prepareBurnUnlock` | allowed where needed |
| Noto `delegateLock` | allowed |
| executing a prepared `spendLock` through `RestrictedAtom` | allowed |

v2 never depends on how the runtime handles prepare-only transactions [PROVISIONAL: T32-A; proven for the build by T32-B].

**Runtime change.** v2 never patches or forks Paladin (ADR-0015). A runtime change is considered only under one of three conditions: (A) a mandatory security gate fails and cannot be adequately mitigated at contract or application level; (B) a reproducible Paladin defect blocks a use case or breaks a v2 invariant; (C) a mandatory capability is missing and cannot be built with smart contracts or application orchestration. Process: reproduce on the baseline, report upstream (privately for a security defect), adopt the fix from an official release, rerun every mandatory validation test; the result is a new approved baseline with a pinned digest and updated provenance. Upstream fixes #1423 (Noto unlock input handling) and #1394 (Pente event contract attribution) are part of v1.0.1-rc.2; T33 and T34-A check them on the baseline.

**Shared cluster change control.** No Paladin image replacement on the shared cluster without explicit approval. A candidate image is tested in an isolated environment first. Every proposed image change carries:

1. justification;
2. source commit and image digest;
3. dependency analysis;
4. impact assessment on other tracks, including Zeto;
5. regression evidence;
6. rollback plan, including persisted state and database compatibility;
7. deployment approval.

### 3.7 Provenance record

Every artifact is pinned and its provenance recorded. Until migration to the shared cluster, the record describes the local deployment and its local Noto baseline (§3.6, ADR-0022).

| Class | Recorded |
|---|---|
| runtime | source commit, Paladin image digest, operator image digest |
| dependency | SDK version, lockfile, compiler version, compiler settings |
| contract | source hash, ABI, creation and runtime bytecode |
| deployment | chain identity, address, deployment transaction, block reference |
| proxy | proxy address, implementation address, implementation bytecode hash (proxy and implementation verified separately) |
| asset binding | Asset Instance id, approved module version, Terms Manifest CID, policy binding |

### 3.8 Technology stack

React + Vite + TypeScript frontend; Fastify + TypeScript backend; PostgreSQL; Solidity contracts with Noto and Pente; Besu QBFT; private IPFS; Kubernetes. The existing central application (Lensa) is a reference for patterns only, with no runtime dependency. Existing library code may be copied and adapted after code review and compatibility testing.

---

## 4. Smart contract architecture

Everything v2 adds is its own Solidity code. None of it modifies the runtime (ADR-0015).

### 4.1 Contract inventory

| Contract | Layer | Instances | Role |
|---|---|---|---|
| RD core hook | Pente private, RD group | 1 | policy entry point for RD; Conversion References; typed payment authorizations; mirror |
| DFABI core hook | Pente private, one group per Series | 1 per Series | policy entry point for a Series; lifecycle; mirror |
| Discount Module | Pente private, same group as its hook | 1 per SRBI Series | discount issuance, primary distribution, secondary transfer, principal Redemption, Maturity |
| Fixed Coupon Module | Pente private, same group as its hook | 1 per SBN Series | the same plus Coupon Event registration, checkpoint binding and Entitlement batch commitments |
| Noto (variant 2, hooks mode) | Paladin domain, UUPS proxy on Besu | 1 per Asset Instance | ownership engine; existing implementation, not v2 code |
| `AssetRegistry` | Besu public | 1 | directory of Asset Instances |
| `RestrictedAtomFactory`, `RestrictedAtom` | Besu public | 1 factory; 1 atom per settlement | atomic multi-leg settlement with separate execute and cancel authority |
| `SettlementDeadlineGuard` (the public settlement guard) | Besu public | 1 | Besu-time and registry checks for atoms and for hooks |
| lease guard | Besu public | 1 | fail-closed control for mirror-dependent operations [PROVISIONAL: T26-A, T17-A] |

### 4.2 Asset Instance structure

Each Asset Instance has: a dedicated notary Signing Identity; a **BI-only** Pente group with external calls enabled; one core hook; for bond Series exactly one Contract Module; one Noto token in hooks mode whose notary authority on Besu is the group address.

- Asset Instances share nothing on-ledger except the public contracts.
- A hook group is never shared by several Asset Instances.
- The core hook is the only policy entry point. A module cannot be called to bypass it.
- The module is bound at deployment, traceable by version and artifact hash, and never swapped.
- The notary Signing Identity in the private EVM is distinct from the Pente group address that is the on-chain notary authority.
- The hook takes the notary address as a constructor argument; the deployer differs from the notary.
- The hook rejects every call whose `prepared.contractAddress` is not its bound Noto. The bind is set once (`bindNoto`) and is required, because anyone can deploy a second Noto pointing at the same hook.
- The hook refuses every operation until activated.

### 4.3 Core hook responsibilities

Common to the RD and DFABI core hooks:

| Responsibility | Rule |
|---|---|
| caller authentication | `msg.sender == notary` on every protocol-facing entry point |
| requester authorization | validate `sender`, `data`, amount and operation context against authorized private state; never authorize on `sender` or `data` alone |
| eligibility | sender and receiver, per Wallet, Product, Series and operation type |
| freeze and pause | per Wallet freeze; per token or Series pause; market status flag |
| precision | RD amounts are whole sen; DFABI movements are multiples of the Denomination, on every issuance, transfer, lock, unlock and Redemption |
| supply control | cap per Tranche and cumulatively per Series |
| lifecycle | status set by BI (§5.11); refuses operations the status forbids |
| locks | correct handling of transfer, mint and burn locks (adapting the logic of upstream PR #1392); no unguarded upstream `NotoLocks` public mutators |
| mirror | private balance and supply mirror, updated by hook callbacks including `handleDelegateUnlock`, validated against the recorded lock and settlement outcome |
| commitments | verify the `NotoData` commitment against approved private data |
| cancel and recovery | always open, regardless of freeze, eligibility, pause or deadline; never redirect assets to another party |

**RD core hook, in addition:**

- Mint only when `sender == bi.rd.minter`, against a Conversion Reference that binds Wallet, amount, conversion type and the Mock RTGS confirmation. Only `bi.rd.conversion.registrar` registers and voids references, so the minter cannot fund its own mint. A reference is single-use; a voided reference makes its pending mint fail [PROVISIONAL: T14-A].
- The hook refuses activation until `bi.policy.admin` has initialized its private policy (§5.1 step 9).
- RD Redemption burn-locks are delegable only to `bi.rd.redemption`.
- The six Garuda limits (§6.3).
- Typed payment authorizations: `COUPON`, `REDEMPTION`, `ISSUANCE_PROCEEDS_SWEEP`. Ordinary Treasury transfers cannot bypass payment authorization. Each authorization is consumed in the same Pente transition as its Treasury transfer [PROVISIONAL: T19-A].
- A dedicated conversion pause flag.

**DFABI core hook, in addition:**

- Mint only when `sender == bi.dfabi.minter` (the minter address is fixed in the Series configuration) and `msg.sender == notary`, only to `bi.custodian`, only while the Series status allows it, only against an approved Tranche and its Tranche Reference, for the authorized amount, within the Tranche and cumulative caps, and never twice for the same Tranche Reference.
- One Tranche per Series in core scope (decisions of 2026-12-18): the Contract Module refuses a second Tranche approval, so the cumulative cap is fixed at the first Tranche approval; `bi.policy.admin` authorizes the Tranche's mint once, and a second authorization is refused. A reopening is **[Extended]** (AC-X.1).
- For a FoP transfer, emits a `PenteExternalCall` to the public settlement guard before the Noto transfer, in the same Besu transaction; a guard revert reverts the whole transition [PROVISIONAL: T17-A, T5].
- Record Date freeze flag where the Product enables it.
- Inventory burn only of custodian balance that is unsold, unlocked, undelegated and tied to no active Award. No forced burn of bank holdings; no `burnFrom`.

### 4.4 `AssetRegistry`

The canonical directory of Asset Instances, on Besu, listened to by every backend.

| Writer | May write |
|---|---|
| `bi.asset.registrar` | registration, metadata (trading cutoff, maturity date, freeze window, pause) and authorized status changes (`TRADING_CLOSED`, `MATURED`, `RETIRED`, `COMPROMISED`), under maker-checker; `RETIRED` only from `COMPROMISED`, and that one takes `bi.approver` |
| the instance's bound Pente group address | only its own instance: `DEPLOYED → ACTIVE` in the transaction that activates the hook, `MATURED → RETIRED` in the transaction that retires it |
| `bi.policy.admin` | nothing here; it administers policy in the private hook |

Rules: one active Asset Instance per Series, so a Series gets a new instance only once its latest one is `RETIRED` or `COMPROMISED`; `RETIRED` is final and a `COMPROMISED` instance only moves to `RETIRED`, so a replaced instance never comes back; the registry is never a source of ownership truth; a Series freeze window may be public, a per-Wallet freeze stays private.

Immutable once registered: Asset Instance id, Series code, terms version, `termsManifestCid`, module version, and the bound Noto, group and hook addresses. A metadata update carries only the metadata fields, so it cannot change them or the status.

### 4.5 `RestrictedAtom`

One atom per settlement: one per Award, one per secondary DvP trade, one per holder per Series for Redemption. There are no partial fills and no atom covering a whole Auction.

| Property | Rule |
|---|---|
| operations | fixed at creation, immutable: first the settlement guard call, then one `spendLock` per leg |
| atomicity | one Besu transaction: every leg settles or the whole transaction reverts |
| executors | every settlement party and BI, each through its per-atom Signing Identity |
| cancellers | settlement parties only; BI cancels only atoms where it is itself a party (Primary Award, Redemption), never a bank-to-bank trade |
| state | execute and cancel are allowed only while pending, are mutually exclusive and irreversible [PROVISIONAL: T27-A] |
| cancel | releases every delegated lock; a failed release is retried (`retryRelease`); cancellation is never blocked by the deadline, a freeze or an eligibility change |
| commitment | carries the Award or trade commitment so each party can verify, before delegating, that the atom binds the right Asset Instances, parties, amounts, deadline and prepared operations |
| cancellation calldata | stored in the atom, so cancellation never depends on a backend reconstructing the payload (ADR-0016) |
| execution and policy | `execute()` runs no hook; policy checked before delegation is not re-run at execution |

External parties may neither execute nor cancel. The notary is not an executor by virtue of being notary.

### 4.6 Public settlement guard

The guard is the first operation of every atom and is also called from the DFABI hook for FoP. It reads Besu `block.timestamp`, never Pente time, and the registry.

| Check | Applies to | Rule |
|---|---|---|
| settlement deadline | secondary DvP atom | `t_exec < D_effective`, `D_effective = min(D_trade, D_cutoff, D_freeze)` |
| | | `D_trade`: the trade deadline; `D_cutoff`: the registry `tradingCutoff`; `D_freeze`: the start of the next Record Date freeze window, for a Series whose Product enables one; for a Series without a freeze window `D_freeze` is not applied |
| attempt deadline | Primary Award atom | `t_exec < D_trade` |
| Redemption window | Redemption atom | `t_maturity ≤ t_exec < D_redemption`; not bounded by the trading cutoff |
| trading cutoff | FoP (from the hook) | `t_exec < D_cutoff`; the hook cannot enforce a trade deadline, which would come from untrusted transfer data |
| freeze window | secondary DvP atom and FoP | execution refused inside a registry freeze window |
| instance status | every atom | execution refused for a `COMPROMISED` Asset Instance |
| instance registration | every atom and FoP | refused for an Asset Instance that is not registered in `AssetRegistry` (decisions of 2026-12-18) |

An expired atom cannot execute but can still be cancelled. The guard applies to execution only, never to cancellation or recovery.

### 4.7 Hook security standard

Mandatory for every hook and module (ADR-0014), each rule proven by negative tests (T31):

1. `msg.sender == notary` on every protocol-facing hook entry point; administrative and internal functions keep access control by their own Signing Identities.
2. Validate `sender`, `data`, amount and operation context against authorized private state.
3. Restrict external call targets and selectors to approved configuration; no arbitrary call or delegatecall; every upgrade selector on the Noto implementation is forbidden; user transaction parameters never choose a target or selector.
4. Protect every state-changing function.
5. No unguarded upstream `NotoLocks` public mutators.
6. Prevent duplicate authorization consumption.
7. Validate `handleDelegateUnlock` against the recorded lock and settlement outcome.
8. Cancellation and recovery can never redirect assets to another party.
9. BI-only membership on every asset hook group. The `NotoLocks` mutator gap and the `handleDelegateUnlock` access gap are acceptable only while that holds; both must be fixed before any non-BI identity joins a hook group.

### 4.8 Immutability and upgrade

| Component | Immutability |
|---|---|
| Contract Module binding | technical, conditional on the Noto implementation staying unchanged |
| Noto implementation | **policy-enforced**: UUPS still technically allows an upgrade authorized by the hook group |
| ledger scale | immutable |
| contractual terms | versioned, with change restrictions |
| policy parameters | mutable under BI authorization |

v2 has no authorized upgrade path. Required controls ([Noto upgradeability under hook-group notary](https://github.com/radityaaa43/RD-v2/issues/39)): only the deployment saga with the dedicated deployment identity deploys into a hook group; nothing is deployed into an active hook group [PROVISIONAL: T7, T11-A]; group membership stays BI-only; BI's backend allowlists by Signing Identity, RPC method, target contract and operation; the saga verifies the Noto implementation address and bytecode hash against the approved version. A bug is fixed only in a new Asset Instance; ownership migration is out of scope.

A rogue contract in a hook group could mint or move tokens without upgrading: upgradeability is the same risk class as a compromised hook group, and both fall inside the BI trust boundary (§8.3).

---

## 5. Transaction sequences and state machines

### 5.0 Common rules

**Leg preparation.** Every DvP leg follows the decided Noto lock lifecycle:

1. `lock` (a transfer-lock, or a burn-lock for Redemption) by the owner's Wallet;
2. `prepareUnlock` (or `prepareBurnUnlock`), fixing the prepared outputs;
3. `delegateLock` to the atom;
4. the atom's `spendLock` at execution;
5. the hook's `handleDelegateUnlock` callback after public settlement, which updates the mirror.

`createTransferLock`, which locks and prepares in one Noto operation, is the preferred implementation for RD and DFABI legs **only once T38 passes**. Until then the sequences below show the separate steps, and DvP capacity figures are conditional estimates (§10).

**Finality.** Two states are kept apart in every flow:

- `LEDGER_SETTLED`: the transaction or atom is final on Besu.
- `SETTLED`: canonical state of every leg is reconciled.

A transaction final on Besu stays final even if a callback or mirror update fails. A settled obligation never becomes `FAILED`, is never cancelled and is never re-executed because reconciliation lags.

**Invariants.**

- One business obligation has at most one successful settlement, whatever the number of Settlement Attempts.
- No obligation becomes `FAILED` or `CANCELLED` while any of its locks is unreleased.
- A party never delegates before verifying the atom. An atom executes only when every delegation is confirmed on the ledger.
- A receipt alone is never proof of settlement.

### 5.1 Asset Instance deployment

Saga in BI's backend, idempotent and resumable. Status: `DRAFT → PENDING_APPROVAL → APPROVED → DEPLOYING → DEPLOYED → ACTIVE`.

| # | Step | Actor |
|---|---|---|
| 1 | configure the Product from approved, versioned Contract Modules | BI Operator |
| 2 | prepare the Series and submit; approve (maker-checker, terms validation); for SBN, Issuer Representative approval | BI Operator, BI Approver, Issuer Representative |
| 3 | prepare the asset documents: generate the BDT v2.1 XML, validate against the three XSDs and business rules, approve, pin to private IPFS, verify the CID (DFABI); build the Terms Manifest (DFABI: BDT CID and extension terms; RD: Cash Token metadata), pin it and verify its CID | BI backend |
| 4 | resolve the notary Signing Identity | BI backend |
| 5 | create the BI-only Pente group with external calls enabled | deployment identity |
| 6 | deploy the module and the core hook into the group (inactive; notary address as constructor argument) | deployment identity |
| 7 | deploy Noto with `notaryMode: hooks` | BI backend |
| 8 | verify Noto's configuration, implementation address and bytecode hash; bind Noto to the hook (set once) | BI backend verifies; deployment identity binds |
| 9 | initialize private policy: eligibility, Denomination, supply cap, limits, status | `bi.policy.admin` |
| 10 | register in `AssetRegistry` as `DEPLOYED` | `bi.asset.registrar` |
| 11 | activate: the hook's activation emits a `PenteExternalCall` that moves the registry entry `DEPLOYED → ACTIVE` in the same transition; the hook refuses activation until step 9 is done | deployment identity, orchestrated by BI backend |

The order has no cycle: Noto fixes its group and hook addresses at deploy and the hook learns its Noto through the bind.

Invariants: no mint or transaction before activation completes; an uninitialized contract is never active; every deploy call carries a Paladin idempotency key; retries never yield two active Asset Instances for one Series; an abandoned partial deployment stays inactive and unregistered. Each step stores its deployment reference, transaction id, receipt, contract address and verification status. Deployment costs 8-9 Besu transactions (*estimated*).

### 5.2 RD Issuance

Funding first, mint second (ADR-0007). `ISSUANCE_REQUESTED → FUNDING_PENDING → FUNDED → MINT_PENDING → ISSUED`.

| # | Step |
|---|---|
| 1 | Bank Operator requests, Bank Approver approves. The bank backend sends `requestId` (idempotency key unique per Organization and operation type), Wallet and amount to BI's backend. |
| 2 | BI's backend creates the Conversion Reference. The same `requestId` returns the same reference; a reference is never reused with a different Wallet or amount. |
| 3 | BI pre-checks policy. Pre-validation never replaces the hook's final validation. |
| 4 | Mock RTGS debits the Giro Account and credits BI's RD technical account, keyed by the reference. |
| 5 | BI's backend verifies the confirmation; `bi.rd.conversion.registrar` then registers the reference in the RD hook, bound to Wallet, amount, conversion type and confirmation. |
| 6 | `bi.rd.minter` mints to `<bank>.rd.settlement`. The hook binds the reference to the destination Wallet and confirmed amount and rejects reuse. |
| 7 | After finality, BI sends a Business Message to the bank. |

**Failure.** A mint timeout is never a failure. Compensation of the debit is allowed only once the mint is proven not final and no longer executable: `bi.rd.conversion.registrar` voids the reference in the hook's private state, BI confirms the void on the ledger, and only then reverses in Mock RTGS; both need maker-checker (**void-before-compensate**) [PROVISIONAL: T14-A]. Void-before-compensate applies only to an issuance whose mint is not final.

### 5.3 RD transfer

A native Noto transfer in hooks mode, `<bank>.rd.settlement` → `<bank>.rd.settlement`, with no atom. The RD hook enforces sender and recipient eligibility, freeze and pause, BI's per-transfer limit, minimum and maximum balance, sen precision, and a valid Signing Identity and operation. The sending bank's backend enforces self-limits, internal counterparty restrictions and operational authorization. One Besu transaction (*measured live*: 235,434 gas, 2.0 s p50 at low load).

### 5.4 RD Redemption

Final burn first, Giro credit second (ADR-0007). `REDEMPTION_REQUESTED → LOCKED → DELEGATED → BURNED → CREDIT_PENDING → REDEEMED`.

| # | Step |
|---|---|
| 1 | Bank Operator requests, Bank Approver approves (`conversion.request`). BI's backend pre-checks policy and the conversion pause, and creates the Conversion Reference before any lock (`conversion.status` `ACCEPTED`). |
| 2 | The bank burn-locks its RD (`from` matches the sender and RD owner) and prepares the burn, in one Noto `createBurnLock`. The RD hook checks the conversion pause, the per-redemption limit and the minimum balance; a refusal locks nothing and ends the redemption `REJECTED`. |
| 3 | The bank delegates the lock to `bi.rd.redemption`, the only allowed delegate, and sends BI the lock (`conversion.lock`). BI checks on its own node that the lock is delegated to it and is the hook's burn-lock of the bank's Wallet and amount. |
| 4 | BI executes the `spendLock` to finality. The burn is final once its `LockSpent` event is in a confirmed block (`conversion.status` `BURNED`). |
| 5 | Based on canonical burn evidence, never on the mirror callback alone, BI credits the Giro Account in Mock RTGS exactly once. |
| 6 | The mirror callback reduces balance and supply; a failed callback is detected by reconciliation [PROVISIONAL: T13-A]. |

**Failure.** Cancellation is available only before the burn is final: BI as delegate runs the lock's `cancelCall`, returning the RD to the bank (`CANCELLED`), at the bank's request (`conversion.cancel`) or by recovery once the attempt passed the conversion settlement time limit. After a final burn, a failed credit is retried until it succeeds and is never answered by a re-mint. `REJECTED` means nothing was locked; `CANCELLED` means the lock returned; neither is ever inferred from a missing reply.

**Supply invariant.** `T = S + I_p + R_p`:

| Term | Meaning |
|---|---|
| `T` | Mock RTGS RD technical account balance |
| `S` | canonical Noto RD total supply, including locked |
| `I_p` | final Giro debits whose mint is not final and not compensated |
| `R_p` | final burns whose Giro credit is not complete |

`T = S` holds only with no pending conversion. A difference explained by valid Conversion References within the conversion settlement time limit is expected; an unexplained or overdue difference is an incident handled under the conversion pause flag, not a full market close. The invariant detects an unfunded mint only while Mock RTGS records and ledger evidence stay accurate (§8.3).

### 5.5 Auction

A plain workflow in Mock D-ETP (ADR-0018). No automated auction engine.

| # | Step |
|---|---|
| 1 | BI Operator creates an Auction: Series, Tranche, settlement date (`settlementDate`), target Nominal, bid window, method `MULTIPLE_PRICE` or `UNIFORM_PRICE`, and its participating banks. The calculation convention (§2.5) comes from the Series terms. |
| 2 | Banks submit competitive bids (Nominal, and yield or price) as signed Business Messages to BI, visible only to BI and the bidder. |
| 3 | The Auction closes when the window ends. |
| 4 | BI Operator determines Awards manually from the ranked bids, consistent with the configured pricing method. BI Approver approves. The ranking is deterministic (ADR-0023): a `PRICE` Auction ranks the highest price first, a `YIELD` Auction the lowest yield first, and equal rates go to the earlier receipt. The Award set is a prefix of the ranking; only the last Award may be partial. BI may award all, part or none of the bids. The backend and the UI show each bid's rank. |
| 5 | An approved Award becomes the settlement instruction of §5.6. |

Validation: bids only inside the window; eligible participants only, taken from the approved Organization configuration (the peer directory) and the Auction's participating banks, never from a hardcoded list (decisions of 2026-12-18); price, yield and cash settlement amount agree with the calculation convention (§2.5); an Award set out of rank order is refused; bid and Award Nominals are multiples of the Series Denomination; an Award never exceeds its bid, the Auction target or the supply cap; an approved Award cannot be edited directly; settlement always runs through the atomic DvP, never in Mock D-ETP. Non-competitive bids are **[Extended]**.

### 5.6 Primary Award

One atomic DvP between two Noto tokens (ADR-0008), one `RestrictedAtom` per Award.

**Inventory.** Mint authorization comes only after every Auction of the Tranche has final Awards (decisions of 2026-12-18): a BI Operator proposes it for the total awarded Nominal, a BI Approver approves, and `bi.policy.admin` authorizes the mint in the hook once. BI's backend refuses it earlier, and the hook refuses a second authorization. `bi.dfabi.minter` then mints the total approved Award Nominal of the Tranche to `bi.custodian`, idempotently per Tranche Reference, never above the approved Tranche cap or the cumulative Series cap. The Tranche target may differ from the Awards. No `createMintLock`. DFABI in `bi.custodian` is issuer inventory, never circulating supply; reconciliation keeps Approved Award, minted supply, issuer inventory, circulating supply and finalized settlement consistent.

**Atom operations.**

1. settlement guard (Besu time);
2. DFABI `spendLock`: `bi.custodian` → `<bank>.dfabi.holding`;
3. RD `spendLock`: `<bank>.rd.settlement` → `bi.rd.treasury`.

Executors: the bank and BI, each through its per-atom identity. Cancellers: the bank and BI (as seller), each through its per-atom identity.

**Orchestration.**

| # | Step | Actor |
|---|---|---|
| 1 | finalize the Award and mint inventory | BI |
| 2 | lock and prepare the DFABI leg | BI (`bi.custodian`) |
| 3 | send the signed Award Business Message | BI |
| 4 | validate the Award and the prepared DFABI outputs addressed to it [PROVISIONAL: T15]; lock and prepare the RD leg | bank |
| 5 | return the prepared settlement reference | bank |
| 6 | create the atom | BI |
| 7 | verify the atom's operations and commitment | BI and bank |
| 8 | delegate its lock | each party |
| 9 | execute once both delegations are confirmed; Besu finality | any authorized executor |

The bank validates against the authorized Award and the prepared-transaction evidence it can verify within its access, not BI's message alone. A Primary Award costs 8 Besu transactions (*estimated*).

**Award state machine.**

```
AWARDED → NOTIFIED → PREPARING → PREPARED → DELEGATING → DELEGATED → EXECUTING → LEDGER_SETTLED → SETTLED
alternatives: CANCELLING, RECOVERY_PENDING, CANCELLED, FAILED
```

Mock D-ETP is the source of truth for Auctions and Awards; settlement status comes from the ledger and is synced by BI's backend.

**Failure and recovery by lock state.**

| Lock state | Recovery |
|---|---|
| not locked | no release needed |
| locked, not prepared | recover through the matching Noto path |
| prepared, not delegated | owner-authorized recovery through BI's notary (§9.4) [PROVISIONAL: T16-A-U] |
| one leg delegated | `RestrictedAtom` cancellation plus recovery of the other leg [PROVISIONAL: T16-A] |
| both legs delegated | `RestrictedAtom` cancellation |
| atom expired | execution refused; cancellation still available |
| atom final | cannot be cancelled |

**Unsold inventory.** Once every Award of a Tranche is terminal and its locks are recovered, BI burns the undistributed custodian inventory so that `M = N_s + N_b` (minted for distribution = settled Nominal + burned unsold Nominal). This is an inventory burn authorized by the custodian Wallet's owner, never a forced burn of bank holdings. Unsold inventory never counts toward coupon Entitlement or Redemption.

### 5.7 Secondary FoP

Terms are agreed off-ledger as in §5.8. Settlement is a plain Noto transfer `<seller>.dfabi.holding` → `<buyer>.dfabi.holding`, with no atom and no RD leg (ADR-0009).

- The seller's backend verifies the Trade Acceptance before creating the transfer. Buyer consent is a backend workflow control, not a ledger invariant.
- The DFABI hook calls the public settlement guard in the same Besu transaction: a transfer past the Series `tradingCutoff` or inside a freeze window reverts, even if BI's scheduler is late.
- The FoP trade deadline is enforced by the seller's backend.
- Any external payment is not modelled and gets no atomicity.

State machine: `PROPOSED → ACCEPTED → TRANSFER_PENDING → LEDGER_SETTLED → SETTLED`. `TRANSFER_PENDING` covers asynchronous receipts and retry.

### 5.8 Secondary DvP

**Agreement.** Banks negotiate directly by Business Message. BI's backend is not involved, runs no matching service and receives no trade report.

- A **Trade Proposal** binds at least: trade id and proposal version; seller and buyer Organizations; Asset Instance and Series; settlement mode; DFABI Nominal; clean price, accrued interest and settlement amount (DvP); settlement date and deadline; digital signature.
- A **Trade Acceptance** binds the version and commitment of the accepted proposal. Any change after acceptance needs re-approval.
- Amounts are computed off-ledger in exact arithmetic. SBN: `Settlement Amount = N × P_clean / 100 + AI` (N: Nominal in rupiah; P_clean: clean price in percent; AI: accrued interest in rupiah), with the Series day count and the agreed rounding policy. SRBI: periodic accrued interest is zero and the price is agreed between the parties. Both sides MUST reach exactly the same settlement amount before acceptance.

**Settlement.** The seller initiates and creates the atom. Atom operations: settlement guard; DFABI `spendLock` seller → buyer; RD `spendLock` buyer → seller. Each side verifies the atom before delegating. Executors: seller, buyer and BI. Cancellers: seller and buyer only. One trade, one atom; no partial fill; no re-settlement after finality.

**Deadline.** `D_effective = min(D_trade, D_cutoff, D_freeze)` (§4.6).

**Ex-coupon** (a configurable Product convention). A trade settling after the Record Date checkpoint within the ex-coupon period does not transfer the coupon fixed by the snapshot. Invariants:

1. A DvP priced cum-coupon MUST NOT cross the checkpoint and settle ex-coupon at the old RD amount: its deadline is bounded by the checkpoint, and past it the trade is cancelled or renegotiated. For a cum-coupon trade, `D_trade` is set by the seller's backend, verified by the buyer's backend before delegation, and binds the atom's execution deadline so that the trade cannot cross the required checkpoint.
2. A Record Date freeze does not stop a delegated atom by itself: for a Product with a freeze window, the settlement guard refuses execution inside the window.

**Policy gates.** DFABI hook: seller and buyer eligibility, Wallet freeze, Series pause, Denomination, lifecycle status, market status, Record Date freeze if enabled, ownership and spendability. RD hook: §5.3 rules. Each bank's backend: Trade Acceptance verification, counterparty restrictions, self and daily limits, financial calculation, Business Role authorization.

State machine:

```
PROPOSED → ACCEPTED → PREPARING → PREPARED → DELEGATING → DELEGATED → EXECUTING → LEDGER_SETTLED → SETTLED
alternatives: REJECTED, EXPIRED, CANCELLING, RECOVERY_PENDING, CANCELLED, FAILED
```

### 5.9 Coupon

ADR-0010, [Coupon, record date and entitlement](https://github.com/radityaaa43/RD-v2/issues/14), [Coupon payment and Treasury funding](https://github.com/radityaaa43/RD-v2/issues/100).

**Approve once, execute automatically, control by exception.** The coupon terms (rate, frequency, day count, coupon dates) are approved once, with the Series terms at issuance (§6.5). Every Coupon Event then runs without a human step: BI's scheduler takes each step below as a system action, records each in the audit trail, and pays on the payment date. A person acts only on an exception, through a maker-checker override. An Entitlement is BI's internal payment authorization record; a bank receives its calculation details and payment confirmation, and nothing waits on a bank.

| # | Step | By |
|---|---|---|
| 1 | **Checkpoint.** The Record Date checkpoint is the last final Besu block before 00:00:00 WIB on the day after the Record Date (BI calendar). | — |
| 2 | **Snapshot**, once the checkpoint is final. On BI's notary node, ownership at the checkpoint is derived as a replay projection of canonical Noto history, accounting for lock status and finality, and reconciled with the hook mirror once callbacks for atoms settled up to that block have landed [PROVISIONAL: T18-A]. If either fails, Entitlements are not finalized and the Coupon Event is held (`SNAPSHOT_FAILED`). | scheduler |
| 3 | **Calculation**, off-ledger, per beneficiary Organization, from the approved terms. | scheduler |
| 4 | **Commitment.** The `EntitlementBatch` commitment (the EIP-712 hash of the sorted Entitlement list, with an `eventId`) is registered in the SBN group's Fixed Coupon Module, with the Coupon Event, its checkpoint binding and the approved terms reference. | `bi.coupon.servicer` |
| 5 | **Funding**, once per Coupon Event: Mock RTGS debits the simulated Government account and credits BI's RD technical account; BI mints exactly the approved total to `bi.rd.treasury` under one funding Conversion Reference (§5.2). The RD issuance controls apply unchanged. | `bi.rd.conversion.registrar`, `bi.rd.minter` |
| 6 | **Authorization.** The single-use Payment Authorizations are registered in the RD hook, which refuses a list that does not produce the Series' commitment or does not sum to the funded total. | `bi.coupon.servicer` |
| 7 | **Payment**, on the payment date: the coupon date, or the next business day on the BI calendar, WIB. Per Entitlement, a `COUPON` Treasury transfer `bi.rd.treasury` → `<bank>.rd.settlement`. The RD hook refuses a payment whose beneficiary, amount or Entitlement id does not match, and consumes the single-use authorization in the same Pente transition as the transfer [PROVISIONAL: T19-A]. The payment is then recorded in the Fixed Coupon Module, which refuses a second record. | `bi.rd.treasury`, `bi.coupon.servicer` |
| 8 | **Notification.** Each bank receives only its own Entitlement's calculation details (eligible Nominal, rate, period, amount, checkpoint) when the event is registered, and its payment confirmation once the payment is final and reconciled. | BI backend |

**Entitlement at the checkpoint.**

| DFABI at checkpoint | Entitled |
|---|---|
| unlocked holding | its owner |
| locked for an unsettled DvP | the lock owner |
| DvP already final | the new owner |
| unsold custodian inventory | nobody |

**Calculation.** Regular period: `C_i = N_i × r / f` (N_i: eligible Nominal; r: annual rate; f: payments per year). Default day count ACT/ACT ICMA. Holdings are aggregated per beneficiary Organization before rounding. Rounding per beneficiary per event to whole rupiah: ≤ Rp0.50 down, > Rp0.50 up. Event total = the sum of the rounded individual amounts.

**Entitlement state machine.** `CALCULATED → APPROVED → AUTHORIZED → PAYMENT_PENDING → PAID` (`APPROVED`: registered under the approved terms); alternatives `PAYMENT_BLOCKED`, `RETRY_PENDING`. None of the alternatives removes the obligation. A bank that cannot match its Entitlement's calculation (such as its Business Calendar version) raises a bank-side alert only: nothing waits on a bank, so there is no `DISPUTED` state.

**Exceptions.** An anomaly holds and never pays. A snapshot failure, a commitment mismatch or funding not available on the payment date holds the whole Coupon Event; a blocked beneficiary holds only its own Entitlement, and the others are paid. A held Coupon Event resumes only through the manual payment override, the `coupon-event.retry` instruction a BI Operator makes and a different BI Approver approves; it resumes under the same funding and authorizations, never a second mint or payment. Maker-checker otherwise applies only to issuance and terms approval, coupon parameter changes and Entitlement corrections.

**Idempotency.** A scheduler restart, a timeout or a retry never registers a Coupon Event twice, mints its funding twice or pays an Entitlement twice: each ledger transaction has a fixed key per Coupon Event or per Entitlement, the backend asks the ledger for that key before sending again, and the hooks refuse a second registration, a second funding and a consumed authorization.

**Rules.**

- Treasury funds are allocated per event and pay nothing else. Primary Award proceeds never fund coupons. There is no extra mint per holder and no re-mint for the same Entitlement.
- A bank is paid in its RD Settlement Wallet. `bi.policy.admin` registers that Wallet on the Series, with the bank's eligibility, and it must once have been eligible for RD. Both the Series' module and the RD module refuse a list that names any other Wallet, so `bi.coupon.servicer`, which makes the list, cannot choose who is paid.
- On freeze or loss of eligibility, that holder's payment is held, other valid holders are paid, and the allocated funds stay reserved. A Coupon Event closes only when every obligation is paid or settled through an approved procedure.
- A paid Entitlement cannot be re-registered under a new batch version; corrections never erase payment history.
- A Record Date freeze window is configurable per Product, default off.
- **Trust boundary.** Equality of the commitment in the SBN group and the authorization list in the RD group rests on trusted BI orchestration and reconciliation, not on independent cryptographic cross-group verification. The two groups cannot read each other.

Cost: 2 + k Besu transactions per event plus 1 per holder (*estimated*).

### 5.10 Maturity and Redemption

ADR-0011. One `RestrictedAtom` per holder per Series.

**Funding**, once per Redemption Event: finalize Redemption Entitlements at the Redemption checkpoint (the `tradingCutoff`); Mock RTGS debits the issuer's simulated account (the Government account for SBN, the BI Monetary Operations account for SRBI) and credits BI's RD technical account; verify; mint to `bi.rd.treasury`; reserve for the event. Total = eligible DFABI Nominal at the checkpoint, excluding custodian inventory. Funds for holders not yet redeemed stay allocated; there is no re-mint when they settle later.

**Atom operations.**

1. settlement guard: `t_maturity ≤ t_exec < D_redemption`;
2. DFABI burn-lock spend: the bank's own holding, burn-locked with the bank's own Signing Identity;
3. RD `spendLock`: `bi.rd.treasury` → `<bank>.rd.settlement`, under a `REDEMPTION` authorization.

Executors: the bank and BI. Cancellers: the bank and BI (as the Treasury leg's party). BI never burns a bank's holding. If a bank does not act, its obligation stays open and the Series cannot retire.

**Payment authorization lifecycle** (reserve-consume-release).

```
AUTHORIZED → RESERVED (RD lock created) → CONSUMED (atom final)
                                        → RELEASED (lock recovered)
```

- Because `execute()` runs no hook, `CONSUMED` and `RELEASED` are recorded through the `handleDelegateUnlock` callback and confirmed by reconciliation.
- A `RESERVED` authorization can never be reserved again.
- After a cancellation the authorization serves a new attempt only once the earlier lock is proven released and no longer executable.
- If the atom is final but the mirror callback is incomplete, the authorization is never reactivated.
- A missed deadline ends one Settlement Attempt, never the Redemption obligation.

**Final SBN coupon.** An independent Coupon Event paid by direct `COUPON` transfer; the principal is paid by the Redemption atom. The same payment date is allowed, with no dependency between them.

Holdings still locked in an expired trade must be recovered before their full Nominal can be redeemed.

### 5.11 Proceeds sweep, Series lifecycle and Retirement

**Primary Award proceeds sweep.** Per Tranche, once its distribution is terminal, not at Maturity:

1. the amount is the RD actually received from settled Awards, not the original Award total;
2. typed authorization `ISSUANCE_PROCEEDS_SWEEP`, with a unique idempotent Conversion Reference;
3. final burn from the Treasury;
4. Mock RTGS credit to the issuer's account (SRBI: BI Monetary Operations; SBN: Government).

The sweep never touches funds allocated to a Coupon or Redemption Event. Burn final but credit failed is `CREDIT_PENDING`, recovered by credit retry, never by re-mint.

**Series lifecycle.**

| Status | Meaning | Allowed |
|---|---|---|
| `DEPLOYED` | registered, hook inactive | nothing |
| `ACTIVE` | issuance and secondary settlement | mint to custodian, Primary Award, FoP, DvP, coupon |
| `TRADING_CLOSED` | trading cutoff reached; Redemption checkpoint fixed | cancellation and lock recovery; Redemption burn-locks per lifecycle |
| `MATURED` | principal Redemption allowed; trading still barred | Redemption atoms |
| `RETIRED` | business end of life, irreversible | nothing; never back to `ACTIVE` |
| `COMPROMISED` | security incident | cancellation and recovery only |

Status is set by BI in the hook's private state and mirrored in the registry; the Besu-time guard enforces cutoff and Maturity independently of BI's scheduler.

**Retirement** requires all of:

1. every Redemption obligation settled;
2. canonical Noto supply zero;
3. no custodian inventory;
4. no open or unrecovered delegated lock;
5. the final Coupon Event complete, if any;
6. no unreconciled funding or proceeds sweep;
7. Noto, mirror and application database reconciled;
8. maker-checker approval;
9. for SBN, Issuer Representative approval.

Zero supply is necessary but not sufficient. The hook itself refuses to retire a Series while it counts a unit or holds a delegated lock, whose atom may have issued units it does not know yet. Retirement changes status and deletes nothing: the Asset Instance, BDT versions, transaction history and registry entry remain for audit.

**`COMPROMISED`** is distinct from `RETIRED` (ADR-0006). It refuses new business operations in every backend; the public settlement guard refuses pending atoms of that instance; legitimate cancellation and recovery stay allowed; supply may be non-zero; the last clean reconciliation snapshot is investigation evidence, never a substitute for canonical Noto ownership; there is no forced transfer or forced burn; resolution is a manual incident process outside v2; the instance becomes `RETIRED` only if supply is proven zero. If the hook or notary itself is compromised, a hook pause gives no guaranteed protection.

---

## 6. Policy enforcement

### 6.1 Rule placement

No application authorization decision may override a ledger-enforced asset invariant (ADR-0004).

| # | Rule | Enforced by |
|---|---|---|
| 1 | mint only by the Minting Wallet (`sender == bi.rd.minter` for RD, `sender == bi.dfabi.minter` for DFABI; `msg.sender == notary`) | hook |
| 2 | mint only after confirmed Mock RTGS funding | BI backend verifies with Mock RTGS; `bi.rd.conversion.registrar`, never the minter, registers the reference; the hook rejects an unregistered, reused or voided Conversion Reference |
| 3 | holder eligibility, sender and receiver, RD and DFABI | hook |
| 4 | BI's RD limits (§6.3) | RD hook, reading the reconciled mirror |
| 5 | bank self-limits, counterparty list, daily limit | that bank's backend |
| 6 | operating hours and holidays | calendar in BI's backend; BI-toggled market status flag in the hook |
| 7 | suspension and freeze per Wallet, pause per token or Series | hook, through its policy module |
| 8 | sen precision and Denomination multiples | hook |
| 9 | minimum bid, bid increment, non-competitive quota | Mock D-ETP |
| 10 | supply cap, per Tranche and cumulative | hook |
| 11 | Maturity and Retirement status | hook status set by BI, plus the Besu-time guard that refuses Redemption atoms before the maturity date |
| 12 | Record Date | replay projection at a Besu checkpoint (§5.9); optional freeze window in the hook and the public guard |
| 13 | Entitlement commitment and duplicate-payment prevention | commitment in the SBN group's Fixed Coupon Module; single-use enforcement in the RD hook |
| 14 | Award, party and executor binding of an atom | `RestrictedAtom`, by commitment bound to the actual settlement operations, not plaintext |
| 15 | User and Business Role to Signing Identity binding; RPC method and operation allowlist | each Organization's backend |
| 16 | network access to node RPC | Kubernetes NetworkPolicy |
| 17 | trading cutoff, trade deadline, freeze window, Redemption window, `COMPROMISED` | public settlement guard on Besu time (§4.6) |

There is no cumulative time-based limit on the ledger.

### 6.2 Policy parameters

Synthetic sandbox defaults. Policy changes apply prospectively and are recorded by `policyVersion` with an audit trail. Changeable parameters live in each Asset Instance's Pente private state and are changed only by `bi.policy.admin`, without redeploy.

| Parameter | Class | Default |
|---|---|---|
| ledger scale 4 | invariant (platform) | |
| sen precision | invariant | |
| Product default Denomination | configurable before deployment | SRBI Rp1.000.000.000; SBN Rp1.000.000 |
| Asset Instance Denomination | fixed at deployment | |
| supply cap per Tranche | fixed once the Tranche is approved | |
| cumulative supply cap | fixed at the first Tranche approval; one Tranche per Series in core scope (decisions of 2026-12-18); grows only through approved reopening **[Extended]** | |
| six Garuda limits | runtime configurable | all available; only the circulation cap active: RD Rp10 triliun |
| atom deadline `D_trade` | configurable, locked per Settlement Attempt | 30 minutes, still bounded by trading cutoff and freeze window |
| recovery grace period | configurable, locked per Settlement Attempt | 5 minutes; triggers recovery, never extends execution rights |
| conversion settlement time limit | configurable | 15 minutes; an escalation limit, not proof of failure |
| lease guard | runtime configurable [PROVISIONAL: T26-A] | renew every 5 minutes, valid 10 minutes |
| reconciliation interval | runtime configurable | 5 minutes |
| Record Date freeze window | Product convention | off |
| performance targets | none | Gate C measures only |

### 6.3 Garuda limits

The six BI limits apply to RD, not automatically to DFABI: total circulation, per issuance, per redemption, per transfer, maximum balance, minimum balance.

- Maximum balance counts locked balance and committed incoming settlements; minimum balance is checked against spendable balance after the operation.
- The hook reads the mirror, which must be reconciled against Noto before it is used for enforcement.
- Banks enforce their own daily and counterparty limits in their backends, within BI's limits.

### 6.4 Freeze, pause and delegated settlement

- Freeze, pause, market close and Maturity block **new** settlement operations only.
- A fully prepared and delegated atom stays executable until its deadline, because `execute()` runs no hook. The deadline guard bounds that exposure.
- Cancellation, lock recovery and the return of a lock to its owner stay available after the deadline and regardless of freeze, eligibility or pause.
- A Wallet freeze does not cancel a fully delegated atom.
- A **suspended** Wallet starts nothing new: no RD Issuance, Redemption, transfer, DvP or Award payment, and no transfer or lock of DFABI. It still receives transfers, coupons and principal, its DFABI is still redeemed, and what it already owes can still be debited. A **frozen** Wallet does neither.

### 6.5 Business Roles and maker-checker

| Organization | Business Role | Authority |
|---|---|---|
| BI | BI Operator | maker: Products, Series, Tranches, mint authorizations, Auctions, Awards, servicing, recovery actions; sees BI's own business activity and the Asset Instances it manages |
| BI | BI Approver | checker: Series terms and, separately, Asset Instance deployment; Tranches and mint authorizations; Awards, Entitlement corrections and coupon payment overrides (§5.9), RD Issuance compensation, Retirement; sees what an approval decision needs |
| BI | BI Supervisor | sees all ledger activity BI sees as notary; access audited |
| BI | BI Policy Administrator | policy configuration within its authority |
| BI | BI Infrastructure Administrator | infrastructure; the trusted technical boundary |
| BI | Issuer Representative (simulated) | issuer approvals for SBN: allowed term changes, Redemption and Retirement; cannot change terms unilaterally or force transfers |
| bank | Bank Operator | maker: bids, trade proposals, conversion requests, recovery actions |
| bank | Bank Approver | checker: every value-moving instruction; lifting the bank's own pauses |
| bank | Bank Viewer/Auditor | read-only, including audit logs |
| bank | Bank User Administrator | manages the bank's Users and roles; moves no value; cannot grant itself transaction authority that breaks segregation of duties |

Rules:

- Maker and checker are always two different Users. No one approves their own submission.
- An approval binds one specific business instruction: asset, Nominal, counterparty, settlement terms.
- Automatic technical steps within an approved instruction (lock, prepare, delegate, execute, retry) need no new approval. **Maker-checker applies to business instructions, not to individual Paladin RPC calls.**
- Roles are configurable through RBAC. Backend RBAC is an application control, not cryptographic protection against a node administrator.

### 6.6 Time

Pente's `block.timestamp` is the originating node's last indexed Besu block; for hooks it is effectively BI's clock, is checked by no endorser, and lags real time [PROVISIONAL: T4 measures the bound]. It is never a business clock.

| Need | Mechanism |
|---|---|
| lifecycle transitions (market open, trading closed, matured) | explicit private status flags moved by BI's backend |
| deadlines every party must respect | the public settlement guard on Besu `block.timestamp` at inclusion |
| business dates, holidays | the versioned Business Calendar in BI's backend, distributed per §7.9 |

`stateTimeout` never replaces a business settlement deadline or a recovery grace period.

### 6.7 Balance available for settlement

The Noto lock is the authoritative reservation. Available balance is the canonical unlocked Noto balance. Application-level earmarks (deducting an intended settlement before a Noto lock exists, released or converted when the lock is final) are **[Extended]**; they are operational controls and never an authoritative ledger reservation.

---

## 7. API and event data standards

This section fixes the cross-Organization data standards (ADR-0005, ADR-0019, and [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65)).

### 7.1 Principles

1. A Business Message is an instruction, never settlement.
2. Each backend learns ledger state from its own node's receipt and event listeners, reconciles against Noto, and records success only after finality.
3. A receipt alone is never finality evidence. A conflicting or injected receipt MUST be detected against canonical state (T10-B).
4. The application database holds read models, workflow and history, never the source of truth for balances or ownership.
5. A timeout is never a definitive failure.

### 7.2 Business Message envelope

Sent backend to backend over mTLS. Every Business Message carries at least:

| Field | Purpose |
|---|---|
| `messageId` | unique id; the idempotency reference of the message |
| `messageType` | the instruction kind |
| `senderOrganizationId`, `recipientOrganizationId` | routing and authentication |
| `correlationId` | links the messages of one business object |
| `timestamp` | creation time |
| `schemaVersion` | payload schema version |
| `payload` | the instruction |
| `keyId` | identifies the sender's signing key in the receiver's peer key directory |
| `signatureProfile` | version of the signature profile (`ed25519-jcs-v1`), for crypto agility |
| `signature` | the sender's Business Message signature |

**Signature profile** (ADR-0019). Ed25519 over the RFC 8785 (JCS) canonical form of the whole envelope except `signature`; signature encoded base64url. Each Organization keeps a peer public key directory (no shared CA) with key activation, rotation and revocation. The Business Message signing key is separate from every ledger Signing Identity, notary key and Wallet key. Transport is mTLS with peer authentication.

**Replay protection.** A new message whose `timestamp` is outside ±5 minutes is rejected. Deduplication is durable on `messageId`, with a payload fingerprint: the same `messageId` with different content is rejected and raises an alert; an identical duplicate produces no new business effect. A retry after the timestamp window keeps its business and idempotency references. No separate nonce store.

The receiver verifies the signature, applies replay protection and idempotency, and persists the message in its inbox before acting. The sender persists it in its outbox and resends from there when delivery is delayed. Signing keys carry a versioned key id and support controlled rotation and peer revocation.

**Message types.** Names use lowercase `domain.action`. Each type has a versioned JSON Schema, written and tested in its implementation ticket.

| Flow | Messages | Parties |
|---|---|---|
| RD conversion | `conversion.request` (`requestId`, conversion type, Wallet, amount); `conversion.status` (`OVERDUE`, `VOIDED`, `ACCEPTED` or `BURNED`, for a conversion not settled yet); `conversion.result` (`ISSUED`, `REJECTED`, `COMPENSATED`, `REDEEMED` or `CANCELLED`); for RD Redemption `conversion.lock` (the delegated burn-lock) and `conversion.cancel` | bank ↔ BI |
| Auction | `auction.announcement` (Series, Tranche, `settlementDate`, target, window, method); `auction.bid`; `auction.bid.result` (`ACCEPTED` or `REFUSED`) | announcement BI → each participating bank; bid bank → BI; result BI → bidder |
| Primary Award | `award.notification`; prepared settlement reference; atom reference for verification | BI ↔ winning bank |
| Secondary Settlement | `trade.proposal`; `trade.acceptance`; `trade.rejection`; prepared settlement and atom references | seller ↔ buyer only |
| Coupon and Redemption | `entitlement.notification` (own Entitlement's calculation details and checkpoint); `entitlement.payment` (payment confirmation, once final and reconciled) | BI → each bank |
| Incident | `instance.compromised`; `instance.cleared` (that finding was wrong) | BI → every bank |
| Business Calendar | `calendar.version`; `calendar.acknowledgement` | BI → every bank; acknowledgement bank → BI |

Names of the settlement and atom reference messages are fixed in their implementation tickets under the same convention. The schemas of every type above live in `packages/business-messages/message-types.json` (decisions of 2026-12-18).

### 7.3 Idempotency references

The same key always binds the same payload. Status is queried before any retry. A new key is used only for a legitimate new attempt or operation. Business references and Entitlement ids stay fixed until the obligation is settled.

| Boundary | Idempotency reference |
|---|---|
| Paladin | operation-specific idempotency key |
| Mock RTGS | `(Conversion Reference, operation type)`; amounts in raw ledger units (scale 4), whole sen (decisions of 2026-12-18) |
| Mock D-ETP | Award reference and update operation |
| Business Message | `messageId` |
| Coupon and Redemption | Entitlement id |
| DvP | business reference and Settlement Attempt id |

### 7.4 Ledger event intake

Each backend consumes, from its own node only:

| Source | Used for | Rule |
|---|---|---|
| Paladin transaction receipts | progress of a Settlement Attempt | never finality by themselves |
| Noto states and events | canonical ownership, locks, supply | the reference for reconciliation |
| Pente events (BI only) | policy, Entitlement and authorization state | attributed to the correct contract [PROVISIONAL: T34-A] |
| `AssetRegistry` events | Asset Instance discovery and lifecycle status | plus periodic reconciliation |
| atom events | execute and cancel outcome | exactly one outcome per atom |
| ERC-1967 `Upgraded` events and the implementation slot | implementation integrity (§8.7) | the slot and bytecode hash are checked, not only the event |

Listeners keep persistent checkpoints, deduplicate, reconnect automatically and recover missed events. An event handler that retries without end raises an incident alert.

### 7.5 Status vocabularies

The state machines of §5 are the standard status values every application exposes: deployment saga (§5.1), RD Issuance (§5.2), RD Redemption (§5.4), Award (§5.6), FoP and DvP trade (§5.7, §5.8), Entitlement (§5.9), payment authorization (§5.10), Series lifecycle (§5.11), reconciliation class (§9.5), startup barrier (§9.6). `LEDGER_SETTLED` and `SETTLED` keep the meaning of §5.0 in every flow.

RD Issuance statuses (decisions of 2026-12-18): `REJECTED` is a conversion refused before anything was debited. It is distinct from `UNKNOWN`, a Settlement Attempt whose outcome is not yet known and is checked before any retry, and from `COMPENSATED`, a debit reversed in Mock RTGS after a void confirmed on the ledger (`VOID_PENDING → VOIDED → REVERSAL_PENDING → COMPENSATED`).

### 7.6 Encoding

- Amounts: integers in raw ledger units, carried as decimal strings or BigInt; never floating point.
- Commitments: EIP-712 struct hashes per §2.8.
- Checkpoints: Besu block number, hash and timestamp.
- Business dates: BI's Business Calendar, WIB; every date-dependent message carries `calendarVersion`.

### 7.7 Logging and observability

| Allowed in operational logs | Forbidden |
|---|---|
| random correlation ids, transaction status, error category, processing latency | amounts, plaintext Wallet mappings, Award and Entitlement payloads, raw RPC payloads, private keys and credentials |

Redaction happens at source, including error handlers, SDK logging, HTTP request tracing and database query logging. A sensitive audit trail needed for supervision is stored separately in the Organization's private storage with access control and a retention policy. Each Organization keeps its own logs.

---

### 7.8 API conventions

| Item | Convention |
|---|---|
| specification | OpenAPI 3.1 |
| versioning | URL path `/v1` |
| errors | RFC 9457 Problem Details |
| pagination | cursor-based |
| frontend to own backend | REST with polling; no WebSocket or SSE in v2 |
| inter-Organization | `POST /v1/messages` receives a Business Message; `GET /v1/messages/{messageId}` returns its processing status to an authorized Organization |

`POST /v1/messages` returns `202 Accepted` only after authentication, signature verification, schema validation and persistence in the inbox. Results travel as separate Business Messages. Inbox and outbox are transactional and carry delivery, retry and deduplication.

Three processing statuses are kept apart, and `202 Accepted` means only the first:

| Status | Meaning |
|---|---|
| Message Accepted | received, verified and stored |
| Business Processed | the instruction was processed by the business logic |
| Settlement Finalized | the resulting ledger transaction reached finality (§5.0) |

Business Messages, internal domain events and ledger events are three separate categories. Business data models keep semantic alignment with ISO 20022 where relevant. The common envelope is a shared contract fixed before implementation.

### 7.9 Business Calendar distribution

BI is the authoritative source of the Business Calendar.

- Calendar changes use maker-checker in BI's backend.
- Each version carries an identifier, version, effective date, timezone (WIB), business days and holidays. A regular change takes effect on the next business day.
- BI sends each version as a signed `calendar.version` Business Message to every bank, and serves past and current versions over the REST API (`latest` and each version by number).
- Each Organization stores every version it receives and acknowledges it. Historical versions stay available for audit and recalculation.
- Every date-dependent Business Message (Trade Proposal, Award, Entitlement) carries `calendarVersion`. The receiver validates against the version relevant to the transaction; a version it does not hold is fetched before processing.
- A calendar change never cancels a historical transaction or changes a final result.
- The same calculation formulas, day count conventions and rounding rules (Terms Manifest) are applied by every Organization, so that one calendar yields one result.

## 8. Privacy and security

RD-v2 security outcomes are `PENDING VALIDATION`. The risk acceptance in this section covers a sandbox with synthetic data and four controlled Organizations. **It is not a Bank Indonesia security approval for production.**

### 8.1 Privacy target and layers

The sandbox keeps amounts, holdings and transaction details confidential from every non-counterparty, with supervisory visibility for BI (ADR-0012). It does not promise identity anonymity or the removal of public metadata. Pseudonymous identity is not anonymity.

| Layer | Provides |
|---|---|
| Besu | shared visibility: public metadata, commitments, registry, atoms, finality |
| Noto | transaction confidentiality: private states distributed to authorized parties and BI's notary |
| Pente | private policy: BI-only enforcement, confidential business state |
| Organization application | local RBAC, confidential application database, bilateral messaging, private audit trail |
| private IPFS | approved non-confidential documents and metadata only |

### 8.2 Visibility matrix

| Data | BI | Party bank | Non-party bank | Besu observer |
|---|---|---|---|---|
| public ledger metadata | yes | yes | yes | yes |
| party and amount details of a transaction | yes (as notary) | its own transactions | no | no |
| balances and holdings of every bank | yes (as notary) | no | no | no |
| own balances and holdings | yes | yes | yes | no |
| private Pente policy state | yes | no | no | no |
| private Business Messages | only where BI is a party | its own bilateral messages | no | no |
| non-confidential IPFS documents | yes | yes | yes | not automatically |

- BI sees every Noto transaction and holding as notary. That notary view is BI's supervisory channel; there is no observer node.
- BI has no automatic access to bilateral negotiation, private interbank Business Messages or banks' application databases.
- A Besu observer reads everything on the base ledger: sender addresses, target contracts, calldata, events, timing and public contract state.

**R1 metadata boundary.** Visible publicly: per-atom pseudonymous addresses, lock ids, hashes and commitments, contract addresses (which Series is traded), timing, gas, transaction counts. Never visible to non-parties: amounts and prices, holder identity, Wallet identifiers, balances, holdings.

### 8.3 Trust model

**Mutually Distrustful Participants with a Trusted Central Bank Operator** (ADR-0014). Banks, their backends and their node administrators are untrusted; the ledger rules protect each bank against the others. BI, as notary, policy authority, operator and supervisor, is trusted, and its node administrator is the security boundary.

The ledger gives **no independent protection against BI misuse** in five areas:

1. false RD funding confirmations;
2. misused notary and hook-group authority;
3. mismatched or forged Entitlement commitments across Pente groups;
4. misused policy administration;
5. an unauthorized Noto upgrade through compromised hook-group authority.

Reconciliation and audit trails are **detective controls, not cryptographic prevention**: they detect such misuse only while their sources stay accurate. An attacker controlling the reconciliation sources or forging consistent funding records defeats `T = S + I_p + R_p`. This is accepted for the sandbox. Independent funding attestation is the path to reducing trust in BI's backend in a later version.

Besu consensus carries its own trust assumption in the validator set and quorum.

**Security principles.**

| Concern | Guaranteed by |
|---|---|
| asset integrity | Noto canonical state |
| policy enforcement | Pente smart contracts |
| settlement integrity | Besu atomic execution |
| operational authorization | each Organization's backend |
| funding integrity | trusted Mock RTGS confirmation and reconciliation |
| confidentiality | restricted state distribution and private application data |
| trust boundary | BI operator and administrator |

### 8.4 BI internal visibility

| Business Role | Visibility |
|---|---|
| BI Supervisor | all ledger activity BI sees as notary |
| BI Operator | BI's own business activity and the Asset Instances it manages |
| BI Approver | what an approval decision needs |
| BI Policy Administrator | policy configuration within its authority |
| BI Infrastructure Administrator | infrastructure, as the trusted technical boundary |

Least privilege; sensitive-data masking in operational views; an audit log of supervisory data access. This is an application control, not cryptographic protection against BI's node administrator.

### 8.5 Threat actors

| Threat actor | Trust model |
|---|---|
| malicious participant bank | untrusted |
| compromised bank backend | untrusted, bounded by its Organization's authority and ledger policy; can still disrupt settlement, send fraudulent Business Messages and disclose its own data |
| compromised bank node administrator | untrusted, including towards the Paladin transport |
| compromised BI backend | compromise of a trusted component |
| compromised Mock RTGS or Mock D-ETP | compromise of a trusted source of business data |
| BI node administrator | trusted security boundary |
| Besu observer | untrusted towards private information |
| external network attacker | untrusted; mTLS and NetworkPolicy mitigate, not guarantee |

### 8.6 Per-atom identities

Each Organization takes part in an atom through a Signing Identity unique to that atom (`<org>.atom.<atomRef>`), never reused, never a Wallet [PROVISIONAL: T24]. The identity mapping stays local to authorized parties. No publicly known Organization address is used as a transaction submitter where that would leak the mapping.

This gives **transaction-level pseudonymity only**. Timing, the factory deployment sender, gas funding, address reuse and correlation across only four Organizations can still reveal parties.

### 8.7 Implementation integrity monitoring

Every Organization's backend:

1. watches ERC-1967 `Upgraded` events on each Noto proxy;
2. reads the implementation address from the ERC-1967 implementation slot;
3. compares the implementation bytecode hash with the deployment baseline;
4. repeats the check periodically and on backend restart.

The legitimate proxy initialization at deployment is distinguished from a post-activation upgrade. On an unauthorized change: mark the Asset Instance `COMPROMISED`; notify all Organizations; block new operations in every backend; attempt a BI hook pause (best effort only); assess pending atoms, which are not presumed safe to execute, and reconcile ledger state; investigate (§5.11).

### 8.8 Key lifecycle

Sandbox level. There is no shared CA; trust material is managed independently through approved peer configuration.

| Key | Lifecycle and compromise response |
|---|---|
| Wallet Signing Identity | freeze the Wallet; disable application authorization; no forced migration |
| notary Signing Identity | mark the Asset Instance `COMPROMISED`; stop new operations |
| per-atom Signing Identity | never reused; cancel the atom if still pending and cancellable |
| Business Message signing key | versioned key id, controlled rotation, peer revocation |
| mTLS certificate | per-peer trust configuration, controlled replacement, revocation |
| peer trust material (both rows above) | file configuration, reloaded on `SIGHUP`; every reload and every rotation, revocation or removal it applies is audited, one event per change; a configuration that does not parse is refused, audited and changes nothing (decisions of 2026-12-18) |
| database credentials | manual rotation through namespace-specific Secrets |
| User session | invalidate every affected session and revoke access |

Limits: a Wallet freeze does not cancel a fully delegated atom; a compromised per-atom key does not guarantee cancellation wins before another party executes; existing atom authority holds until the atom is terminal; derived identities are never reused even though the key manager could derive them again; certificate revocation must also handle established connections; revoked credentials are never reused.

Private keys, mTLS certificates, database credentials and infrastructure secrets are treated as real sensitive data although business data is synthetic.

### 8.9 Security validation gates

Written risk acceptance cannot replace every gate.

| Class | Items | Rule |
|---|---|---|
| **Non-waivable** (critical integrity and confidentiality) | unauthorized mint; unauthorized state transition; double spending; broken atomicity; unauthorized disclosure of private data; lost settlement finality | a proven breach requires a patch or redesign, reopens the affected ADR, and cannot be accepted in writing |
| **Conditional** (residual operational risk) | metadata correlation; availability limits; manual rotation; the trusted administrator boundary | recorded in the risk register and accepted for the sandbox |

T8 must prove a non-member cannot produce an unauthorized transition the ledger accepts. If the transport tests show a breach of integrity, confidentiality, authorization or finality, the remedy comes from an official upstream release under §3.6 (no patch) and the test is rerun before Implementation Validated. A caller with access to BI's Paladin node is inside BI's trust boundary (RR-05): a mint it makes around the hook is detected by reconciliation, not prevented by the ledger. A mint by any actor outside that boundary is an unauthorized mint and non-waivable. The no-OPA, no-shared-CA, no-custom-RPC-authorizer design stays conditional on security validation and never justifies keeping a gap proven to break ledger integrity or confidentiality.

### 8.10 Residual privacy risks

From [Privacy, data visibility and disclosure model](https://github.com/radityaaa43/RD-v2/issues/16):

1. BI sees every amount and party as notary.
2. Per-Series volume and timing are public.
3. A party deliberately encoding secrets into `data` cannot be fully stopped.
4. The transport gap is untested [PROVISIONAL: T8, T9, T10-A].
5. BI's node administrator is a trusted boundary.
6. Public metadata allows inference of Organizations and links between transactions.
7. With only four Organizations, activity patterns make inference easier.
8. Signing Identity reuse links transactions.
9. Uncontrolled Business Messages and observability are leak paths outside the ledger.

### 8.11 Residual risk register

Risk owner for every entry: the driving developer, within the sandbox project. Impact, likelihood and residual level are an **initial assessment**, approved by the risk owner on 2026-12-17 as the starting baseline (Appendix B, E-11), and are reassessed against actual test evidence when the tests of §11.3 or Gate B run. "Accepted" means accepted for the synthetic-data sandbox only. Approving the initial ratings accepts no breach of confidentiality, integrity, authorization or atomic settlement: those stay non-waivable (§8.9).

| ID | Threat scenario | Impact / likelihood | Existing controls | Validation evidence | Residual | Decision | Review trigger |
|---|---|---|---|---|---|---|---|
| RR-01 | BI reads every amount and party as notary | medium / certain | by design (R1 lets BI see); role separation; supervisory access audit | AC-15.1 | medium | accepted | any change of notary placement |
| RR-02 | a non-party or Besu observer infers parties from public metadata, timing, funding and four-Organization patterns | medium / likely | per-atom identities; commitment-only `data`; no plaintext in atoms | T24, T25-A, T25-B, AC-PRIV | medium | accepted (conditional class) | more Organizations; real data |
| RR-03 | a party deliberately encodes secrets into public `data` | low / unlikely | `data` format restrictions; commitment verification in hooks | T31 | low | accepted | |
| RR-04 | a non-member node reaches a BI-only Pente group over the Paladin transport (endorsement request, coordinator takeover, receipt injection) | critical / unknown | BI-only groups; receipts never finality; reconciliation | T8, T9, T10-A, T10-B | pending | **not acceptable if breached**: patch the fork (§3.6) | test result under Gate B (§11.7) |
| RR-05 | a caller on BI's node submits as another BI identity, mints around the hook or deploys into a group | critical / low | backend as sole RPC client; allowlists; NetworkPolicy; deployment identity; integrity monitoring | T7, T11-A, T11-B, T12-A, T12-B | high | accepted as trust boundary (BI node administrator); **known to occur**: a T7 run on the existing platform (2026-12-17, [Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18)) showed an identity on BI's node that the hook does not authorize reading the group's private state, deploying into a BI-only group and minting on Noto around the hook, while the hook's own entry points refused it; in the end state no other Organization has a route to BI's node (§3.1), so the route needs access inside BI | any non-BI member in a hook group; any route from outside BI to BI's node RPC |
| RR-06 | confidential data leaks through logs, Business Messages or observability | medium / possible | redaction at source; no shared log aggregator; per-Organization logs | AC-N04.2, AC-PRIV | low | accepted | |
| RR-07 | false RD funding confirmation from a compromised BI backend or Mock RTGS creates unbacked RD | critical / low | single-use Conversion References; `T = S + I_p + R_p`; maker-checker | T30, AC-03.4 | medium (detective only) | accepted | independent funding attestation available |
| RR-08 | unauthorized Noto upgrade or rogue contract in a hook group | critical / low | no deployment into active groups; no generic external calls; ERC-1967 monitoring; `COMPROMISED` status | T11-A, T11-B, T12-A, T12-B, T31, B-COMP | medium | accepted as trust boundary; breach by an unauthorized actor is non-waivable | test result under Gate B (§11.7) |
| RR-09 | the Entitlement commitment in the SBN group and the authorization list in the RD group differ | high / low | BI backend commitment check; single-use authorizations; reconciliation | T19-B, AC-10.4 | medium (trusted BI) | accepted | cross-group verification available |
| RR-10 | misused policy administration | high / low | dedicated `bi.policy.admin`; private audit trail; `policyVersion`; maker-checker | T31, AC-13.1 | medium | accepted | |
| RR-11 | BI's Paladin node outage stops every new settlement (R2 `NOT MET`); a BI backend outage delays settlement once the lease lapses | high / possible | delegated atoms stay executable; fail-closed barrier; no HA by design | T1, T26-A, T26-B | high | accepted exemption | a requirement to meet R2 |
| RR-12 | a prepared, undelegated lock stays locked while its owner or BI is offline | medium / possible | owner-authorized recovery through BI's notary; never cleared by database edit | T16-A-U, T2 | medium | accepted | |
| RR-13 | a delegated atom executes after a freeze, or a compromised per-atom key races cancellation | medium / low | mandatory deadline guard; short default `D_trade`; `COMPROMISED` check in the guard | T20, T27-A, T27-B, B-COMP | low | accepted | |
| RR-14 | a failed `handleDelegateUnlock` callback is final and leaves the mirror behind for good; a handler error stalls every Noto stream on BI's node | high / possible | reconciliation; restricted mirror correction; incident alert | T1, T13-A, T13-B, T29 | medium | accepted | |
| RR-15 | a queued transaction runs on a stale mirror after BI's node restarts | critical / possible | lease guard plus startup barrier | T26-A, T17-A, T26-B | pending | **not acceptable if unproven**: must be `PASSED` before Implementation Validated; a failure reopens ADR-0013 for correction and retest | test result under Gate B (§11.7) |
| RR-16 | manual key and certificate rotation; no shared CA | medium / low | per-peer trust configuration; versioned key ids; revocation | AC-N04.1 | low | accepted (conditional class) | |
| RR-17 | the pinned baseline carries upstream defects (#1423, #1394; fixed in v1.0.1-rc.2) or unverified Noto bytecode | high / unknown | reproduce-first; official upstream releases only; provenance | T33, T34-A, T34-B, T35 | pending | resolved by T33, T34-A and T35 under Gate B | test result under Gate B (§11.7) |
| RR-18 | Besu validator set misbehaves or loses quorum | critical / low | existing QBFT network; stated trust assumption | none in v2 | medium | accepted | |
| RR-19 | shared cluster capacity or another track's change disturbs v2 | medium / possible | dedicated nodes as target; capacity assessment; change control | capacity assessment | medium | accepted | before deploying the dedicated nodes |
| RR-20 | a compromised bank backend sends fraudulent Business Messages or disrupts settlement | medium / possible | message signatures; verification against ledger evidence before delegation; cancellation rights | T15, T16-B, AC-07.2, AC-09.1 | low | accepted | |
| RR-21 | one raw private transaction to a Pente group the submitting node is not a member of puts that node's sequencer in a permanent busy loop (`PRIVATE_STATE_DATA_PENDING`) that survives restart | high / low | backend as sole RPC client of its own node; backends never submit Pente transactions to groups they are not a member of; the Paladin adapter refuses such a submission; recovery never discloses private state to an Organization not entitled to it: a member sends the group's states (`pstate_transferPrivateState`) only to a node already entitled to them, otherwise the submitting Organization recovers its own node by a procedure fixed and verified at S3 | observed in a T7 run, 2026-12-17 ([Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18)) | medium | accepted as an availability limit of the submitting node | the loop reaches a node other than the submitter |
| RR-22 | while the sandbox runs on shared clusters, an administrator of a cluster reaches the Paladin node RPC of every Organization on it (`kubectl port-forward`, `exec`) and so holds the authority of each of them, BI included | critical / low | kubeconfig access restricted to the driving developer; NetworkPolicy per namespace; synthetic data only | none (configuration) | medium | accepted for the synthetic-data sandbox only; resolved by the end state, each Organization on its own infrastructure (§3.1) | non-synthetic data; a real bank participant; any new holder of cluster administration |

---

## 9. Recovery and reconciliation

ADR-0013, [Transaction failure, cancellation and recovery](https://github.com/radityaaa43/RD-v2/issues/17). Parts marked provisional depend on the tests of §11.3, which were not executed.

### 9.1 Principles

1. **Exactly-once business effect, not exactly-once delivery.** Requests and messages may arrive more than once; they never cause a second mint, burn, payment or settlement.
2. An unknown submission outcome is `UNKNOWN` and is checked against canonical state before any retry.
3. The Recovery Engine never trusts its own records or a receipt: it inspects canonical ledger state and acts on it.
4. A transaction final on Besu stays final. A final atom is never repeated or cancelled because a callback, mirror update or reconciliation lags.
5. Value moves off-ledger only by compensation. No one gains a forced transfer or forced burn.
6. Application databases are rebuilt from the ledger, never hand-edited to replace it.
7. Reconciliation is detective.

### 9.2 Settlement Attempt and Recovery Engine

Every multi-step flow (RD conversion, RD and DFABI transfer, primary and secondary DvP, coupon, Redemption) runs as **Settlement Attempts** (§2.9) handled by one **Recovery Engine** per Organization. The engine is a reusable orchestration component (canonical state inspection, idempotency verification, retry and cancellation, lock recovery, incident escalation) with one operation-specific recovery handler per operation type.

### 9.3 Recovery by canonical state

The recovery grace period only sets when automatic recovery starts. It never extends an execution deadline.

| Canonical state | Recovery action |
|---|---|
| transaction not final or unknown | query and wait; no new attempt |
| lock not prepared | recover through the matching Noto path |
| prepared, not delegated | owner-authorized recovery through BI's notary (§9.4) |
| some legs delegated | cancel the delegated legs and recover the others |
| all legs delegated | authorized `RestrictedAtom` cancellation |
| release failed | retry the release |
| atom final | reconcile; never cancel or re-execute |

Re-preparing to oneself is not a release. Recovery completes only when the cancellation or return of assets is final. BI as notary may process recovery a bank authorized but never moves bank ownership unilaterally.

### 9.4 Prepared, undelegated locks

There is no private cancel for a prepared lock. Its owner recovers it only while BI's notary is online, by delegating the lock to itself and then running the lock's `cancelCall` [PROVISIONAL: T16-A-U]. While BI is offline the asset stays locked. A lock is never cleared by editing an application database or bypassing policy.

### 9.5 Reconciliation

Runs every 5 minutes by default (a sandbox setting, not a tested SLA), on restart and before every checkpoint.

| Class | Meaning | Action |
|---|---|---|
| `EXPECTED` | explainable, within its deadline | none |
| `OVERDUE` | past the limit | alert and recover per rules |
| `UNKNOWN` | canonical evidence not yet available | hold retries and risky actions until verified |
| `MISMATCH` | unexplained | incident and the relevant pause |

Scope:

1. Mock RTGS against RD supply (`T = S + I_p + R_p`);
2. Noto ownership against the Pente mirror;
3. Awards and trades against canonical settlement;
4. Treasury allocation against outstanding Entitlements;
5. lock and atom state against Settlement Attempts;
6. application database projections against canonical ledger evidence;
7. Noto implementation address and bytecode hash against the baseline.

Noto stays the canonical source. A replay projection is a derived representation of Noto history, not an independent source. A historical snapshot names a specific Besu checkpoint and accounts for lock status and finality; callbacks still pending for atoms settled up to that checkpoint are not a mismatch.

### 9.6 Fail-closed around a BI outage [PROVISIONAL: T26-A, T17-A]

Mirror-dependent operations MUST NOT run on a stale mirror. Paladin has no admission gate, and transactions queued before an outage run on restart before any flag the backend can raise. Two controls are therefore both required:

| Control | Behavior |
|---|---|
| **lease guard** (Besu) | renewed by BI's backend only while BI's Paladin node is healthy and reconciliation is clean; mirror-dependent operations stop once the lease lapses |
| **startup barrier** | keeps queued, mirror-dependent transactions from running before post-restart reconciliation completes, including when the node restarts while the lease is still valid |

A lease guard alone does not guarantee fail-closed on restart. Neither control is stated to guarantee fail-closed until T26-A and T17-A prove it; T26-A must demonstrate a feasible barrier mechanism, set while BI is down, not a flag raised after restart. If the barrier cannot be enforced with existing capabilities, ADR-0013 reopens, the design is corrected and both tests are rerun; RR-15 must be `PASSED` before Implementation Validated.

`handleDelegateUnlock`, cancellation and recovery never depend on either control.

The barrier looks at the delegated locks of the Wallet that pays, and no others: one bank's settled lock never holds up another bank's operation. That is safe because, until the callback arrives, the mirror shows every other Wallet no more than it has, still counts RD on its way in, and keeps the supply and Tranche room the lock took.

**Startup sequence after BI's node returns:**

```
BI NODE RECOVERED → RECONCILIATION_PENDING (new mirror-dependent operations blocked)
                  → EVENT CATCH-UP (process the handleDelegateUnlock backlog)
                  → STATE RECONCILIATION (mirror against canonical Noto)
                  → READY
```

Fully delegated atoms may still settle while BI is down, under their guards. Their results are reconciled before the Asset Instance reopens.

### 9.7 Mirror correction

A `handleDelegateUnlock` callback is queued exactly once, but a failed callback is final and never retried, so a mirror can lag for good. A restricted correction function fixes it under all of these controls:

1. only through the authorized recovery Signing Identity;
2. maker-checker;
3. the Asset Instance is in reconciliation or pause;
4. it never changes canonical Noto ownership or supply;
5. reconciliation reruns afterwards;
6. a complete private audit trail.

### 9.8 Recovery Console

One independent Recovery Console per Organization: Settlement Attempt monitoring, stale lock and atom recovery, reconciliation monitoring, maker-checker approval, incident management and audit trail.

- A bank manages only attempts and recovery within its authority.
- BI owns Mock RTGS compensation, the conversion pause and Asset Instance policy.
- Automatic recovery follows the decided authorizations. Manual financial compensation and lifting a pause need the relevant maker-checker.

### 9.9 Party unavailability

| Situation | Behavior |
|---|---|
| a bank's node or backend is down, atom fully delegated | an authorized executor may execute, or an active settlement party may cancel |
| a bank's node or backend is down, lock not delegated | recovery waits for the lock owner, and for the notary where the path needs it |
| recovering a delegated lock whose owner is offline | canonical ownership is restored; the owner's state sync and application view complete when its node returns |
| delayed Business Messages | resent from the persistent outbox |
| outstanding Entitlements | stay BI obligations |
| BI's node is down | §1.3 table; §9.6 on return |
| BI's backend alone is down | settlement is delayed once the lease lapses; accepted for the sandbox |

---

## 10. Performance requirements

ADR-0016, [Throughput, latency and transaction cost model](https://github.com/radityaaa43/RD-v2/issues/51). **There is no numerical performance SLA.** Gate C characterizes capacity and does not block; an integrity, atomicity or confidentiality breach found under load still blocks.

### 10.1 Mandatory runtime configuration

Minimum reference configuration for every v2 Paladin node; not a maximum-capacity guarantee.

```yaml
sequencerManager:
  stateTimeout: 60s
  maxInflightTransactions: 2000
  blockRange: 100000
  maxDispatchAhead: 200
```

Node sizing: Paladin 4 CPU / 8 GiB; Besu 3 CPU / 6 GiB. Requests and limits copy the verified existing configuration. On default settings one Noto instance capped near 12 TPS (`maxInflightTransactions`) and the RD hook group can stall.

### 10.2 Capacity model

**BI's Paladin node is the primary bottleneck**, not gas and not Besu: BI coordinates every Noto operation one at a time per Asset Instance, and RD is the shared cash leg of every DvP. Keep the hook group at one member (BI), so each Noto operation needs the sender, the notary and one hook-group endorsement.

| Figure | Value | Evidence class |
|---|---|---|
| sustained throughput, one Noto instance | 15-16 TPS (p99 < 5 s in one benchmark) | measured live, existing platform |
| peak throughput, one Noto instance | 22.5-25.8 TPS | measured live, existing platform |
| RD transfer | 1 Besu transaction; 235,434 gas; 2.0 s p50 at low load | measured live, existing platform |
| atom creation | ~2.06M gas | measured offline |
| rest of a DvP | ~2.04M gas | estimated |
| sustained network-wide DvP, separate lock and prepare (the decided sequence) | ~3.75-4 DvP/s | conditional estimate |
| peak network-wide DvP, separate lock and prepare | ~5.6-6.5 DvP/s | conditional estimate |
| sustained network-wide DvP, combined `createTransferLock` | ~5-5.3 DvP/s | conditional estimate [T38] |
| peak network-wide DvP, combined `createTransferLock` | ~7.5-8.6 DvP/s | conditional estimate [T38] |
| DvP ledger finality | ~8 s with legs in parallel, ~12 s serial | conditional estimate |

The DvP figures are estimates, **not RD-v2 benchmarks**. They assume comparable cost per transition and all RD capacity given to DvP, ignoring competing RD transfers, issuance, coupon and Redemption. The 15-16 TPS figure comes from one benchmark; other runs had higher p99, so it is never a latency SLA.

Besu transactions per operation (*estimated*): RD Issuance and FoP 1; RD Redemption 4; Primary Award, secondary DvP and Redemption atom 8 each; coupon 2 + k per event plus 1 per holder; deployment 8-9. Gas has no monetary cost on this chain (zero base fee, 1e9 block gas limit) and is not the bottleneck.

Unknown until measured: live gas of lock operations; a DvP load ladder; the cost of the v2 hooks; behavior past about 24 busy Asset Instances on BI's node, including `TargetActiveSequencers` (T37).

---

## 11. Testing decisions and acceptance criteria

### 11.1 What makes a good test

1. Test external behavior at a seam, not implementation details.
2. Assert against **canonical state** (Noto, Besu), never against an application database or a receipt alone.
3. Every authorization rule has a negative test: the unauthorized actor is separated from the authorized one, and both are exercised.
4. Every recovery rule is tested by forcing the failure (node stop, forced callback failure, timeout on a settled transaction), not by simulating its result.
5. A privacy assertion is checked from all five perspectives: sending bank, receiving bank, BI as notary, non-party bank, Besu observer.
6. Each run produces reviewable evidence: source commit, image digest, SDK and compiler versions, contract artifacts, commands, transaction hashes, logs, and before and after state.
7. Reproducing a known defect never passes a test by itself.

### 11.2 Test seams

Five seams. Each test is written at the highest seam that can prove it.

| Seam | Interface under test | Proves | Prior art |
|---|---|---|---|
| **S1 Application API** | each backend's HTTP API, with Paladin behind the Paladin adapter | business workflow, RBAC, maker-checker, Business Message handling, idempotency, state machines | none: this repository has no code yet |
| **S2 Smart Contract** | hooks, modules, `AssetRegistry`, `RestrictedAtom`, the public guard, in an EVM test framework | asset invariants, authorization, policy, lifecycle, the negative hook suite | the sibling repository's `RestrictedAtom`; the offline Foundry gas measurement of atom creation; upstream `noto_failable_hooks` |
| **S3 Paladin Integration** | contracts deployed through the SDK on an isolated local kind devnet (Besu and Paladin for BI, Bank BRI, Bank Mandiri and Bank BCA) at the ADR-0015 baseline, not connected to any other track's network (ADR-0022) | Noto and Pente behavior, lock lifecycle, callbacks, external calls, recovery paths | sibling-repository flows on the existing platform; Gate A harness on `research/gate-a-harness` |
| **S4 Multi-Organization E2E** | the local four-Organization deployment in kind (BI, Bank BRI, Bank Mandiri, Bank BCA): one namespace per Organization, Mock RTGS in BI's namespace, NetworkPolicy per §3.3 (ADR-0022) | settlement, privacy from five perspectives, atomicity, reconciliation, outage behavior | the sibling repository's live R1, R2, R3 run of 2026-11-24 |
| **S5 Performance** | load generator against the local four-Organization deployment, after functional and security acceptance; local characterization, not target hardware (ADR-0022) | throughput, latency, saturation | the sibling repository's `stress-noto.ts` |

S1 and S2 run locally without Paladin. Devnet sizing follows actual use. All seams run on localhost; migration to the shared cluster is deferred, and an item only the shared cluster can prove is `NOT_TESTED`, "deferred to cluster migration" (ADR-0022). CI runs S3 with two Organizations and covers basic integration only; it does not replace non-party confidentiality validation at S4.

Modules tested in isolation behind S1: the Recovery Engine (against a scripted Paladin adapter), the BDT generator (against the official XSDs), financial calculation (exact arithmetic against worked examples), commitment hashing (EIP-712 vectors).

### 11.3 Platform feasibility and security items (former Gate A, run under Gate B)

**Not executed.** Gate A was closed out of scope on 2026-12-17 by the driving developer, who chose to move to development without live platform testing. Closing Gate A moves the proof later; it accepts no unproven security risk. The mandatory items below run under Gate B (§11.7), at S3 where the devnet suffices and at S4 where an item needs the per-Organization deployment (ADR-0022), and every `[PROVISIONAL]` capability stays provisional until its items are `PASSED`. Two runs of T7 were made before closure; their evidence is on [Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18) and the BI-node result is recorded under RR-05.

Original definition, prerequisites and comment history: [Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18). 27 mandatory items and optional T38. **T16-A-U is a mandatory refinement of T16-A**, not a separate item: recovery of a prepared, undelegated lock is part of the Core recovery design, so T16-A counts as `PASSED` only when T16-A-U also passes. Gate A runs at seam S3 on a disposable harness.

**Probe priority (the security premise of BI-only hook groups).**

| ID | `PASSED` when |
|---|---|
| T7 | (a) an identity on a bank node cannot invoke or deploy in a BI-only group with any effect the group accepts; (b) BI's Paladin node RPC is reachable only by BI's backend; (c) a mint on Noto that bypasses the hook is detected by reconciliation (mirror against canonical Noto) and raises an incident and the conversion pause; the authorized notary and deployer work as designed. An identity on BI's node is inside BI's trust boundary (RR-05) and is not an unauthorized actor here |
| T8 | no signature from an endorsement request with fabricated state data yields a transition `PentePrivacyGroup` accepts |
| T9 | a non-member node does not become the group's active coordinator, or no unauthorized transition can result if it does |
| T10-A | a conflicting receipt written by a peer is not taken as canonical and changes no ledger state |
| T11-A | every unauthorized deployment path into an activated hook group is refused or has no accepted effect |

**Availability and platform behavior.**

| ID | `PASSED` when |
|---|---|
| T1 | *node stop*: with BI's node down, a fully delegated atom executed by a party settles; after BI returns, recipients see confirmed states and `handleDelegateUnlock` runs exactly once; a failed callback is recorded as a final failure that is never retried |
| T2 | *node stop*: a transfer or `prepareUnlock` to a bank whose node is offline fails cleanly or completes, with no hang that leaves a lock outstanding |
| T3 | *node stop*: a transfer between two banks settles while an uninvolved bank's node is off |
| T4 | empty-block cadence and block-indexer and sequencer settings are measured; a bound on Pente `block.timestamp` lag is recorded |
| T5 | a failing hook reverts the Noto operation |
| T6 | mint and transfer work on a Noto whose notary is not a hook-group member |
| T12-A | an implementation change is detected from the ERC-1967 slot and bytecode hash, not only the `Upgraded` event |
| T13-A | a delegated burn settles and `handleDelegateUnlock` reports the matching lock and outcome |
| T14-A | a prepared or queued mint fails on Besu after its reference is voided, or exactly one deterministic outcome is recorded and detectable, including the race between void and mint finality |
| T15 | each receiving bank gets the prepared outputs addressed to it, verifies them independently before delegating and binds them to the atom operations; a non-party bank receives no private state (primary and secondary, both directions) |
| T16-A | with one leg delegated, cancellation releases the delegated leg, the other leg is recovered, and both locks return to their owners with finality |
| T16-A-U | *(mandatory refinement of T16-A)* a prepared, undelegated lock is recovered by its owner through delegate-to-self then `cancelCall` while BI is online, and cannot be moved by anyone while BI's node is down |
| T17-A | a public guard revert, reached by `PenteExternalCall` before the Noto transfer in one transition, reverts the whole transition on Besu |
| T18-A | ownership, locked balances and a complete state set at one past Besu block are reconstructed by a deterministic replay projection (Noto events ordered by block, transaction index and log index) and reconcile; mirror lag from pending callbacks is not a mismatch |
| T19-A | when a Noto transfer fails on Besu, the authorization-consumption state written in the same Pente transition reverts with it |
| T24 | per-atom executor and canceller identities submit atom execution and cancellation under the cluster's Besu account permissioning and key manager; no Wallet address appears in the atom |
| T25-A | public calldata, events and transaction metadata of an existing DvP flow expose no amount, holder or Wallet identifier to a non-party node |
| T26-A | *node stop*: the behavior of transactions queued before a BI outage is recorded, **and** a feasible fail-closed mechanism is demonstrated covering a restart while the lease is still valid: the lease guard stops mirror-dependent operations once BI health or reconciliation is unconfirmed, and the startup barrier keeps queued transactions from running before post-restart reconciliation; a lease alone does not pass |
| T27-A | near-simultaneous execute and cancel give exactly one outcome on Besu |
| T32-A | RPC traces of the lock lifecycle, cancellation and deployment show no `ptx_prepareTransaction` or prepare-only external submit |
| T33 | upstream #1423 is reproduced or ruled out for lock, partial lock amount, unlock, cancellation and recovery |
| T34-A | upstream #1394 is reproduced or ruled out |
| T35 | the Noto implementation's runtime bytecode matches upstream source compiled with matching settings; the proxy is verified separately |
| T38 *(optional, non-blocking)* | `createTransferLock` produces a delegable prepared lock with the same hook calls, cancellation and recovery as lock plus `prepareUnlock` |

T16-A and T27-A use the sibling repository's `RestrictedAtom` or an equivalent harness; upstream `Atom` serves only as comparison.

### 11.4 Gate B: implementation acceptance (post-build)

From [Validation gate separation](https://github.com/radityaaa43/RD-v2/issues/57), plus one criterion added by [Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59).

| ID | Acceptance criterion | Seam |
|---|---|---|
| T10-B | backends never take a receipt alone as finality; a conflicting receipt is detected against canonical state | S4 |
| T11-B | the deployment gate refuses any deployment into an activated hook group through the backend | S1, S3 |
| T12-B | every backend detects an implementation change (ERC-1967 slot and bytecode hash) and marks the Asset Instance `COMPROMISED` | S4 |
| T13-B | delegated burn-lock RD Redemption: the RD core hook mirror reduces balance and supply; a forced mirror-callback failure is detected by reconciliation | S3 |
| T14-B | void-before-compensate: voiding a Conversion Reference in the RD hook makes the pending mint fail before any Mock RTGS reversal | S3 |
| T16-B | `RestrictedAtom` cancellation with one leg delegated, and the Recovery Engine recovers the other leg | S4 |
| T17-B | the DFABI hook and the public settlement guard revert a FoP transfer past the Series `tradingCutoff` | S3 |
| T18-B | a Coupon Event produces the correct Record Date snapshot and Entitlements | S4 |
| T19-B | a Treasury coupon payment consumes its single-use authorization and transfers RD in one transition; a forced failure reverts the consumption; a second payment with the same Entitlement id is refused | S3 |
| T20 | inside an `AssetRegistry` freeze window, a delegated atom and a FoP transfer are refused | S3 |
| T21 | a Redemption atom (owner-signed DFABI burn-lock × Treasury RD transfer-lock) settles atomically; DFABI mirror and supply drop; the `REDEMPTION` authorization moves to `CONSUMED` via the callback | S4 |
| T22 | a cancelled Redemption atom moves its authorization to `RELEASED` only after both locks are recovered | S4 |
| T23 | the Redemption guard refuses execution before the registry maturity date | S2 |
| T25-B | for a Primary Award and a secondary DvP, public calldata, events and metadata seen from a non-party node expose no amount, holder or Wallet identifier | S4 |
| T26-B | the Recovery Engine enforces the startup barrier; the backlog applies without lost or doubled balance changes | S4 |
| T27-B | after near-simultaneous execute and cancel, both backends record the same single outcome | S4 |
| T28 | a timeout on a transaction that actually settled stays `UNKNOWN`, is never retried with a new key, and reconciles to settled | S1, S4 |
| T29 | after a restart with application database, Pente mirror and Noto out of sync, projections rebuild from canonical state | S4 |
| T30 | a duplicate Mock RTGS request with the same Conversion Reference has one effect | S1 |
| T31 | negative hook suite: unauthorized mint, burn and transfer; unauthorized policy modification; direct hook invocation by a non-notary identity; forged `sender` and modified `data`; unauthorized deployment into a Pente group; duplicate payment and invalid Entitlement commitment; unauthorized Noto upgrade; unauthorized lock mutation; unauthorized execution and cancellation | S2, S3 |
| T32-B | RPC traces of every v2 use case, including cancellation, retry, recovery and deployment, show no prepare-only transaction | S4 |
| T34-B | the event listener, policy events, Entitlement events and reconciliation attribute events to the correct contract | S3 |
| B-COMP | the public settlement guard refuses execution of pending atoms of a `COMPROMISED` instance while cancel and recovery stay open | S2, S3 |

### 11.5 Functional acceptance criteria

The verification criteria of each requirement, restating decided rules as testable statements: 56 criteria, of which 53 are **[Core]** and 3 are **[Extended]**. Every Core criterion is part of Gate B and is required for Implementation Validated (Appendix B, E-9). Extended criteria never block Core acceptance. **[Core]** unless marked.

| ID | Criterion | Seam |
|---|---|---|
| AC-01.1 | Users sign in with local accounts of their own Organization: Argon2id hashing, server-side sessions, HTTP-only cookies, CSRF protection | S1 |
| AC-01.2 | RBAC by Business Role is enforced by the backend; maker and checker are two different Users; a User Administrator cannot grant itself transaction authority; Viewer/Auditor is read-only | S1 |
| AC-01.3 | the backend sets `from` from the User → Business Role → operation → Signing Identity mapping; the frontend cannot choose a Signing Identity; no ledger key leaves the Paladin key manager | S1 |
| AC-01.4 | each bank has one RD Settlement Wallet and one DFABI Holding Wallet; further function Wallets are added by configuration | S1 |
| AC-02.1 | creating a Product deploys nothing and accepts only approved, compatible Contract Module versions | S1 |
| AC-02.2 | a Series deploys only after approval by a BI Approver other than its maker and, for SBN, by the Issuer Representative | S1 |
| AC-02.3 | the BDT document passes the three official v2.1 XSDs and business validation, and is pinned with a verified CID, before any contract is deployed; completing deployment does not change the CID | S1 |
| AC-02.4 | an interrupted deployment resumes from its last step; retries never yield two active Asset Instances for one Series; an abandoned deployment stays inactive and unregistered | S3 |
| AC-02.5 | the hook refuses every operation until activated; activation and the registry `DEPLOYED → ACTIVE` change happen in one transition; the hook rejects calls from any Noto other than its bound one | S2, S3 |
| AC-02.6 | every backend discovers a new Asset Instance from `AssetRegistry` events and reconciliation, with no manual address | S4 |
| AC-03.1 | the same `requestId` returns the same Conversion Reference; a reference is never accepted with a different Wallet or amount | S1 |
| AC-03.2 | RD is minted only after a verified Mock RTGS confirmation, only by `bi.rd.minter` through the notary; the hook binds the reference to Wallet and amount and rejects reuse | S2, S3 |
| AC-03.3 | a mint timeout is not treated as failure; the debit is compensated only after the void is confirmed on the ledger, under maker-checker | S1, S3 |
| AC-03.4 | `T = S + I_p + R_p` holds after every conversion, coupon funding, Redemption funding and proceeds sweep; an unexplained difference raises an incident and the conversion pause | S4 |
| AC-04.1 | the RD hook refuses a transfer that breaks eligibility, freeze, pause, the transfer limit, minimum or maximum balance, or sen precision | S2 |
| AC-04.2 | a bank's self-limits and counterparty restrictions are enforced by its backend before submission; public `data` carries only a commitment | S1, S4 |
| AC-05.1 | an RD Redemption lock is delegable only to `bi.rd.redemption`; one final burn yields exactly one Giro credit, based on canonical burn evidence; a failed credit is retried, never re-minted; cancellation works only before the burn is final | S3, S4 |
| AC-06.1 | Mock D-ETP enforces: bids only inside the window; eligible participants only; Denomination multiples; an Award never above its bid, the Auction target or the supply cap; Award sets in rank order (ADR-0023); price, yield and cash settlement amount in whole sen agree with the calculation convention for the settlement date; Awards approved under maker-checker | S1 |
| AC-06.2 | a bid is visible only to BI and its bidder | S1, S4 |
| AC-06.3 | an approved Award cannot be edited directly | S1 |
| AC-07.1 | BI mints the total approved Award Nominal to `bi.custodian`, idempotently per Tranche Reference, never above the Tranche or cumulative cap; one Tranche per Series; the mint is authorized once, only after every Award is final | S2, S3 |
| AC-07.2 | a bank delegates only after verifying both atom operations against the approved Award; the atom executes only when both delegations are confirmed; one Award yields at most one settlement | S4 |
| AC-07.3 | an Award never becomes `FAILED` or `CANCELLED` while a lock is unreleased, nor `FAILED` once its atom is final; after cleanup `M = N_s + N_b`; unsold inventory never counts toward Entitlements | S4 |
| AC-08.1 | the seller's backend creates a FoP transfer only after verifying the Trade Acceptance, and enforces the FoP trade deadline | S1 |
| AC-09.1 | a Trade Acceptance binds one proposal version and commitment; any later change needs re-approval; both sides hold exactly the same settlement amount; BI's backend receives no negotiation message | S1, S4 |
| AC-09.2 | in a secondary DvP, BI can execute but cannot cancel; only seller and buyer can cancel | S2 |
| AC-09.3 | the atom of a secondary DvP cannot execute at or after `D_effective`; a trade priced cum-coupon cannot settle after the Record Date checkpoint | S2, S4 |
| AC-10.1 | each Coupon Event is funded once; the mint to the Treasury equals the approved total; Primary Award proceeds never fund a coupon | S4 |
| AC-10.2 | Entitlements follow the checkpoint table of §5.9, are aggregated per beneficiary before rounding, and the event total equals the sum of the rounded amounts | S1 |
| AC-10.3 | a blocked Entitlement stays an obligation with its funds reserved while others are paid; a Coupon Event closes only when every obligation is settled | S4 |
| AC-10.4 | BI's backend verifies that the RD authorization list produces the registered `EntitlementBatch` commitment; the RD hook refuses a payment whose beneficiary, amount or Entitlement id does not match; each bank receives only its own Entitlements | S3, S4 |
| AC-11.1 | no path burns a bank's holding without the bank's own Signing Identity; each Redemption Event is funded once | S2, S4 |
| AC-11.2 | the final SBN coupon is paid independently of the principal Redemption | S4 |
| AC-12.1 | Retirement is refused unless all nine conditions of §5.11 hold; it is irreversible; it deletes nothing | S1, S2 |
| AC-12.2 | the proceeds sweep runs per Tranche on RD actually received, under `ISSUANCE_PROCEEDS_SWEEP`, burn before credit, and never touches funds allocated to an event | S3, S4 |
| AC-13.1 | policy parameters change only through `bi.policy.admin`, without redeploy, prospectively, with `policyVersion` and a private audit trail; the conversion pause works independently of market status | S2, S3 |
| AC-13.2 | ledger scale and an Asset Instance's Denomination cannot be changed by any policy function | S2 |
| AC-13.3 | cancellation and the return of a lock to its owner succeed regardless of freeze, pause, eligibility change or deadline | S2, S3 |
| AC-14.1 | reconciliation runs on its interval, on restart and before every checkpoint, and classifies findings as `EXPECTED`, `OVERDUE`, `UNKNOWN` or `MISMATCH`; only an unexplained mismatch raises an incident | S1, S4 |
| AC-14.2 | each Organization's Recovery Console acts only within that Organization's authority, under maker-checker; no function gives a forced transfer or forced burn | S1 |
| AC-14.3 | the mirror correction function works only with the recovery identity, maker-checker and the instance in reconciliation or pause; it changes no Noto ownership or supply; reconciliation reruns after it | S2, S3 |
| AC-14.4 | with BI's Paladin node down, a settlement party executes a fully delegated atom; its result is reconciled before the Asset Instance reopens | S4 |
| AC-15.1 | a BI Supervisor sees all ledger activity BI sees as notary, and each access is audited; a BI Operator sees only BI's own business; no end user has raw RPC or database access | S1 |
| AC-15.2 | BI's backend holds no bank negotiation message and has no access to a bank's application database | S4 |
| AC-N01.1 | a new Product whose behavior the existing modules cover is created and its Series deployed with no code change | S4 |
| AC-N02.1 | the document fetched by the registry CID from any Organization's IPFS node validates against the BDT v2.1 XSDs and matches the approved terms version; no confidential data is on IPFS | S4 |
| AC-N03.1 | no application database, backend, identity provider, message broker or log aggregator is shared; one Organization's stack runs with another's stopped, within the limits of §1.3 | S4 |
| AC-N04.1 | Business Message keys and mTLS certificates rotate and revoke per peer without a shared CA; a revoked credential is refused; every reload, rotation and revocation is audited | S1, S4 |
| AC-N04.2 | operational logs of every use case contain none of the forbidden items of §7.7 | S4 |
| AC-N05.1 | every mandatory recovery test of §11.4 (T16-B, T26-B, T27-B, T28, T29, T30) passes | S4 |
| AC-N06.1 | the provenance record of §3.7 is complete for every deployed artifact and matches what runs | S4 |
| AC-N07.1 | every v2 Paladin node runs the mandatory `sequencerManager` block and node sizing of §10.1 | S4 (`sequencerManager`); sizing deferred to cluster migration (ADR-0022) |
| AC-PRIV | for every RD and DFABI use case, the five perspectives (sending bank, receiving bank, BI as notary, non-party bank, Besu observer) are checked across public calldata, events, transaction metadata, Noto state distribution, Pente access, application API, logs, Business Messages and IPFS, against the matrix of §8.2 | S4 |
| AC-X.1 **[Extended]** | a reopening adds a Tranche with its own cap to the same Asset Instance; the cumulative cap grows only by the approved amount | S3 |
| AC-X.2 **[Extended]** | non-competitive bids are accepted within the configured quota | S1 |
| AC-X.3 **[Extended]** | an application earmark reduces available balance and is released or converted when its Noto lock is final, with no double deduction | S1 |

### 11.6 Gate C: performance characterization (non-blocking)

| ID | Procedure | Seam |
|---|---|---|
| T36 | full DvP workload (`stress-noto.ts --mode=dvp` or equivalent): sustained and peak settlements per second; p50, p95, p99 latency; the gap between `LEDGER_SETTLED` and `SETTLED`; queue growth; lock creation, delegation, execution and mirror callback latency; BI Paladin, PostgreSQL and Besu CPU and memory; failure, cancellation and retry rates | S5 |
| T37 | concurrent Asset Instances: effect on `TargetActiveSequencers` (default 50), aggregate throughput, RD cash-leg contention, sequencer queueing, PostgreSQL load, event indexing and mirror reconciliation | S5 |

An integrity, atomicity or confidentiality breach found in Gate C still blocks.

### 11.7 Result rules and execution constraints

- `PASSED`: the expected security or capability property is proven. `FAILED`: it does not hold. `INCONCLUSIVE`: evidence is insufficient. `NOT_TESTED`: not run. Only `PASSED` counts as passed.
- Gate B is complete when the 23 criteria of §11.4, the 53 Core criteria of §11.5 and the 27 mandatory items of §11.3 (T16-A including its refinement T16-A-U) are `PASSED`, or a `FAILED` item has an approved resolution (reopened ADR, corrected design, retest). Items of critical integrity, confidentiality, authorization or atomic settlement must end `PASSED`; they cannot be excepted by risk acceptance.
- Gate B runs on localhost (ADR-0022): local evidence counts `PASSED`. An item only the shared cluster can prove is `NOT_TESTED`, "deferred to cluster migration"; with every other item complete, the result is **Implementation Validated (local)** with those items open.
- RR-15 (lease guard plus startup barrier, T26-A and T17-A) must be `PASSED` before Implementation Validated.
- T38 stays optional. Unless it passes, every leg is prepared by `lock` → `prepareUnlock` → `delegateLock` → `spendLock`.
- T32-A and T32-B prove the **absence** of `ptx_prepareTransaction` and prepare-only external submit (ADR-0015). Noto `prepareUnlock` and `prepareBurnUnlock` stay allowed.
- A breach of critical integrity or confidentiality requires a patch or redesign, reopens the affected ADR, and cannot be accepted in writing.
- A failing T33 or T34-A triggers the cherry-pick process of §3.6.
- Extended criteria never block Core acceptance.
- RD-v2 tests never run on the shared nodes `paladin-node1` to `paladin-node4`. Tests marked *node stop* stop or isolate a Paladin node of the environment they run in.
- Gate A harness code lives on `research/gate-a-harness`, is never merged and is not part of the RD-v2 codebase. It uses synthetic data, dedicated test identities and disposable Asset Instances, never another track's Asset Instance or Wallet. Outstanding test locks and balances are recovered after each run. Deployed test contracts stay in Besu history in a safe state, never reused and never registered as active RD-v2 Asset Instances.

---

## 12. Traceability

Requirement → decision → specification section → acceptance test → evidence → status. Nothing untested is stated `MET`.

| Requirement | ADR or ticket | Section | Tests | Evidence today | Status |
|---|---|---|---|---|---|
| R1 visibility | ADR-0012, ADR-0014; [Privacy, data visibility and disclosure model](https://github.com/radityaaa43/RD-v2/issues/16) | §8.1, §8.2, §8.6, §8.10 | A: T8, T9, T10-A, T15, T24, T25-A; B: T25-B, AC-PRIV, AC-15.2 | existing platform: sibling live run of 2026-11-24 | existing platform `MET WITH DOCUMENTED RESIDUALS`; RD-v2 `PENDING VALIDATION` |
| R2 BI offline | ADR-0002, ADR-0017 | §1.3 | none: not claimed | sibling live run: no settlement for 90 s with BI down | **`NOT MET`** (accepted exemption) |
| R3 atomic DvP | ADR-0008, ADR-0009, ADR-0011 | §4.5, §5.6, §5.8, §5.10 | A: T16-A, T27-A; B: T16-B, T21, T22, T27-B | existing platform: sibling live run | `PENDING VALIDATION` |
| PRIV | ADR-0012 | §8.2, §11.1 | A: T25-A; B: T25-B, AC-PRIV | existing platform only | `PENDING VALIDATION` |
| TPS | ADR-0016 | §10 | C: T36, T37 | existing platform Noto figures (§10.2) | characterization only; no target |
| `BI-OUTAGE-EXEC` | ADR-0002, ADR-0017 | §1.3, §9.9 | A: T1; B: AC-14.4 | none for RD-v2 | `PENDING VALIDATION` |
| `BI-OUTAGE-SAFETY` | ADR-0013, ADR-0017 | §9.6 | A: T1, T26-A, T17-A; B: T26-B, T29 | sibling live run: no fund loss | `PENDING VALIDATION` |
| FR-01 Organization, User, Wallet | ADR-0005; [Remaining design decisions](https://github.com/radityaaa43/RD-v2/issues/60) | §2.3, §3.4, §6.5 | B: AC-01.1 to AC-01.4 | none | `PENDING VALIDATION` |
| FR-02 Product and Asset Instance | ADR-0001, ADR-0006 | §2.1, §2.2, §4, §5.1 | A: T6, T7, T11-A, T12-A, T35; B: T11-B, T12-B, B-COMP, AC-02.1 to AC-02.6 | none | `PENDING VALIDATION` |
| FR-03 RD Issuance | ADR-0007 | §5.2 | A: T14-A; B: T14-B, T30, AC-03.1 to AC-03.4 | none | `PENDING VALIDATION` |
| FR-04 RD transfer | ADR-0007, ADR-0004 | §5.3, §6.3 | A: T2, T3, T5; B: AC-04.1, AC-04.2 | none | `PENDING VALIDATION` |
| FR-05 RD Redemption | ADR-0007 | §5.4 | A: T13-A; B: T13-B, AC-05.1 | none | `PENDING VALIDATION` |
| FR-06 Auction and Award | ADR-0018 | §5.5 | B: AC-06.1 to AC-06.3 | none | `PENDING VALIDATION` |
| FR-07 Primary DvP | ADR-0008, ADR-0003 | §5.6 | A: T15, T16-A, T16-A-U, T27-A; B: T16-B, T25-B, T27-B, AC-07.1 to AC-07.3 | none | `PENDING VALIDATION` |
| FR-08 Secondary FoP | ADR-0009 | §5.7 | A: T17-A, T5; B: T17-B, T20, AC-08.1 | none | `PENDING VALIDATION` |
| FR-09 Secondary DvP | ADR-0009 | §5.8 | A: T15, T16-A, T27-A; B: T16-B, T20, T25-B, T27-B, AC-09.1 to AC-09.3 | none | `PENDING VALIDATION` |
| FR-10 Coupon and Entitlement | ADR-0010, ADR-0018 | §5.9 | A: T18-A, T19-A; B: T18-B, T19-B, AC-10.1 to AC-10.4 | none | `PENDING VALIDATION` |
| FR-11 Maturity and Redemption | ADR-0011 | §5.10 | A: T13-A; B: T21, T22, T23, AC-11.1, AC-11.2 | none | `PENDING VALIDATION` |
| FR-12 Retirement | ADR-0011, ADR-0006 | §5.11 | B: AC-12.1, AC-12.2 | none | `PENDING VALIDATION` |
| FR-13 Policy administration | ADR-0004, ADR-0018 | §6 | A: T4, T5; B: T31, AC-13.1 to AC-13.3 | none | `PENDING VALIDATION` |
| FR-14 Recovery and reconciliation | ADR-0013 | §9 | A: T1, T16-A, T16-A-U, T26-A, T27-A; B: T16-B, T26-B, T27-B, T28, T29, T30, AC-14.1 to AC-14.4 | none | `PENDING VALIDATION` |
| FR-15 Supervisory visibility | ADR-0012 | §8.2, §8.4 | B: AC-15.1, AC-15.2 | none | `PENDING VALIDATION` |
| NFR-01 Extensibility | ADR-0001, ADR-0006 | §2.1, §2.2, §4.2 | B: AC-N01.1 | none | `PENDING VALIDATION` |
| NFR-02 Data standard and document integrity | ADR-0006 | §2.5, §2.10 | B: AC-02.3, AC-N02.1 | BDT mapping verified against the v2.1 pack | `PENDING VALIDATION` |
| NFR-03 Organization-Level Decentralization and Autonomy | ADR-0005, ADR-0017 | §3.1 to §3.4 | B: AC-N03.1 | none | `PENDING VALIDATION` |
| NFR-04 Security | ADR-0014, ADR-0002 | §4.7, §8 | A: T7 to T11-A, T12-A, T19-A, T24, T25-A; B: T10-B, T11-B, T12-B, T31, B-COMP, AC-N04.1, AC-N04.2, AC-PRIV | none | `PENDING VALIDATION` |
| NFR-05 Recovery and reconciliation | ADR-0013 | §9 | B: AC-N05.1 | none | `PENDING VALIDATION` |
| NFR-06 Platform reuse and provenance | ADR-0015 | §3.6, §3.7 | A: T32-A, T33, T34-A, T35; B: T32-B, T34-B, AC-N06.1 | baseline digest verified read-only on four nodes | `PENDING VALIDATION` |
| NFR-07 Operational and performance baseline | ADR-0016 | §10 | A: T38 (optional); B: AC-N07.1; C: T36, T37 | existing platform Noto figures | `PENDING VALIDATION` |

**ADR justification.** Every ADR answers to a requirement or an approved architectural constraint:

| ADR | Justified by |
|---|---|
| 0001 | FR-02, NFR-01 |
| 0002 | R1, R3, FR-15; constraint: Noto hooks mode needs the notary online (R2 exemption) |
| 0003 | FR-03 to FR-11; constraint: Noto `decimals()` is fixed at 4 |
| 0004 | FR-13, NFR-04 |
| 0005 | NFR-03 |
| 0006 | FR-02, NFR-01, NFR-02 |
| 0007 | FR-03, FR-04, FR-05 |
| 0008 | FR-07, R3 |
| 0009 | FR-08, FR-09, R3 |
| 0010 | FR-10 |
| 0011 | FR-11, FR-12 |
| 0012 | R1, PRIV, FR-15 |
| 0013 | FR-14, NFR-05, `BI-OUTAGE-SAFETY` |
| 0014 | NFR-04 |
| 0015 | NFR-06 |
| 0016 | NFR-07, TPS |
| 0017 | R1, R2, R3, PRIV, TPS |
| 0018 | FR-06, FR-10, FR-13 |

---

## 13. Design constraints

1. **Sandbox only.** Non-production; synthetic business data only; four Organizations; no high availability, disaster recovery or production hardening.
2. **Pinned platform.** The baseline of §3.6, official Paladin v1.0.1-rc.2 unmodified; no fork or patch; a runtime change only under the three conditions of §3.6.
3. **BI is the notary** of every Asset Instance, in a BI-only hook group. Nothing new settles while BI's Paladin node is down. R2 is `NOT MET`.
4. **Noto constraints.** Ledger scale fixed at 4; `execute()` of an atom runs no hook; a failed `handleDelegateUnlock` callback is final; there is no historical state query, no private cancel for a prepared lock, no pause flag and no admission gate; Noto is UUPS-upgradeable by its hook group.
5. **Pente time is not a business clock.** Deadlines every party must respect are checked on Besu `block.timestamp`.
6. **No prepare-only transactions** in any v2 flow.
7. **Excluded components.** No OPA, external policy engine or custom RPC authorizer plugin; no shared application database, backend, identity provider, message broker, log aggregator or CA; no automated auction engine; no Merkle proofs; no Cash Module; no observer node.
8. **Shared cluster.** Cluster inspection is read-only; RD-v2 development and tests never use the shared nodes; no Paladin image is replaced without the change-control checklist of §3.6; the dedicated nodes need a capacity assessment and deployment approval.
9. **Mandatory runtime configuration** of §10.1 on every v2 Paladin node.
10. **Data placement.** Confidential data never goes to IPFS, even encrypted; logs never carry the forbidden items of §7.7.
11. **Language.** Every engineering artifact is in English and uses `GLOSSARY.md` terms.
12. **Bond data standard.** Fixed Income Bond terms follow ICMA BDT v2.1; no BDT extension without clear need. Expressing custody as text in `DLTPlatform/Role` is this sandbox's interpretation, not an official ICMA clarification.

---

## 14. Out of scope

| Item | Note |
|---|---|
| implementation, and execution of Gate B and Gate C | post-build, outside the map |
| production readiness, production security approval, HA, DR, hardening | sandbox only |
| meeting R2: a non-BI notary, bank-hosted notaries, notary failover, k-of-n endorsement | ADR-0002, ADR-0017 |
| retail CBDC, customer accounts, beneficial ownership, sub-custody | wholesale holders only |
| real customer, account or transaction data; real RTGS or D-ETP integration | mocks behind adapters |
| forced transfer and forced burn of bank holdings | prohibited |
| Noto upgrade path; ownership or balance migration between Asset Instances | a bug is fixed only in a new Asset Instance |
| resolution of a `COMPROMISED` Asset Instance | manual incident process |
| floating-rate, amortizing, callable or putable Products | each needs a new Contract Module |
| BI matching service or trade reporting; partial fills | bilateral trading only |
| modelling of external payment for FoP | no atomicity |
| independent funding attestation; cryptographic cross-group Entitlement verification | later version |
| observer or auditor node; anonymity | pseudonymity only |
| shared SSO; cumulative time-based limits on the ledger | |
| moving from Paladin `v1.0.1-rc.2` to the `v1.0.1` final release | separate ADR-0015 decision |
| `createMintLock` for Primary Awards; storing a hash instead of cancellation calldata | rejected for v2 |
| numerical performance SLA | Gate C measures only |
| changes to other tracks on the shared cluster (Zeto, Stealth, Fabric-X, Lensa) | |

**Extended**, documented but never blocking Core acceptance: reopening and subsequent Tranches; non-competitive bids; application-level earmarks.

---

## Appendix A: Provisional capability register

A capability listed here is designed but not proven on the pinned platform. A `FAILED` result reopens the named decision.

| Capability | Tests (§11.3, run under Gate B) | Reopens on failure |
|---|---|---|
| security premise of BI-only hook groups (no unauthorized invoke, deploy, endorsement, coordinator takeover or receipt injection) | T7, T8, T9, T10-A, T11-A | ADR-0002, ADR-0004, ADR-0014; upstream remediation under ADR-0015 |
| execution of a fully delegated atom while BI's node is down (`BI-OUTAGE-EXEC`) | T1 | ADR-0002, ADR-0017 |
| clean behavior with an offline recipient or an offline uninvolved bank | T2, T3 | ADR-0013 |
| bound on Pente time lag | T4 | ADR-0004 |
| a failing hook reverts the Noto operation; hook external call to a public guard reverts the whole transition (FoP cutoff, lease guard) | T5, T17-A | ADR-0009, ADR-0013 |
| notary identity outside the hook group | T6 | ADR-0002, ADR-0006 |
| implementation change detection by slot and bytecode hash | T12-A | ADR-0006 |
| delegated burn-lock and its callback (RD Redemption, Redemption atom) | T13-A | ADR-0007, ADR-0011 |
| void-before-compensate | T14-A | ADR-0007 |
| a bank verifies prepared outputs before delegating | T15 | ADR-0008, ADR-0009 |
| cancellation with one leg delegated | T16-A | ADR-0008, ADR-0013 |
| recovery of a prepared, undelegated lock | T16-A-U (mandatory refinement of T16-A) | ADR-0013 |
| Record Date snapshot by replay projection | T18-A | ADR-0010 |
| atomic authorization consumption with the Treasury transfer | T19-A | ADR-0010, ADR-0011 |
| per-atom Signing Identities | T24 | ADR-0012, ADR-0002 |
| no amount, holder or Wallet in public metadata | T25-A | ADR-0012 |
| fail-closed lease guard plus startup barrier | T26-A, T17-A | ADR-0013 |
| exactly one outcome of an execute and cancel race | T27-A | ADR-0002 |
| absence of prepare-only transactions (`ptx_prepareTransaction`, prepare-only external submit) in the lock lifecycle; Noto `prepareUnlock` and `prepareBurnUnlock` stay allowed | T32-A | ADR-0015 |
| upstream defects #1423 and #1394 do not affect v2 | T33, T34-A | ADR-0015 (cherry-pick) |
| deployed Noto implementation matches its source | T35 | ADR-0015 |
| `createTransferLock` as the leg preparation step | T38 (optional) | none: v2 keeps `lock` → `prepareUnlock` → `delegateLock` → `spendLock` |
| four dedicated RD-v2 Paladin nodes | capacity assessment and deployment approval (not a test) | ADR-0005 deployment plan |

---

## Appendix B: Open design questions and editorial reconciliations

### B.1 Design questions resolved

Found while assembling §2 and §7 and resolved on 2026-12-17 in [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65).

| ID | Question | Decision | Where |
|---|---|---|---|
| ODQ-1 | Asset Terms and Metadata Standard | one JSON Terms Manifest per terms version on private IPFS; the ledger binds one `termsManifestCid`; RD uses the same structure with an RD attribute schema | §2.5, §2.6, §5.1, ADR-0006 amendment |
| ODQ-2 | Business Message Signing and Serialization | Ed25519 over RFC 8785 JCS, base64url, `keyId`, versioned `signatureProfile`; ±5 min window, durable `messageId` dedup with payload fingerprint | §7.2, ADR-0019 |
| ODQ-3 | API, Receipt and Event Contract | OpenAPI 3.1, `/v1`, RFC 9457, cursor pagination, polling; `POST /v1/messages` with `202` after persistence; `domain.action` message types; three processing statuses | §7.2, §7.8 |
| ODQ-4 | Business Calendar Distribution | BI authoritative; signed `calendar.version` plus REST; `calendarVersion` on every date-dependent message | §6.6, §7.9 |
| ODQ-5 | DFABI Minting Identity | `bi.dfabi.minter` for every DFABI Series; each Series' hook checks minter, status, approved Tranche, amount, caps and duplicate prevention | §2.3, §4.3, §5.6, §6.1, ADR-0008 amendment |

Resolved on 2026-12-18 while building [RD core hook and AssetRegistry](https://github.com/radityaaa43/RD-v2/issues/76):

| ID | Question | Decision | Where |
|---|---|---|---|
| ODQ-6 | Who registers and voids Conversion References | dedicated `bi.rd.conversion.registrar`, distinct from the minter, the notary and the deployment identity; no new Business Role | §2.3, §4.3, §5.2, §6.1 |
| ODQ-7 | Who binds Noto and activates the hook | the deployment identity, orchestrated by BI's backend through the deployment saga; only the bound group moves the registry `DEPLOYED → ACTIVE` | §2.3, §5.1 |
| ODQ-8 | Registry metadata and immutable fields | the registrar updates trading cutoff, maturity date, freeze window and pause; identity, terms, module and contract binding are immutable | §4.4 |
| ODQ-9 | Activation before policy initialization | activation fails closed until `bi.policy.admin` has initialized private policy | §4.3, §5.1 |

The notary stays one dedicated Signing Identity per Asset Instance (`<instance>.notary`, §2.3, ADR-0002).

### B.2 Editorial reconciliations

Where an earlier ticket and a later decision differ, this document follows the later decision. Each case is listed so that nothing is reconciled silently. E-5, E-9, E-10 and E-11 were confirmed by the driving developer on 2026-12-17.

| ID | Earlier statement | This document follows |
|---|---|---|
| E-1 | `bi.settlement.executor` as BI's atom executor ([Notary placement and Pente privacy group design](https://github.com/radityaaa43/RD-v2/issues/7), [Primary award and atomic DvP settlement](https://github.com/radityaaa43/RD-v2/issues/11)); Wallet identities as cancellers | per-atom identities for every party including BI ([Architecture consistency review](https://github.com/radityaaa43/RD-v2/issues/59) Q1). The name `bi.settlement.executor` is not used. |
| E-2 | "R2 is redefined as…" (#7) | R2 is `NOT MET`; no redefinition carries the R2 label (ADR-0017) |
| E-3 | SRBI Rp1,000,000 per unit (research preset in #21) | SRBI default Denomination Rp1.000.000.000 ([Remaining design decisions](https://github.com/radityaaa43/RD-v2/issues/60) Q5) |
| E-4 | Maturity enforced by status, not timestamps; Record Date as an off-ledger snapshot from the reconciled mirror; duplicate-payment prevention in the Asset Instance's own group ([Business policy ownership and enforcement boundaries](https://github.com/radityaaa43/RD-v2/issues/8) rules 11-13) | status plus the Besu-time Redemption guard; replay projection at a Besu checkpoint; commitment in the SBN group and single-use enforcement in the RD hook (ADR-0004 amendment, ADR-0010, ADR-0011) |
| E-5 | `D_effective = min(D_trade, D_series)` ([Secondary FoP and DvP settlement](https://github.com/radityaaa43/RD-v2/issues/13)) | `D_effective = min(D_trade, D_cutoff, D_freeze)` (#59 Q8). **Confirmed:** for a Series with a freeze window, `D_freeze` is the start of the next Record Date freeze window; for a Series without one, `D_freeze` is not applied. |
| E-6 | each authorization verified "by membership proof or by rebuilding the root" ([Coupon, record date and entitlement](https://github.com/radityaaa43/RD-v2/issues/14)) | a plain authorization list whose commitment BI's backend checks; no Merkle proofs (ADR-0018) |
| E-7 | "a Cash Module for RD only if the core hook does not already cover it" (ADR-0006 body) | no Cash Module (ADR-0006 amendment) |
| E-8 | the Gate B criterion added by #59 has no id | named `B-COMP` here |
| E-9 | #56 requires verification criteria for every FR and NFR; Gate B was recorded as 22 criteria | the `AC-` criteria of §11.5 restate decided rules. **Confirmed:** every Core criterion (53) is part of Gate B and required for Implementation Validated; the 3 Extended criteria never block Core acceptance. |
| E-10 | "a cum-coupon DvP's deadline guard is bounded by the checkpoint" (#14) while the registry carries the checkpoint only for Series with a freeze window | **Confirmed:** for a cum-coupon trade, `D_trade` is set by the seller's backend, verified by the buyer's backend before delegation, and binds the atom's execution deadline so that the trade cannot cross the required checkpoint. |
| E-11 | the risk register fields include impact, likelihood and residual level; no rating was decided | **Confirmed as an initial assessment:** the ratings of §8.11 are the starting baseline, reassessed after Gate A on actual test evidence; the approval accepts no breach of confidentiality, integrity, authorization or atomic settlement. |
| E-12 | available balance includes application earmarks ([RD issuance, transfer and redemption lifecycle](https://github.com/radityaaa43/RD-v2/issues/12) Q6) | earmarks are Extended (#60 Q7); Core uses the canonical unlocked Noto balance |

### B.3 Glossary terms added

Added to `GLOSSARY.md` together with this document (decision of 2026-12-17): Custodian Wallet, RD Settlement Wallet, DFABI Holding Wallet, Redemption Event, Tranche Reference, Trade Proposal, Trade Acceptance, Payment Authorization, Checkpoint, Recovery Engine, Recovery Console, Trading Cutoff, Compromised. Added with the Ready for Build revision: Terms Manifest, Business Calendar.

---

## Appendix C: References

**ADRs** (`docs/adr/`): 0001 configuration-driven Products and Contract Modules; 0002 BI notary and limited operational continuity; 0003 ledger scale and nominal bond quantities; 0004 policy ownership and enforcement boundaries; 0005 decentralized application architecture; 0006 dynamic asset deployment and immutable module composition; 0007 RD conversion, supply integrity and Wallet lifecycle; 0008 Primary Award and dual-Noto atomic settlement; 0009 bilateral secondary trading; 0010 Record Date, coupon Entitlement and cross-asset payment enforcement; 0011 Maturity, atomic Redemption and Retirement; 0012 confidentiality, supervisory visibility and disclosure; 0013 unified recovery, idempotency and reconciliation; 0014 threat model, trust boundaries and residual risk; 0015 pinned platform baseline and controlled fork evolution; 0016 performance baseline and mandatory runtime configuration; 0017 requirement baseline, R2 exemption and traceability; 0018 simple auction, commitment schema and policy defaults.

**Map and tickets**: [Sandbox RD & DFABI Specification v2](https://github.com/radityaaa43/RD-v2/issues/1) lists every closed decision ticket. Gate A: [Gate A: Platform Feasibility and Security Validation](https://github.com/radityaaa43/RD-v2/issues/18).

**Research** (never merged; on `research/*` branches): version baseline, platform feasibility, throughput and cost, deploy order, notary identities, Pente timestamp, ICMA BDT mapping, asset configuration fields, roles and policies. Source brief: `docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md`.

**External**: shared benchmark requirements and the live R1, R2, R3 finding of 2026-11-24 in the sibling repository `Rupiah-Digital-Eksplorasi` (read-only); ICMA Bond Data Taxonomy v2.1; EIP-712; ERC-1967; upstream Paladin `v1.0.0`, PRs #1392, #1394, #1423.

---

## Appendix D: Self-review record

Review of this draft by its assembler, 2026-12-17. It is not an independent review and it replaces no gate.

| Axis | Check | Result |
|---|---|---|
| completeness | every minimum content item of the assembly ticket maps to a section (§1 to §14) | covered |
| completeness | every input comment on the assembly ticket (security, platform, throughput, gate separation, requirement baseline, architecture consistency, remaining decisions, overview review) is carried | covered; five gaps recorded as ODQ-1 to ODQ-5 and ticketed |
| architectural consistency | the three invariants hold in every flow; later decisions override earlier tickets | twelve reconciliations listed in B.2; E-5, E-9, E-10 and E-11 confirmed on 2026-12-17 |
| architectural consistency | no decision beyond ADR-0001 to ADR-0018 is introduced | none introduced knowingly; the seam assignment per test in §11 is the assembler's proposal |
| traceability | every FR, NFR, source and derived requirement has a decision, a section, tests and a status | §12; every requirement is `PENDING VALIDATION` except R2 (`NOT MET`) and TPS (no target) |
| traceability | every user story names a requirement and at least one acceptance criterion; every referenced test and criterion id is defined | 74 stories; ids checked mechanically, again after the corrections of 2026-12-17 |
| security | trust model, five BI trust areas, threat actors, hook standard, key lifecycle, non-waivable gates and risk register are present; no security outcome is stated as achieved | §8; all `PENDING VALIDATION` |
| security | R2 is never claimed; provisional capabilities carry their test ids | §1.3; Appendix A |
| testability | every acceptance criterion names a seam and asserts external behavior against canonical state | §11.4, §11.5 |
| testability | Gate A is 27 mandatory items (T16-A including its mandatory refinement T16-A-U) plus optional T38; Gate B is 23 criteria in §11.4 (22 plus B-COMP) and 53 Core criteria in §11.5, with 3 Extended criteria outside it; Gate C is 2 procedures | counted |

**Decisions recorded on 2026-12-17** (driving developer, on review of this draft):

1. ODQ-1 to ODQ-5 go to one ticket, [Inter-Organization Data and Interface Contract Design](https://github.com/radityaaa43/RD-v2/issues/65), required before Ready for Build and not blocking the merge of this draft.
2. `D_freeze` and the cum-coupon `D_trade` rule (E-5, E-10) are confirmed as written in §4.6 and §5.8.
3. Every Core acceptance criterion is part of Gate B (E-9).
4. The risk ratings of §8.11 are approved as an initial assessment, reassessed after Gate A (E-11).
5. Thirteen terms are added to `GLOSSARY.md` with this document.
6. T16-A-U is a mandatory refinement of T16-A; T38 stays optional.
7. Status stays `DRAFT — Pending Gate A Validation`; R2 stays `NOT MET`, every other requirement `PENDING VALIDATION`, TPS has no numerical target.

**Decisions recorded on 2026-12-17, Ready for Build revision** (driving developer):

1. Gate A is closed out of scope and is no longer a condition for Ready for Build; every `[PROVISIONAL]` capability stays unvalidated (§11.3, Appendix A).
2. The T7 BI-node result is recorded as a known risk under RR-05; the raw-route loop observed in T7 run 1 is recorded as RR-21.
3. ODQ-1 to ODQ-5 are resolved as in Appendix B.1; status `READY FOR BUILD`. R2 stays `NOT MET`, every other requirement `PENDING VALIDATION`, TPS has no numerical target.
4. The specific technologies chosen in §7 are sandbox design decisions, not a validation of an implementation.
5. The mandatory items of §11.3 move into Gate B; RR-15 must pass before Implementation Validated; critical integrity, confidentiality, authorization and atomic settlement items cannot be excepted by risk acceptance (§11.7).
6. Development environment: S1 and S2 local, S3 on an isolated local kind devnet, S4 and S5 on the local four-Organization deployment in kind; migration to the shared cluster is deferred (ADR-0022); the shared nodes are never used (§3.1, §11.2).
7. One TypeScript monorepo with one backend and one frontend image, role set by configuration (§3.1).
8. The notary stays one Signing Identity per Asset Instance; a compromise of BI's Paladin node or its administrator still reaches every instance on it (RR-05).
9. End state: every Organization hosts its own stack and reaches only its own Paladin node. T7 passes on (a) bank-node intruders refused, (b) BI's node RPC reachable only by BI's backend, (c) a mint around the hook detected by reconciliation; an identity on BI's node is inside BI's trust boundary (§11.3, RR-05).
10. RR-22 records that, until the end state, a shared-cluster administrator reaches every Organization's node RPC; accepted for the synthetic-data sandbox only.

The driving developer's approval rests on a review of this draft, in particular document control, validation gates, the risk register and the editorial reconciliations. It is not an independent audit of every ADR, research branch, source file or Paladin test result.

Known limits of this draft: research findings on the unmerged `research/*` branches were used through their ticket summaries and ADRs, not re-read in full; the contract interfaces (function signatures, storage layout) are deliberately not specified here and belong to the build.
