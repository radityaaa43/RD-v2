# Final verification: whole S3 suite and whole S4 suite (spec #71)

One run of every S3 file and every S4 file on the final integration code, recorded under the result rules of spec §11.7.
The matrix of every §11 criterion is [traceability.md](traceability.md).

- **Code:** `feat/71-rd-v2-implementation` at `2c16fc0`, on branch `fix/71-final-verify`. Two test-harness fixes were made
  during the run (see "Failures and fixes"). No product code changed.
- **When:** 2026-12-19.
- **Where:** the kind cluster `rd-v2-devnet`, on official Paladin v1.0.1-rc.2: four Organizations, each with its own Besu,
  Paladin and IPFS node, and the local four-Organization deployment (`infra/s4`) on the same nodes.
- **Evidence:** `evidence/final-verify/s3-run.json` (every S3 file and test, with its status), `evidence/final-verify/s4-run.json`
  (every S4 file), and the S4 evidence of this run in `evidence/111/` and `evidence/108/`.

## S4 redeploy before the run

G1 added `SettlementDeadlineGuard.checkMint`, which every DFABI mint now calls. The S4 deployment still ran the older guard
without it. It also ran an RD instance with the older `RdCoreHook`. So the S4 state was reset, on the local kind devnet only:

1. The S4 backends, Mock RTGS and Mock D-ETP were scaled to zero. Their databases were emptied. ConfigMap `ledger-contracts`
   was deleted in every Organization namespace. The devnet nodes, Secrets and the Noto baseline pin were kept.
2. `pnpm s4:up` deployed fresh ledger contracts (`evidence/108/ledger-contracts.json`) and the current images. The backends
   migrated and seeded their databases on start. BI's saga deployed a fresh RD instance in the first S4 file.

Both steps ran under the exclusive devnet lock. Synthetic S4 state was reset; no other devnet state changed.

## S4: `pnpm s4:smoke` under the exclusive lock

Every file passed: 11 files, 91 tests and 1 `todo`, in 83 minutes. `operations` then ran again on its own, after every other
file: 21 of 21 passed. That second run is the one that reads what the whole suite left behind.

| File | Result | Tests |
|---|---|---|
| `apps/backend/s4/deployment.test.ts` | passed | 33, plus 1 `todo` (AC-N07.1 node sizing, deferred to #124) |
| `apps/backend/s4/isolation.test.ts` | passed | 12 |
| `apps/backend/s4/outage.test.ts` | passed | 1 |
| `apps/backend/s4/rd.test.ts` | passed | 6 |
| `apps/backend/s4/primary-award.test.ts` | passed | 4 |
| `apps/backend/s4/secondary.test.ts` | passed | 4 |
| `apps/backend/s4/redemption.test.ts` | passed | 4 |
| `apps/backend/s4/recovery.test.ts` | passed | 3 |
| `apps/backend/s4/integrity.test.ts` | passed | 1 |
| `apps/backend/s4/peer-trust.test.ts` | passed | 2 |
| `apps/backend/s4/operations.test.ts` | passed | 21 |

The reporter printed totals only. The per-file counts come from the test sources (`test.each` runs once for each of the four
Organizations), and they add up to the totals.

After the run, Bank BRI, Bank Mandiri and Bank BCA each held RD 0. Holdings of each run's test Series stay with the banks.

## S3: every file in `apps/backend/s3`

Each file ran once through `infra/devnet/devnet.sh smoke`, which sets `DEVNET_NODES`. The ordinary files ran in one run under
the shared lock (`--maxWorkers=4`). `bi-outage` and `upstream-defects` ran under the exclusive lock.

| File | Result | Tests |
|---|---|---|
| `apps/backend/s3/coupon-event.test.ts` | passed | 7 |
| `apps/backend/s3/deployment.test.ts` | passed | 7 |
| `apps/backend/s3/devnet.test.ts` | passed | 14 |
| `apps/backend/s3/integrity.test.ts` | passed | 4 |
| `apps/backend/s3/ipfs.test.ts` | passed on re-run, after a harness fix | 5 (first run: 4 failed) |
| `apps/backend/s3/issuance.test.ts` | passed | 4 |
| `apps/backend/s3/lock-lifecycle.test.ts` | passed | 5, plus 1 `todo` (T24 account permissioning, deferred to #124) |
| `apps/backend/s3/maturity-redemption.test.ts` | passed | 5 |
| `apps/backend/s3/primary-award.test.ts` | passed | 4 |
| `apps/backend/s3/provenance.test.ts` | passed on re-run, after a harness fix | 2 (first run: 1 failed) |
| `apps/backend/s3/rd-policy.test.ts` | passed | 4 |
| `apps/backend/s3/rd-transfer.test.ts` | passed | 3 |
| `apps/backend/s3/reconciliation.test.ts` | passed | 1 |
| `apps/backend/s3/recovery.test.ts` | passed | 2 |
| `apps/backend/s3/redemption.test.ts` | passed | 3 |
| `apps/backend/s3/sbn-series.test.ts` | passed | 3 |
| `apps/backend/s3/secondary-dvp.test.ts` | passed | 3 |
| `apps/backend/s3/secondary-fop.test.ts` | passed | 3 |
| `apps/backend/s3/series-deployment.test.ts` | passed | 5 |
| `apps/backend/s3/series-terms.test.ts` | passed | 1 |
| `apps/backend/s3/bi-outage.test.ts` (exclusive) | passed | 2 |
| `apps/backend/s3/upstream-defects.test.ts` (exclusive) | passed | 6 |

## Failures and fixes

No product defect was found. Three test-harness defects were fixed. Only the changed files were run again.

- **`s3/ipfs.test.ts`** expected exactly three swarm connections on every node, each to port 4001. A node held two connections
  to one peer: one dialled each way, or one through the peer's Service address. An inbound connection shows the dialler's
  port, not 4001. Every node still peered only with the other three Organizations. The test now compares the set of peer ids
  with the other nodes' ids, and accepts any cluster-internal address and port.
- **`s3/provenance.ts`** read an address's first log with one `eth_getLogs` from block 0 to `latest`. The chain has passed
  5000 blocks, and Besu refuses a longer range. It now scans in 5000-block windows and stops at the first log, like
  `src/besu.ts`.
- **`test:s4`** (`apps/backend/package.json`) excluded `s4/operations.test.ts` with a path that vitest's exclude glob does not
  match. So `operations` also ran in the first vitest run, among the other files. Its second run, after every other file,
  passed, so the result stands. The exclude is now `'**/operations.test.ts'`, and `vitest list` no longer lists `operations`
  in the first run. S4 was not run again.

## Log level `warn` (AC-N04.2, AC-PRIV)

The four Paladin nodes now run at `log.level: warn` (G2). In this run, `operations` found no amount and no plaintext Wallet
mapping in any Paladin node's log (`evidence/111/111-paladin-logs-<org>.json`). It also found no amount, Wallet id, credential
or raw RPC payload in any stack log (`evidence/111/111-logs-<org>.json`).

When it starts, each Paladin node writes one WARN line about its own database connection. That line is upstream Paladin
behaviour, written at node start by no use case. AC-N04.2 covers "operational logs of every use case", so the line is out of its
scope. It does carry the node's own database credential, which §7.7 forbids in operational logs. So it stays an open upstream
logging item for the node deployment, outside AC-N04.2. The line is not quoted here.
