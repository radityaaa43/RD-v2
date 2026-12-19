# Traceability matrix (spec §11, §12)

One row for every criterion of spec §11: the items of §11.3 and §11.4, the functional criteria of §11.5 and the Gate C items
of §11.6. Branch `fix/71-final-g3-frontend-validation`, 2026-12-19. The result rules are those of spec §11.7.

## How a row is judged

- **Result** is exactly one of `PASSED`, `NOT_TESTED` or `INCONCLUSIVE`. No row is `FAILED` today. Only `PASSED` counts as
  passed (§11.7). Nothing untested is `PASSED`.
- **`PASSED`** cites a test (file and test name) and its evidence.
  - At S1 and S2, a green test in the CI suite is enough. "CI suite" means `pnpm test` (S1, `apps/*/test`, `packages`) or
    `forge test` (S2, `contracts/test`) on this branch. These rows rest on a green suite at the branch head.
  - At S3 and S4, the run must be recorded in `docs/validation/`. A test that exists without a recorded run is not enough.
  - A recorded S4 run stands in for S3: it runs the same Paladin baseline, with four Organizations.
  - A criterion that names several seams is `PASSED` only when every named seam is covered this way.
- **`INCONCLUSIVE`**: a test exists at the criterion's seam, but the evidence is insufficient. Usually the S3 or S4 test has no
  recorded run, or only part of the criterion is proven.
- **`NOT_TESTED`**: no test at the criterion's seam has run, or none exists.
- Tests are found by the criterion's ID in the test source. Paths start at the repository root. Evidence paths start at
  `docs/validation/`.
- Records behind this matrix: [multi-org-e2e.md](multi-org-e2e.md) (S4, #111), [s4-deployment.md](s4-deployment.md) (S4,
  #108), [platform-checks.md](platform-checks.md) (S3, #109), [t24-per-atom-identities.md](t24-per-atom-identities.md) (S3)
  and [t26-bi-outage.md](t26-bi-outage.md) (S3).

## §11.3 Platform feasibility and security items

| Item | Result | Reason | Test | Evidence |
|---|---|---|---|---|
| T1 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T2 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T3 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T4 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T5 | `INCONCLUSIVE` | S1 and S2 tests are green; the Noto revert needs S3, and the S3 test has no recorded run | `contracts/test/RdCoreHookTransfer.t.sol` `test_anIneligibleRecipientOrSenderIsRefused`; `apps/backend/test/rd-transfer.test.ts` "refuses a transfer the RD hook refuses … (AC-04.1, T5)"; `apps/backend/s3/rd-transfer.test.ts` "the RD hook refuses a transfer to an ineligible Wallet …" | CI suite (S1, S2); S3: no recorded run |
| T6 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T7 (a) | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T7 (b) | `INCONCLUSIVE` | Recorded exception: the host (its address on the `kind` network) keeps RPC access to every node, and each namespace's Paladin operator reaches its own node, against §3.3 "opens node RPC to that backend only". §11.7 has no `PASSED` with an exception, and an authorization item cannot be excepted by risk acceptance. | `apps/backend/s4/isolation.test.ts` "T7 (b): a Paladin node's RPC is reachable only by its own Organization's backend" | [s4-deployment.md](s4-deployment.md); `evidence/108/T7b-<org>.json`, `evidence/108/node-peers-<org>.json` |
| T7 (c) | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/test/reconciliation.test.ts` "detects a mint on Noto that bypassed the hook … (T7 c)"; `apps/backend/s3/reconciliation.test.ts` "a mint on Noto that bypasses the hook is detected by reconciliation … (T7 c)" | CI suite (S1); S3: no recorded run |
| T8 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T9 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T10-A | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T11-A | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T12-A | `PASSED` | the S4 run of T12-B finds the change from the ERC-1967 slot and code hash, with no `Upgraded` event for the new address | `apps/backend/s4/integrity.test.ts` "a Noto upgrade through the hook group is seen by BI and all three banks from the slot and bytecode hash …"; `apps/backend/test/integrity.test.ts` "detects a changed ERC-1967 implementation slot although no Upgraded event was seen (T12-A)" | [multi-org-e2e.md](multi-org-e2e.md) (T12-B); `evidence/111/111-t12b.json`; CI suite (S1) |
| T13-A | `INCONCLUSIVE` | S1 and S2 tests are green; the S3 test has no recorded run | `apps/backend/s3/redemption.test.ts` "Bank BRI burn-locks its own RD and delegates it to bi.rd.redemption …"; `apps/backend/test/rd-redemption.test.ts` "burns first and credits the Giro Account second …"; `contracts/test/RdCoreHookRedemption.t.sol` | CI suite (S1, S2); S3: no recorded run |
| T14-A | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/s3/issuance.test.ts` "a mint and a void racing on one Conversion Reference: exactly one lands … (T14-A …)"; `apps/backend/test/rd-issuance-recovery.test.ts` "settles as ISSUED when the mint lands before the void … (T14-A)" | CI suite (S1); S3: no recorded run |
| T15 | `INCONCLUSIVE` | The non-party part passes at S4. The receiving bank's own check before it delegates is green at S1; its S3 test has no recorded run. | `apps/backend/s4/primary-award.test.ts`, `apps/backend/s4/secondary.test.ts`; `apps/backend/test/primary-award.test.ts` "the bank delegates only after verifying the atom (AC-07.2, T15)"; `apps/backend/s3/lock-lifecycle.test.ts` "lock → prepareUnlock → delegateLock → spendLock settles both legs …" | [multi-org-e2e.md](multi-org-e2e.md) (T15, non-party part); CI suite (S1) |
| T16-A | `INCONCLUSIVE` | The delegated-leg cancellation and the other leg's recovery pass at S4 (T16-B). T16-A counts as `PASSED` only when T16-A-U also passes (§11.3). | `apps/backend/s4/primary-award.test.ts` "T16-B: with only BI's leg delegated …"; `apps/backend/s3/lock-lifecycle.test.ts` "with one leg delegated, cancellation releases it …" | [multi-org-e2e.md](multi-org-e2e.md) (T16-B); `evidence/111/111-primary-award.json` (`t16b`) |
| T16-A-U, BI online part | `INCONCLUSIVE` | S2 tests are green; the S3 test has no recorded run | `contracts/test/RdCoreHookLock.t.sol` `test_theOwnerRecoversAPreparedUndelegatedLock`; `contracts/test/DfabiCoreHookLock.t.sol` `test_theOwnerRecoversAnUndelegatedLockUnderFreezePauseAndIneligibility`; `apps/backend/s3/lock-lifecycle.test.ts` | CI suite (S2); S3: no recorded run |
| T16-A-U, BI-down part | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| T17-A | `PASSED` | recorded S3 run (RR-15) | `apps/backend/s3/bi-outage.test.ts` "T17-A: a lease guard revert reached by PenteExternalCall …"; `contracts/test/*HookLease.t.sol` | [t26-bi-outage.md](t26-bi-outage.md) |
| T18-A | `INCONCLUSIVE` | S1 tests are green; the S3 test has no recorded run | `apps/backend/s3/coupon-event.test.ts` "reconstructs ownership at a past block by replaying canonical Noto history …"; `apps/backend/test/record-snapshot.test.ts`; `apps/backend/test/coupon-event.test.ts` "holds a snapshot whose hook mirror disagrees with the replayed ledger …" | CI suite (S1); S3: no recorded run |
| T19-A | `INCONCLUSIVE` | S2 test is green; a Noto failure on Besu needs S3, and the S3 test has no recorded run | `contracts/test/RdCoreHookCoupon.t.sol` `test_aFailedTransitionRevertsTheConsumptionOfTheAuthorization`; `apps/backend/s3/primary-award.test.ts` | CI suite (S2); S3: no recorded run |
| T24, per-atom identities | `PASSED` | recorded S3 run | `apps/backend/s3/lock-lifecycle.test.ts` | [t24-per-atom-identities.md](t24-per-atom-identities.md); `evidence/108/t24-lock-lifecycle.json` |
| T24, Besu account permissioning | `NOT_TESTED` | deferred to cluster migration (#124) | — | [t24-per-atom-identities.md](t24-per-atom-identities.md) |
| T25-A | `PASSED` | recorded S4 run | `apps/backend/s4/secondary.test.ts` "a DvP agreed bank to bank settles both legs in one atom …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-secondary.json` (`besuObserver`) |
| T26-A | `PASSED` | recorded S3 run with a *node stop* (RR-15) | `apps/backend/s3/bi-outage.test.ts` "T26-A and T26-B (S3 path): a node stop while an atom executes and a transfer is queued …"; `contracts/test/LeaseGuard.t.sol` | [t26-bi-outage.md](t26-bi-outage.md) |
| T27-A | `PASSED` | the S4 run of T27-B shows one outcome on Besu | `apps/backend/s4/secondary.test.ts` "T27-B: the seller executes and the buyer cancels one atom near-simultaneously …"; `apps/backend/s3/lock-lifecycle.test.ts` "near-simultaneous execute and cancel give exactly one outcome on Besu (T27-A)" | [multi-org-e2e.md](multi-org-e2e.md) (T27-B); `evidence/111/111-secondary.json` (`t27b`) |
| T32-A | `INCONCLUSIVE` | the S3 test has no recorded run | `apps/backend/s3/lock-lifecycle.test.ts` "RPC traces of deployment, the lock lifecycle and cancellation show no ptx_prepareTransaction …" | S3: no recorded run |
| T33 | `PASSED` | recorded S3 run: #1423 ruled out on the baseline | `apps/backend/s3/upstream-defects.test.ts` | [platform-checks.md](platform-checks.md); `evidence/109/T33.json` |
| T34-A | `PASSED` | recorded S3 run: #1394 ruled out on the baseline | `apps/backend/s3/upstream-defects.test.ts` | [platform-checks.md](platform-checks.md); `evidence/109/T34-A.json` |
| T35 | `PASSED` | recorded S3 run on the devnet; the §3.6 shared-network address stays `[PROVISIONAL: T35]` | `apps/backend/s3/provenance.test.ts` | [platform-checks.md](platform-checks.md); `evidence/109/T35.json` |
| T38 *(optional)* | `NOT_TESTED` | optional and non-blocking; not run | — | — |

## §11.4 Gate B: implementation acceptance

| Item | Result | Reason | Test | Evidence |
|---|---|---|---|---|
| T10-B | `NOT_TESTED` | Needs a peer that returns a conflicting receipt. That run belongs to #110, which is blocked on an upstream Paladin advisory. | — | — |
| T11-B | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/test/asset-instances.test.ts` "the deployment gate (T11-B)"; `apps/backend/s3/deployment.test.ts` "the deployment gate refuses any deployment into the activated hook group through the backend (T11-B)" | CI suite (S1); S3: no recorded run |
| T12-B | `PASSED` | recorded S4 run | `apps/backend/s4/integrity.test.ts` "a Noto upgrade through the hook group is seen by BI and all three banks …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-t12b.json` |
| T13-B | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/s3/redemption.test.ts` "a final burn whose mirror callback failed is credited once …"; `apps/backend/test/rd-redemption.test.ts` "credits a final burn whose mirror callback failed exactly once …" | CI suite (S1); S3: no recorded run |
| T14-B | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/s3/issuance.test.ts` "void-before-compensate: the void lands in the hook …"; `apps/backend/test/rd-issuance-recovery.test.ts` "voids before it compensates …" | CI suite (S1); S3: no recorded run |
| T16-B | `PASSED` | recorded S4 run | `apps/backend/s4/primary-award.test.ts` "T16-B: with only BI's leg delegated, Bank BRI's Operator cancels …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-primary-award.json` (`t16b`) |
| T17-B | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/s3/secondary-fop.test.ts` "T17-B: past the Series tradingCutoff …"; `apps/backend/test/secondary-fop.test.ts` "T17-B, T20 (FoP part) …" | CI suite (S1); S3: no recorded run |
| T18-B | `NOT_TESTED` | no S4 run: the Record Date Checkpoint comes from the clock, and a coupon cycle at S4 would cross a WIB midnight | `apps/backend/s3/coupon-event.test.ts` (S3 only) | [multi-org-e2e.md](multi-org-e2e.md) (Not tested here) |
| T19-B | `NOT_TESTED` | S3 criterion; no S3 test cites it. S1 and S2 tests are green. | `apps/backend/test/coupon-event.test.ts` "retries a failed payment under a new Settlement Attempt without re-minting …"; `contracts/test/RdCoreHookCoupon.t.sol` `test_aFailedTransitionRevertsTheConsumptionOfTheAuthorization` | CI suite (S1, S2) |
| T20 | `INCONCLUSIVE` | S1 tests are green; the S3 tests have no recorded run | `apps/backend/s3/secondary-dvp.test.ts` "T20 (atom part) …"; `apps/backend/s3/secondary-fop.test.ts` "T20 (FoP part) …"; `apps/backend/test/secondary-dvp.test.ts` "T20 / AC-09.3 …" | CI suite (S1); S3: no recorded run |
| T21 | `PASSED` | recorded S4 run | `apps/backend/s4/redemption.test.ts` "T21: from Maturity each holder is paid by one atom on its own node …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-redemption.json` (`t21`) |
| T22 | `PASSED` | recorded S4 run | `apps/backend/s4/redemption.test.ts` "T22: Bank BRI redeems before Maturity …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-redemption.json` (`t22`) |
| T23 | `PASSED` | S2 test is green | `contracts/test/SettlementDeadlineGuard.t.sol` `test_T23_redemptionIsRefusedBeforeTheMaturityDate` | CI suite (S2) |
| T25-B | `PASSED` | recorded S4 run | `apps/backend/s4/primary-award.test.ts`, `apps/backend/s4/secondary.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); `besuObserver` in `evidence/111/111-primary-award.json` and `111-secondary.json` |
| T26-B | `PASSED` | recorded S4 and S3 runs; the held new operation at S1 | `apps/backend/s4/recovery.test.ts` "T26-B (S4 path) …"; `apps/backend/s3/bi-outage.test.ts`; `apps/backend/test/startup-barrier.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); [t26-bi-outage.md](t26-bi-outage.md); `evidence/111/111-recovery.json` (`t26b`) |
| T27-B | `PASSED` | recorded S4 run, after a fix | `apps/backend/s4/secondary.test.ts` "T27-B: the seller executes and the buyer cancels one atom near-simultaneously …"; `apps/backend/test/secondary-dvp.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-secondary.json` (`t27b`) |
| T28 | `PASSED` | S1 test is green; recorded S4 run | `apps/backend/test/recovery.test.ts` "holds a timed-out write as UNKNOWN, asks the node instead of resending … (T28)"; `apps/backend/s4/recovery.test.ts` "T28 (S4 path) …" | CI suite (S1); `evidence/111/111-recovery.json` (`t28`) |
| T29 | `INCONCLUSIVE` | The database part passes at S4. The Pente mirror out of sync with Noto is not forced at S4, and its S3 test has no recorded run. | `apps/backend/s4/recovery.test.ts` "T29 (S4 database part) …"; `apps/backend/s3/redemption.test.ts` "after a restart with the database, the mirror and Noto out of sync …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-recovery.json` (`t29`) |
| T30 | `PASSED` | S1 test is green | `apps/backend/test/mock-rtgs.test.ts` "books a debit keyed by the Conversion Reference and answers its confirmation; a retry answers the same one (T30)" | CI suite (S1) |
| T31 | `INCONCLUSIVE` | S2 tests of the hook cases are green; the S3 cases have no recorded run | `contracts/test/RdCoreHookSecurity.t.sol`, `contracts/test/DfabiCoreHookSecurity.t.sol`, `contracts/test/RdCoreHookPolicy.t.sol`; `apps/backend/s3/rd-policy.test.ts` "every other BI Signing Identity is refused a policy change on the hook (T31 subset)"; `apps/backend/s3/sbn-series.test.ts` | CI suite (S2); S3: no recorded run |
| T32-B | `INCONCLUSIVE` | Not an RPC trace of every use case. The evidence is an empty `ptx_queryPreparedTransactions` on each node, plus a static check (no `prepareTransaction` call in `apps/backend/src`). `queryTransactions` is capped at 1000. | `apps/backend/s4/operations.test.ts` "T32-B: no prepare-only transaction on any Paladin node" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-t32b-<org>.json` |
| T34-B | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/test/mirror-correction.test.ts`; `apps/backend/s3/redemption.test.ts` (`MirrorCorrected` attributed to the hook) | CI suite (S1); S3: no recorded run |
| B-COMP | `INCONCLUSIVE` | S2 tests are green; the S3 test has no recorded result | `contracts/test/SettlementDeadlineGuard.t.sol` `test_B_COMP_everyAtomOfACompromisedInstanceIsRefused`; `contracts/test/RestrictedAtom.t.sol` `test_B_COMP_aPendingAtomOfACompromisedInstanceCannotExecuteButCancels`; `apps/backend/s3/integrity.test.ts` "the public settlement guard refuses the pending atom of the COMPROMISED instance …" | CI suite (S2); S3: no recorded result |

## §11.5 Functional acceptance criteria

| Item | Result | Reason | Test | Evidence |
|---|---|---|---|---|
| AC-01.1 | `PASSED` | S1 tests are green | `apps/backend/test/session.test.ts` "stores passwords only as Argon2id hashes", "signs a seeded User in with a secure, HTTP-only, same-site session cookie", "refuses a write without the CSRF token of the session" | CI suite (S1) |
| AC-01.2 | `PASSED` | S1 tests are green | `apps/backend/test/instructions.test.ts` "never lets a User approve its own submission, even holding both roles"; `apps/backend/test/users.test.ts` "refuses a User Administrator changing its own roles"; `apps/backend/test/access.test.ts` "Bank Viewer/Auditor" | CI suite (S1) |
| AC-01.3 | `PASSED` | S1 tests are green; the key-manager part is also shown at S3 (T24) | `apps/backend/test/instructions.test.ts` "lets a checker approve, and the backend resolves `from` through the operation and Wallet", "refuses a Signing Identity next to the instruction"; `apps/backend/test/config.test.ts` "refuses a Business Message signing key that is a ledger Signing Identity" | CI suite (S1); [t24-per-atom-identities.md](t24-per-atom-identities.md) |
| AC-01.4 | `PASSED` | S1 tests are green | `apps/backend/test/config.test.ts` "accepts a bank with one RD Settlement Wallet, one DFABI Holding Wallet and further function Wallets", "refuses a bank with two RD Settlement Wallets" | CI suite (S1) |
| AC-02.1 | `PASSED` | S1 tests are green | `apps/backend/test/products.test.ts` "creates an SRBI Product … and deploys or pins nothing", "refuses a Contract Module version that is not approved", "refuses an approved Contract Module that is not compatible with the preset" | CI suite (S1) |
| AC-02.2 | `PASSED` | S1 tests are green | `apps/backend/test/series.test.ts` "SBN Series and the Issuer Representative (AC-02.2)"; `apps/backend/test/asset-instances.test.ts` "needs a BI Approver other than the maker" | CI suite (S1) |
| AC-02.3 | `PASSED` | S1 tests are green | `apps/backend/test/bdt.test.ts`; `apps/backend/test/series.test.ts` | CI suite (S1) |
| AC-02.4 | `INCONCLUSIVE` | S3 criterion; S1 tests are green; the S3 tests have no recorded run | `apps/backend/s3/deployment.test.ts` "an abandoned deployment stays inactive and unregistered (AC-02.4)"; `apps/backend/test/asset-instances.test.ts` "an interrupted or abandoned deployment (AC-02.4)" | CI suite (S1); S3: no recorded run |
| AC-02.5 | `INCONCLUSIVE` | the S3 test has no recorded run; no S2 test cites it | `apps/backend/s3/deployment.test.ts` "activation and the registry DEPLOYED → ACTIVE change happened in one transition …" | S3: no recorded run |
| AC-02.6 | `PASSED` | recorded S4 run | `apps/backend/s4/rd.test.ts` "every bank's backend discovered RD from AssetRegistry on its own node … (AC-02.6)"; `apps/backend/s4/primary-award.test.ts` | [multi-org-e2e.md](multi-org-e2e.md) |
| AC-03.1 | `PASSED` | S1 test is green | `apps/backend/test/rd-issuance.test.ts` "answers the same requestId with the same Conversion Reference …" | CI suite (S1) |
| AC-03.2 | `INCONCLUSIVE` | the S3 test has no recorded run; no S2 test cites it. The S4 Issuance ran (`111-rd.json`), but reuse refusal is not shown there. | `apps/backend/s3/issuance.test.ts` "a Bank Operator requests, a Bank Approver approves …"; `apps/backend/s4/rd.test.ts` "RD Issuance to Bank BRI and Bank Mandiri …" | `evidence/111/111-rd.json` (`issuance`) |
| AC-03.3 | `INCONCLUSIVE` | S1 test is green; the S3 test has no recorded run | `apps/backend/test/rd-issuance-recovery.test.ts` "voids before it compensates …"; `apps/backend/s3/issuance.test.ts` "void-before-compensate …" | CI suite (S1); S3: no recorded run |
| AC-03.4 | `INCONCLUSIVE` | passes at S4 for conversions and the proceeds sweep; coupon funding is not run at S4 | `apps/backend/s4/rd.test.ts` "reconciliation after every RD use case finds T = S + I_p + R_p and no mismatch …"; `apps/backend/s4/primary-award.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-rd.json` (`reconciliation`) |
| AC-04.1 | `PASSED` | S2 tests are green | `contracts/test/RdCoreHookTransfer.t.sol` `test_anIneligibleRecipientOrSenderIsRefused`, `test_freezePauseAndMarketCloseRefuseATransfer`, `test_bisLimitsRefuseATransfer`, `test_anAmountThatIsNotWholeSenIsRefused` | CI suite (S2) |
| AC-04.2 | `PASSED` | S1 tests are green; recorded S4 run | `apps/backend/test/rd-transfer.test.ts` "refuses, before submission, what breaks Bank BRI's own counterparty and daily limits (AC-04.2)", "puts only a salted commitment in the public Noto data … (AC-04.2)"; `apps/backend/s4/rd.test.ts` | CI suite (S1); [multi-org-e2e.md](multi-org-e2e.md) |
| AC-05.1 | `INCONCLUSIVE` | The S4 happy path ran (one burn, one Giro credit). Retry and cancellation are not run at S4, and the S3 test has no recorded run. | `apps/backend/s4/rd.test.ts` "Bank Mandiri redeems RD …"; `apps/backend/s3/redemption.test.ts`; `apps/backend/test/rd-redemption.test.ts` | `evidence/111/111-rd.json` (`redemption`); CI suite (S1) |
| AC-06.1 | `PASSED` | S1 tests are green | `apps/backend/test/auctions.test.ts` "AC-06.1: the bidder is the Organization that signed the message …", "AC-06.1: a bid after the window has ended is refused" | CI suite (S1) |
| AC-06.2 | `PASSED` | S1 test is green; recorded S4 run | `apps/backend/test/auctions.test.ts` "AC-06.2: a bid made under the bank's maker-checker reaches Mock D-ETP …"; `apps/backend/s4/primary-award.test.ts` "each bid is seen only by BI and its bidder (AC-06.2) …" | CI suite (S1); [multi-org-e2e.md](multi-org-e2e.md) |
| AC-06.3 | `PASSED` | S1 test is green | `apps/backend/test/auctions.test.ts` "the Auction closes when its window ends … (AC-06.3)" | CI suite (S1) |
| AC-07.1 | `INCONCLUSIVE` | S2 test is green; the S3 test has no recorded run | `contracts/test/DfabiCoreHookMint.t.sol` `test_theMinterMintsTheAuthorizedAmountToTheCustodian`; `apps/backend/s3/primary-award.test.ts` "an SRBI Award settles as one atomic DvP …" | CI suite (S2); S3: no recorded run |
| AC-07.2 | `PASSED` | recorded S4 run | `apps/backend/s4/primary-award.test.ts` "each bid is seen only by BI and its bidder (AC-06.2); both Awards settle as separate DvPs …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-primary-award.json` |
| AC-07.3 | `PASSED` | recorded S4 run | `apps/backend/s4/primary-award.test.ts` "T16-B: …" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-primary-award.json` (`t16b`) |
| AC-08.1 | `PASSED` | S1 tests are green | `apps/backend/test/secondary-fop.test.ts` "AC-08.1: the seller creates the transfer only after a verified acceptance and before the FoP trade deadline" | CI suite (S1) |
| AC-09.1 | `PASSED` | S1 tests are green; recorded S4 run | `apps/backend/test/secondary-dvp.test.ts`, `apps/backend/test/secondary-fop.test.ts`; `apps/backend/s4/secondary.test.ts` | CI suite (S1); [multi-org-e2e.md](multi-org-e2e.md) |
| AC-09.2 | `PASSED` | S2 tests are green | `contracts/test/RestrictedAtom.t.sol` `test_AC_09_2_biExecutesASecondaryDvp`, `test_AC_09_2_biCannotCancelASecondaryDvp`, `test_AC_09_2_sellerAndBuyerCanEachCancel` | CI suite (S2) |
| AC-09.3 | `PASSED` | S2 tests are green; recorded S4 run of the deadline part | `contracts/test/RestrictedAtom.t.sol` `test_AC_09_3_theAtomExecutesUntilJustBeforeDEffective`; `contracts/test/SettlementDeadlineGuard.t.sol` `test_AC_09_3_aCumCouponTradeNeverSettlesAfterTheRecordDateCheckpoint`; `apps/backend/s4/secondary.test.ts` "AC-09.3 (S4 part) …" | CI suite (S2); [multi-org-e2e.md](multi-org-e2e.md) |
| AC-10.1 | `NOT_TESTED` | no S4 coupon run (see T18-B) | `apps/backend/s3/coupon-event.test.ts` (S3 only) | [multi-org-e2e.md](multi-org-e2e.md) (Not tested here) |
| AC-10.2 | `PASSED` | S1 tests are green | `apps/backend/test/entitlements.test.ts` | CI suite (S1) |
| AC-10.3 | `NOT_TESTED` | no S4 coupon run (see T18-B) | — | [multi-org-e2e.md](multi-org-e2e.md) (Not tested here) |
| AC-10.4 | `NOT_TESTED` | no S4 coupon run; the S3 test has no recorded run | `apps/backend/s3/coupon-event.test.ts` "tells each bank only its own Entitlement's calculation details …"; `apps/backend/test/coupon-event.test.ts` | CI suite (S1) |
| AC-11.1 | `PASSED` | S2 tests are green; recorded S4 run | `contracts/test/DfabiCoreHookRedemption.t.sol` `test_onlyTheHoldersOwnSigningIdentityBurnLocksItsHolding`; `contracts/test/DfabiCoreHookSecurity.t.sol` `test_noForcedBurnOrForcedLockOfABanksHolding`; `apps/backend/s4/redemption.test.ts` | CI suite (S2); [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-redemption.json` |
| AC-11.2 | `NOT_TESTED` | no S4 coupon run (see T18-B) | — | [multi-org-e2e.md](multi-org-e2e.md) (Not tested here) |
| AC-12.1 | `PASSED` | S1 and S2 tests are green; also recorded at S4 | `apps/backend/test/retirement.test.ts` "the conditions of a Retirement (AC-12.1)", "Retirement under maker-checker (AC-12.1)"; `contracts/test/SeriesLifecycle.t.sol` `test_retirementIsRefusedWhileTheMirrorHoldsSupply`, `test_aRetiredSeriesNeverReturnsToAnyStatus` | CI suite (S1, S2); [multi-org-e2e.md](multi-org-e2e.md) |
| AC-12.2 | `PASSED` | recorded S4 run; S2 test is green | `apps/backend/s4/primary-award.test.ts` "the proceeds of the distributed Tranche are swept …"; `contracts/test/RdCoreHookProceedsSweep.t.sol` `test_theTreasuryBurnsTheAuthorizedProceedsOnceAndTheEventAllocationStays` | [multi-org-e2e.md](multi-org-e2e.md); CI suite (S2) |
| AC-13.1 | `INCONCLUSIVE` | S2 tests are green; the S3 test has no recorded run | `contracts/test/DfabiCoreHookPolicy.t.sol` `test_everyPolicyChangeEmitsAnEventAndBumpsThePolicyVersion`; `contracts/test/RdCoreHookConversionPause.t.sol` `test_thePauseBlocksANewMintAndLiftingItAllowsItAgain`; `apps/backend/s3/rd-policy.test.ts` "the BI Policy Administrator changes policy without redeploy … (AC-13.1)" | CI suite (S2); S3: no recorded run |
| AC-13.2 | `PASSED` | S2 test is green | `contracts/test/DfabiCoreHookSecurity.t.sol` `test_noPolicyFunctionChangesTheLedgerScaleOrTheDenomination`; `apps/backend/test/rd-policy.test.ts` "RD hook policy functions (AC-13.2)" | CI suite (S1, S2) |
| AC-13.3 | `INCONCLUSIVE` | S2 tests are green; the S3 test has no recorded run | `contracts/test/DfabiCoreHookLock.t.sol` `test_aDelegatedLockReturnsToItsOwnerUnderFreezePauseIneligibilityAndCompromise`; `apps/backend/s3/lock-lifecycle.test.ts` "cancellation and the return of a lock to its owner succeed under freeze, pause, eligibility change …" | CI suite (S2); S3: no recorded run |
| AC-14.1 | `INCONCLUSIVE` | S1 tests are green. The S4 run records clean reconciliation runs only; the interval, restart and checkpoint triggers are not shown at S4. | `apps/backend/test/reconciliation.test.ts` "holds a difference as UNKNOWN while the canonical evidence of a landed mint is not yet indexed (AC-14.1)"; `apps/backend/s4/rd.test.ts` "reconciliation after every RD use case … (AC-03.4, AC-14.1)" | CI suite (S1); `evidence/111/111-rd.json` (`reconciliation`) |
| AC-14.2 | `PASSED` | S1 tests are green | `apps/backend/test/recovery-console.test.ts` "acts only within this Organization's authority …", "offers no route that writes a Settlement Attempt or an incident …" | CI suite (S1) |
| AC-14.3 | `INCONCLUSIVE` | S1 and S2 tests are green; the S3 test has no recorded run | `contracts/test/RdCoreHookMirrorCorrection.t.sol`, `contracts/test/DfabiCoreHookMirrorCorrection.t.sol`; `apps/backend/test/mirror-correction.test.ts` "corrects the mirror only under maker-checker, from the recovery identity, without changing Noto …"; `apps/backend/s3/redemption.test.ts` | CI suite (S1, S2); S3: no recorded run |
| AC-14.4 | `NOT_TESTED` | blocked on an upstream Paladin advisory | — | — |
| AC-15.1 | `PASSED` | S1 tests are green | `apps/backend/test/visibility.test.ts` "lets only the BI Supervisor read the notary view and the audit log …", "no end user reaches a node or a database (AC-15.1)"; `apps/backend/test/mirror-correction.test.ts` "serves per-owner figures only to the BI Supervisor and to the BI Approver on the pending item it decides (spec §8.4, AC-15.1)" | CI suite (S1) |
| AC-15.2 | `PASSED` | recorded S4 run; S1 test is green | `apps/backend/test/visibility.test.ts` "BI's backend and the banks' own business (AC-15.2 at S1)"; `apps/backend/s4/secondary.test.ts` | CI suite (S1); S4: [multi-org-e2e.md](multi-org-e2e.md) |
| AC-N01.1 | `PASSED` | recorded S4 run | `apps/backend/s4/primary-award.test.ts` "a new SRBI Product and Series deploy with no code change …" | [multi-org-e2e.md](multi-org-e2e.md) |
| AC-N02.1 | `PASSED` | recorded S4 run | `apps/backend/s4/operations.test.ts` "every document pinned on %s IPFS node is free of amounts the suite moved and of Wallet ids"; `apps/backend/s4/primary-award.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-ipfs-<org>.json` |
| AC-N03.1 | `PASSED` | recorded S4 run | `apps/backend/s4/deployment.test.ts`, `apps/backend/s4/outage.test.ts` | [s4-deployment.md](s4-deployment.md) |
| AC-N04.1 | `PASSED` | S1 test is green; recorded S4 run | `apps/backend/test/messages.test.ts`; `apps/backend/s4/peer-trust.test.ts` | CI suite (S1); [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-peer-trust.json` |
| AC-N04.2 | `INCONCLUSIVE` | Pending re-run after the Paladin log-level change. The last run found Wallet ids in the Paladin node logs. | `apps/backend/s4/operations.test.ts` "AC-N04.2: every Organization's operational logs are free of the forbidden items of §7.7" | [multi-org-e2e.md](multi-org-e2e.md); `evidence/111/111-logs-<org>.json`, `111-paladin-logs-<org>.json` |
| AC-N05.1 | `INCONCLUSIVE` | T16-B, T26-B, T27-B, T28 and T30 are `PASSED`; T29 is `INCONCLUSIVE` | see those rows | [multi-org-e2e.md](multi-org-e2e.md) |
| AC-N06.1 | `INCONCLUSIVE` | `PASSED` on the devnet (S3). At S4 the test compares only the four app image ids, with build attestation off; no §3.7 record is built for the S4 ledger contracts or the S4 RD instance. | `apps/backend/s3/provenance.test.ts`; `apps/backend/s4/operations.test.ts` "AC-N06.1, S4 part: every stack runs the images built from this checkout" | [platform-checks.md](platform-checks.md); `evidence/109/provenance.json`, `evidence/111/111-provenance-s4.json` |
| AC-N07.1, `sequencerManager` part | `PASSED` | recorded S4 run | `apps/backend/s4/deployment.test.ts` | [s4-deployment.md](s4-deployment.md) |
| AC-N07.1, node sizing part | `NOT_TESTED` | deferred to cluster migration (#124) | — | — |
| AC-PRIV | `INCONCLUSIVE` | Pending re-run after the Paladin log-level change: logs are part of AC-PRIV and AC-N04.2 found Wallet ids. Coupon is `NOT_TESTED`. | `apps/backend/s4/rd.test.ts`, `primary-award.test.ts`, `secondary.test.ts`, `redemption.test.ts` | [multi-org-e2e.md](multi-org-e2e.md); `perspectives` in `evidence/111/111-*.json` |
| AC-X.1 *(Extended)* | `NOT_TESTED` | reopening is out of scope and refused by the backend; the S3 criterion has no test | `contracts/test/DfabiCoreHookMint.t.sol` `test_theFirstTrancheFixesTheCumulativeCap` (S2, related) | — |
| AC-X.2 *(Extended)* | `NOT_TESTED` | non-competitive bids are not built | — | — |
| AC-X.3 *(Extended)* | `NOT_TESTED` | application earmarks are not built | — | — |

## §11.6 Gate C: performance characterization (non-blocking)

| Item | Result | Reason | Test | Evidence |
|---|---|---|---|---|
| T36 | `NOT_TESTED` | S5 not run; non-blocking | — | — |
| T37 | `NOT_TESTED` | S5 not run; non-blocking | — | — |

## Gate status

- **Gate B (§11.7)** is not complete. It needs every Core criterion of §11.5, every criterion of §11.4 and every mandatory
  item of §11.3 to be `PASSED`. The rows above that are `NOT_TESTED` or `INCONCLUSIVE` are open.
- **RR-15** (T26-A and T17-A) is `PASSED`.
- **Deferred to cluster migration** (§11.7, ADR-0022): T24 Besu account permissioning and AC-N07.1 node sizing.
- **#111 repeatability, "leaves no outstanding test lock or balance"**: partial. Locks clear; balances stay with the banks.
  Pending the S4 cleanup fix (each run undoes its own holdings). See [multi-org-e2e.md](multi-org-e2e.md) (Repeatability).
