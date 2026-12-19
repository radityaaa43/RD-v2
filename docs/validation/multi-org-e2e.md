# Multi-Organization end-to-end suite (S4)

Results of issue #111 (spec §11.1, §11.2, §11.4, §11.5), recorded under the result rules of spec §11.7. The matrix of every
§11 criterion is [traceability.md](traceability.md).

- **Where:** the local four-Organization deployment (`infra/s4`, ADR-0022) in the kind cluster `rd-v2-devnet`. BI, Bank BRI,
  Bank Mandiri and Bank BCA each run their stack in their own namespace, next to their own Besu, Paladin and IPFS node, on
  official Paladin v1.0.1-rc.2.
- **When:** 2026-12-18/19 (UTC). Final run: 2026-12-19 on the integration tip `2c16fc0`, after a reset of the synthetic S4
  state and fresh ledger contracts ([final-verification.md](final-verification.md)). Every file passed.
- **How to re-run:** `pnpm s4:up`, then `pnpm s4:smoke` under the exclusive devnet lock. The suite is `apps/backend/s4/`:
  `rd`, `primary-award`, `secondary`, `integrity`, `redemption`, `recovery`, `peer-trust`, then `operations`, which reads what the others
  left on every node. Fresh evidence goes to `apps/backend/s4/evidence/`; the evidence of the final run is in `evidence/111/`.
- **How it runs:** every use case is driven through each Organization's deployed frontend as its seeded Users, under
  maker-checker. Each bank uses its own stack and node, and Bank BCA is the non-party bank of every scenario. The test reads
  each node and database (the five perspectives). It also makes these faults:
  - a Business Message route cut with NetworkPolicy;
  - a backend killed, or scaled to zero;
  - a projection deleted from an application database;
  - a test Series' dates or freeze window moved in AssetRegistry by BI's registrar, from BI's node, as at S3.

  The test also writes directly to application databases:
  - `apps/backend/s4/setup.ts` disables the triggers of `calendar_version` and rewrites version 1's `effectiveDate` in all
    four databases, then enables the triggers again.
  - `apps/backend/s4/faults.ts` updates `outbox_message` when it restores a cut route, so the held messages are due at once.
  - `apps/backend/s4/redemption.test.ts` updates `redemption_event.maturity_date` in BI's database when it moves a test
    Series' Maturity in AssetRegistry.

  The data is synthetic and named after the run. RD is one Asset Instance per AssetRegistry: the first run deploys it and later
  runs reuse it. On a devnet with fewer than four Organizations (CI runs two), each file skips with a message.

## Results

Each file is in `apps/backend/s4/`; each evidence file is `evidence/111/<name>.json`.

### §11.4 S4 criteria

| ID | Result | Finding | Where |
|---|---|---|---|
| T10-B | `NOT_TESTED` | Needs a peer that returns a conflicting receipt. That run belongs to #110, which is blocked on an upstream Paladin advisory. | |
| T12-B | `PASSED` (local) | A contract in the active hook group points the Noto proxy at a third address, with no `Upgraded` event for that address. BI's notices are held with NetworkPolicy, so each backend must find the change itself. All four backends record `source: integrity-check` from the ERC-1967 slot and code hash, read through their own Besu node. BI marks the instance `COMPROMISED` and notifies every bank. A bank then refuses a new trade with `instance-compromised`. | `integrity`; `111-t12b` |
| T16-B | `PASSED` (local) | BI's messages to Bank BRI are held, so BI has created the atom and delegated its own DFABI leg while Bank BRI has not delegated. Bank BRI's Operator cancels. The atom ends `CANCELLED`, and each Recovery Engine returns its own lock: BI's DFABI, Bank BRI's RD. Bank BRI's RD balance is restored. The unsold inventory is burned under maker-checker, and supply is 0 on BI, Bank Mandiri and Bank BCA. | `primary-award`; `111-primary-award` (`t16b`) |
| T18-B | `NOT_TESTED` | See "Not tested here". | |
| T21 | `PASSED` (local) | From Maturity, Bank BRI and Bank Mandiri are each paid by one atom on their own node (6 transactions; the atoms are final in blocks 7897 and 7898). Each holding of Rp10 tn burns, each bank's RD arrives, and BI records each authorization `CONSUMED`. The Redemption Event ends `SETTLED`, and `bi.rd.treasury` pays out exactly what the event funded. Bank BCA's node holds none of the states, and its Besu observer finds no leak in 6 transactions. | `redemption`; `111-redemption` (`t21`) |
| T22 | `PASSED` (local) | Bank BRI redeems before Maturity: the atom is `DELEGATED` but cannot execute (`NotMatured`). Past D_redemption (30 min), each Recovery Engine returns its own lock through the atom. The Redemption goes `RECOVERY_PENDING` then `OPEN`, the authorization is `RELEASED`, and nothing moved. The same Redemption then settles at Maturity in attempt 2 (T21). | `redemption`; `111-redemption` (`t22`) |
| T25-B | `PASSED` (local) | Bank BCA's Besu node observes the Primary Award (15 transactions) and the secondary DvP. No holder address, Wallet id, amount text or 32-byte amount word appears in calldata, receipts, events or metadata. | `primary-award`, `secondary`; `besuObserver` in their evidence |
| T26-B | `PASSED` (local, S4 path) | BI's backend pod is killed with an RD Issuance and an RD Redemption queued. The new pod walks `RECONCILIATION_PENDING`, `EVENT_CATCH_UP`, `STATE_RECONCILIATION`, `READY` (read from `startup_barrier_transition`). Each conversion then applies once: exact balance changes on each bank's node, and one Mock RTGS movement each. | `recovery`; `111-recovery` (`t26b`) |
| T27-B | `PASSED` (local), after a fix | Bank Mandiri's backend executes once its node shows Bank BRI's delegation; Bank BRI's Operator cancels the moment it has delegated. Besu has one outcome, and both backends record it (`CANCELLED`/`CANCELLED`). The first run was `FAILED`: the seller's step read DELEGATING, then wrote DELEGATED over the CANCELLING its inbox had just applied, and executed an atom already cancelled. Fixed in `secondary-trades.ts` `advance()`, which now guards like the Primary Award's, with a unit test in `test/secondary-dvp.test.ts`. | `secondary`; `111-secondary` (`t27b`) |
| T28 | `PASSED` (local, S4 path) | Bank BRI's backend pod is killed once its RD transfer is on its node and its attempt is still `PENDING`. After the restart, the node holds one transaction under one idempotency key, and the transfer settles once from canonical state. | `recovery`; `111-recovery` (`t28`) |
| T29 | `INCONCLUSIVE` | The database part passes at S4. BI's backend is scaled to zero, and its RD Noto event projection and checkpoint are deleted. On restart the projection rebuilds to the same 15 events, the barrier reaches `READY`, and no Mock RTGS movement is added. The Pente mirror out of sync with Noto needs a failed hook callback. Its S3 test (`s3/redemption.test.ts`, #105) passes in the recorded final S3 run, but T29's seam is S4, and it is not forced on the shared RD instance here. | `recovery`; `111-recovery` (`t29`) |
| T32-B | `INCONCLUSIVE` | The evidence is not an RPC trace of every use case. After every use case, including cancellation, retry, recovery, restart and deployment, `ptx_queryPreparedTransactions` is empty on all four Paladin nodes. A static check backs it: `apps/backend/src` has no `prepareTransaction` call. `queryTransactions` is capped at 1000, so BI's count (1000+) is not complete; the other nodes ran 388, 258 and 1 transactions. Paladin does not log incoming RPC at `info`. | `operations`; `111-t32b-<org>` |

### #111 criteria

| ID | Result | Finding | Where |
|---|---|---|---|
| T25-A | `PASSED` (local) | As T25-B, for the secondary DvP: no amount, holder or Wallet id in public calldata, events or transaction metadata seen from Bank BCA's node. | `secondary` (`dvp`) |
| T15, non-party part | `PASSED` (local) | Bank BCA's node holds no state, and its supply view is empty, for a Primary Award and for each secondary trade. The DvP legs move both ways (DFABI to the buyer, RD to the seller). Its backend's API and inbox hold none of the references. The other party bank also holds none of a stranger's states made in the range. | `primary-award`, `secondary` |
| AC-PRIV | `INCONCLUSIVE`: every checked use case is clean; Coupon `NOT_TESTED` | Five perspectives: sending bank, receiving bank, BI as notary, non-party bank, Besu observer. Checked: RD Issuance, transfer and Redemption; Primary Award; secondary FoP and DvP; Maturity Redemption. No finding in calldata, events, metadata, Noto state, Pente access, application API, logs, Business Messages or IPFS. The logs are clean since the Paladin nodes run at `log.level: warn` (AC-N04.2). The Coupon use case is not run at S4. | each file; `perspectives` in the evidence |

### Functional criteria

| ID | Result | Finding |
|---|---|---|
| AC-02.6 | `PASSED` (local) | Every bank's backend discovers each Asset Instance from AssetRegistry through its own node: RD and every new Series. |
| AC-03.4 | `PASSED` (local) for conversions and the proceeds sweep; coupon funding `NOT_TESTED` | Each reconciliation run has `T = S + I_p + R_p`, no finding and no failure (`rd`, `primary-award`). |
| AC-04.2 | `PASSED` (local) | Over the counterparty limit: 409 `counterparty-limit-exceeded`. Recipient BI: 409. Nothing was submitted. |
| AC-06.2 | `PASSED` (local) | BI sees both bids. Each bank sees only its own bid and Instruction. Bank BCA sees no Auction. |
| AC-07.2 | `PASSED` (local) | Each Award settles as its own DvP atom (guard `PRIMARY`), each bank on its own node, with the full status history at BI and at the bank. |
| AC-07.3 | `PASSED` (local) | T16-B, with the inventory burn and the mint authorization amount. |
| AC-09.1 | `PASSED` (local) | Both banks hold the same commitment and Settlement Amount before acceptance. BI's backend received no `trade.*` message. |
| AC-09.3 | `PASSED` (local, S4 part) | A freeze window holds a delegated atom past its 3-minute deadline. `eth_call execute()` from each of its three executors then reverts `DeadlinePassed()`. Past the grace period, both banks go `RECOVERY_PENDING` then `CANCELLED`, and nothing moved. The cum-coupon part is S2. |
| AC-10.1, AC-10.3, AC-11.2 | `NOT_TESTED` | See "Not tested here". |
| AC-11.1 | `PASSED` (local) | The Redemption Event under maker-checker takes the snapshot at one checkpoint block (Bank BRI and Bank Mandiri, Rp10 tn each). It debits `bi.monetary-operations` once and funds `bi.rd.treasury` once with Rp20 tn. Trading closes on every bank (`TRADING_CLOSED`). |
| AC-12.1 | `PASSED` (local) | Retirement of the redemption file's Series. The Tranche's proceeds are swept first, then the next clean reconciliation run is awaited. Under maker-checker every condition is met, the Series retires, every bank discovers `RETIRED`, and it never comes back. |
| AC-12.2 | `PASSED` (local) | The sweep of the Tranche is the sum of its settlement amounts, debited from `bi.rd.treasury` and credited once to `bi.monetary-operations`. |
| AC-15.2 | `PASSED` (local) | No `trade.*` row in BI's inbox. BI's backend cannot reach a bank's database: each database refuses every other Organization's backend (the T7 (b) checks of #108, `s4-deployment.md`). |
| AC-N01.1 | `PASSED` (local) | Each run creates a new SRBI Product, then deploys and settles its Series, with no code change. |
| AC-N02.1 | `PASSED` (local) | Every bank verifies the Terms Manifest. The BDT, fetched from each Organization's own IPFS node, validates. No pin on any node holds an amount the suite moved or a Wallet id. The only match was `1000000000`, the published SRBI Denomination, which is excluded. |
| AC-N03.1 | `PASSED` (local) | #108 (`s4-deployment.md`); its tests stay in this suite. |
| AC-N04.1 | `PASSED` (local) | Bank BRI revokes Bank BCA's signing key: 401, while the certificate is still admitted. It then revokes the certificate: the TLS handshake is refused (`ECONNRESET`). BI is unaffected. Bank BCA then rotates both at every peer, with no shared CA (each certificate is self-signed). The new key gets past the signature check (400), the old key gets 401, and the old certificate is refused. Every reload and change is audited (`reload-peers`, `revoke-peer-*`, `pin-peer-certificate`, `add-peer-signing-key`). The deployment is restored afterwards. |
| AC-N04.2 | `PASSED` (local) | Final run, with the Paladin nodes at `log.level: warn`. Every backend, frontend and BI mock log holds no suite amount, Wallet id, credential or raw RPC payload. No Paladin node log holds an amount or a plaintext Wallet mapping. An earlier run at `log.level: info` failed: the Paladin nodes logged plaintext Wallet ids and key mappings. At start, each Paladin node writes one line about its own database connection. No use case writes it, so it is out of this criterion's scope; [final-verification.md](final-verification.md) records it, not quoted. |
| AC-N05.1 | `INCONCLUSIVE` | T16-B, T26-B, T27-B and T28 pass at S4. T29 is `INCONCLUSIVE`: its mirror part is shown at S3 only. T30 is S1. |
| AC-N06.1 | `INCONCLUSIVE` at S4 | Every namespace runs the backend and frontend images (and at BI the Mock RTGS and Mock D-ETP images) that this checkout builds. Each image is tagged by content. That is the only S4 check: it compares the four app image ids, with build attestation off (the attestation's build time gave the same source a new tag on every build). No §3.7 record (contract, deployment, proxy, asset binding) is built for the S4 ledger contracts or the S4 RD instance. The record is `PASSED` on the devnet (`platform-checks.md`). |
| AC-N07.1 | `sequencerManager` part `PASSED` (local, #108); sizing part `NOT_TESTED`, deferred to #124 | |

### Repeatability

`pnpm s4:smoke` runs the whole suite, with `operations` last. The data is synthetic, and each run names its business data after
itself. After the run, every settlement attempt on every Organization is final and no lock it made is still active on its
owner's node (`111-locks-<org>`). Each file that moves RD (`rd`, `primary-award`, `secondary`, `redemption`, `recovery`)
redeems every bank's whole RD balance at its end: after the final run, Bank BRI, Bank Mandiri and Bank BCA each hold RD 0.
Holdings of each run's test Series stay with the banks as ordinary positions: undoing them needs that Series' maturity
Redemption. The redemption file's Series is redeemed in full and retired.

The #111 criterion "leaves no outstanding test lock or balance" is partial: locks and RD clear, but DFABI positions of the
test Series stay with the banks.

## Not tested here

- **T10-B** (`NOT_TESTED`): needs a peer that returns a conflicting receipt. That run belongs to #110, which is blocked on
  an upstream Paladin advisory.
- **T24 permissioning and node sizing** (`NOT_TESTED`): deferred to cluster migration (#124). This covers the AC-N07.1 sizing
  part.
- **T1, T2, T3, T4, T6, T7 (a), T8, T9, T10-A, T11-A, T16-A-U (BI-down part), AC-14.4:** `NOT_TESTED` — blocked on an
  upstream Paladin advisory.
- **Coupons: T18-B, AC-10.1, AC-10.3, AC-11.2** (`NOT_TESTED` at S4). The Record Date Checkpoint is 00:00 WIB on the day after
  the Record Date. A deployed backend takes it from the clock, and only the S3 harness can inject it. A coupon cycle at S4 would
  run across a WIB midnight. The S3 paths (`s3/coupon-event.test.ts`) cover them on the devnet; they pass in the final S3 run
  ([final-verification.md](final-verification.md)).
