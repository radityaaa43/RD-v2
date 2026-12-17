# Throughput, latency and transaction cost model

Date: 2026-12-17. Ticket: #51. Track: `besu-noto-pente`. Status: research input.

Method: I read code, existing e2e reports, benchmark results and logs already on disk. I ran nothing against the clusters and sent no transaction. One offline measurement was made: a local Foundry run of upstream `Noto.sol` (`v1.0.0`) and the repo's `RestrictedAtom`/`RestrictedAtomFactory` in a scratch copy. That run touches no network (see E6).

Labels used on every figure:

- **MEASURED (live)**: read from a live receipt, a benchmark result or a log on disk.
- **MEASURED (offline)**: from the local Foundry run (E6).
- **ESTIMATED**: derived from the above by the stated arithmetic.
- **Inference**: reasoning from source code, not observed.

Terms follow `GLOSSARY.md`. `bp/` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/` at `bfbb390`. `F` = fork `radityaaa43/paladin@89e34e2c8`. `V` = upstream `LFDT-Paladin/paladin@v1.0.0`.

## Answer

**Gas costs no money.** The chain has `zeroBaseFee: true` and `min-gas-price=0`. The block gas limit is 1e9 (`bp/network/deploy/inputs/genesis.json`; `bp/network/deploy/gen/besu/templates/config.toml`). So gas is not a cost. It is also not a throughput limit: a full v2 DvP uses about 4M gas, and one block holds 1e9.

**The cost that counts is work on BI's node, and latency.** Every Noto operation in hooks mode is one Besu transaction. That transaction is a Pente transition on BI's node1 that calls Noto through `PenteExternalCall`. On each Noto operation, BI's node:

1. coordinates the Noto transaction (static coordinator = notary);
2. endorses it as notary;
3. runs the chained Pente transaction: assembly plus EVM re-execution by every hook-group member;
4. submits the result to Besu.

### Per business operation

Columns:

- **Besu tx**: total base-ledger transactions.
- **Pente**: the Besu transactions that are Pente transitions. All of them run on BI's node1, because every hook group is BI-only (ADR-0002, ADR-0006).
- **Endorsements**: per Noto operation, the sender signs once, the notary endorses once, and each hook-group member endorses once. With m members per group this is `1 + 1 + m`. A post-settlement Pente-only call (`handleDelegateUnlock`) needs `m`. Public transactions (atom create, atom execute, delegate `spendLock`) need only their sender's signature.
- **Gas**: approximate gas for the whole operation.
- **Ledger latency**: time to Besu finality at low load. QBFT finalizes on inclusion, so this is block-bound.

| Business operation | Besu tx | Pente | Endorsements | Gas (approx.) | Ledger latency | Basis |
|---|---|---|---|---|---|---|
| RD issuance (Mock RTGS debit, then mint) | 1 | 1 | 2 + m | ~0.23M, ESTIMATED | ~2 s, ESTIMATED from the measured transfer | mint = Pente overhead + `Noto.mint` (E5, E6) |
| RD transfer (bank → bank, native Noto) | 1 | 1 | 2 + m | **235,434, MEASURED (live)** | **2.0 s p50 / 2.09 s p99 at low load, MEASURED (live)**. 4-6 s p50 and 10-16 s p99 near the ceiling | E1, E2 |
| RD redemption (burn-lock, delegate to BI, BI spends; then Giro credit) | 4 | 3 | 3 × (2 + m) + m | ~0.9-1.0M, ESTIMATED | ~6 s for 3 sequential steps, +2 s mirror callback, ESTIMATED | ADR-0007; E6 |
| Primary Award DvP, per Award | 8 | 6 | 4 × (2 + m) + 2m | ~4.1M, ESTIMATED (atom create ~2.1M of it) | ~8 s with legs in parallel, ~12 s serial, +2 s mirror callback, ESTIMATED. The repo's older 8-step serial flow: **19.1 s and 19.2 s end to end, MEASURED (live)** | ADR-0008; E3, E6 |
| Primary Award, per Tranche (amortized) | +1 mint, +1 burn of unsold inventory, +1 proceeds burn | same | 2 + m each | ~0.23M each, ESTIMATED | ~2 s each | ADR-0008, ADR-0011 |
| Secondary FoP | 1 | 1 | 2 + m | ~0.24-0.25M, ESTIMATED (transfer + time-guard call) | ~2 s, ESTIMATED | ADR-0009; E1 |
| Secondary DvP | 8 | 6 | 4 × (2 + m) + 2m | ~4.1M, ESTIMATED | as Primary Award | ADR-0009 |
| Coupon payment, per Coupon Event | 2 + k (funding mint; Entitlement root in the SBN group; k ≥ 1 transitions loading payment authorizations into the RD hook) | same | mint 2 + m; root and authorizations m each | ~0.23M + ~0.15M × (1 + k), ESTIMATED | ~6 s sequential, ESTIMATED | ADR-0010 |
| Coupon payment, per holder | 1 (Treasury RD transfer that consumes one authorization) | 1 | 2 + m | ~0.26-0.28M, ESTIMATED | ~2 s; how far several holders can be pipelined is `?` | ADR-0010 |
| Redemption atom, per holder | 8 (DFABI burn-lock, RD transfer-lock, atom create, 2 delegations, execute, 2 callbacks) | 6 | 4 × (2 + m) + 2m | ~4M, ESTIMATED | as DvP, ESTIMATED | ADR-0011 |
| Redemption, per event | +1 funding mint | 1 | 2 + m | ~0.23M | ~2 s | ADR-0011 |
| Deployment saga, per Asset Instance | 8-9: group create, hook deploy, module deploy and bind, Noto deploy, `bindNoto`, ≥ 1 policy load, register, activate | 5-6 | m each | ~1.5-2.5M, ESTIMATED | ~16-20 s of ledger time for ~8 sequential steps, plus maker-checker and IPFS time, ESTIMATED | deploy-order research (#38); E7 |

**Throughput (summary of the analysis below):**

- **Measured:** one RD Noto contract in hooks mode, with BI as notary, sustains **~15-16 transfers/s within p99 < 5 s** (run 1 only). It **peaks at 22.5-25.8 transfers/s** with a growing queue. This held in four ladders on three days, with 0 errors (MEASURED (live), E2).
- **Limit:** the limit is serialized per-contract coordination on BI's node, not CPU and not Besu. node1 used at most 1.54 of 4 cores. Each bank node used ~0.2 cores. Besu used ≤ 0.31 cores.
- **DvP ceiling:** each DvP, wherever it settles, puts 3 Pente transitions on the shared RD instance. So **~5 DvP/s sustained and ~8 DvP/s peak**, network-wide (ESTIMATED, inference; lock operations were never load-tested).
- **Sandbox demand:** this is far above sandbox demand, which is a handful of Awards per Auction and at most a few holder Wallets per event. The user-visible metric is latency per settlement, about 8-20 s.

## BI notary bottleneck

**Every new ownership change runs on node1.** With BI notary of RD and of every DFABI Asset Instance, all of these have node1 on their critical path:

- each Noto operation: mint, transfer, burn, every lock variant, `delegateLock`;
- each post-settlement mirror callback.

Only these skip node1:

- the public atom create and atom `execute`;
- a delegate's `spendLock`.

These are the transactions ADR-0002 relies on for limited continuity.

**Where the time goes (source):**

- **Coordination is per contract.** A Noto contract has `CoordinatorSelection: COORDINATOR_STATIC` with `StaticCoordinator: notaryLookup` and `SUBMITTER_COORDINATOR` (`V domains/noto/internal/noto/noto.go:759-763`). So the notary's node sequences every transaction of that Noto instance.
- **Hooks mode adds a chained Pente transaction.** In hooks mode, Noto's `Prepare` returns that chained private transaction (`wrapHookTransaction`, `noto.go:1196-1213`). Pente uses `COORDINATOR_ENDORSER` and needs an endorsement from every group member (`V domains/pente/.../PenteDomain.java:198-205, 317-321`).
- **Two sequencers per instance.** So each Asset Instance has two sequencers, its Noto contract and its Pente group, and both live on node1.
- **Assembly is serial.** The coordinator assembles one transaction at a time: "Select our next transaction. May return nothing if a different transaction is currently being assembled." (`V core/go/internal/sequencer/coordinator/coordinating.go:418`; same at `F` line 465.) That serial assembly step is the per-contract ceiling. Its throughput is bounded by latency (assembly, endorsement and state round trips), not by CPU.

**Measured evidence that it binds:**

- **The plateau.** Throughput is flat at 22.5-25.8 TPS from C=64 to C=384, while node1 uses 0.9-1.6 of 4 cores. The findings conclude: "flat TPS without a saturated CPU points at serialized notary coordination" (`Rupiah-Digital-Eksplorasi/docs/findings/2026-11-25-besu-full-rerun.md`).
- **Peak resource use under load.** Maxima under Noto load: node1 Paladin 1,543m and 1,534m; a `paladin-pg` Postgres 441m; Besu 312m; bank Paladin nodes ≤ 238m (`.work/evidence/2026-11-2{4,5}/besu-noto-pente/TPS-top.log`, MEASURED (live)).
- **Tuning history.** The cluster's Paladin config already lifts two default caps that bound one Noto contract (`bp/network/deploy/gen/paladin/templates/paladin.yaml:190-202`):
  - `maxInflightTransactions` default 500 capped RD at **~12 TPS** (PD012642, 2026-11-18); now 2000.
  - `maxDispatchAhead` default 50 made blocks carry "exactly 50 hooks", and RD plateaued at **~23 TPS** (2026-11-18); now 200.
  - `blockRange` was raised to 100,000. At the default, Pente submitter-key rotation under load wedged the RD hook group with `PenteInputNotAvailable`.
  - **Consequence for v2:** v2 must keep this `sequencerManager` block (`stateTimeout: 60s`, `maxInflightTransactions: 2000`, `blockRange: 100000`, `maxDispatchAhead: 200`). Fresh nodes on defaults would fall back to ~12 TPS per Noto instance.

**How the bottleneck scales in v2 (inference):**

- **Independent instances.** Separate Asset Instances have independent sequencers. So RD plus N Series could exceed one instance's ~25 ops/s in aggregate, until node1 CPU or Postgres saturates.
- **Rough aggregate ceiling.** A linear extrapolation from 1.54 cores at ~25 TPS gives **~60 Noto ops/s** on node1's 4-core limit. This is untested, and event indexing, state distribution or Postgres may bind first.
- **RD is the shared hotspot.** RD carries the cash leg of every Primary Award, secondary DvP, coupon payment and Redemption. A DvP puts three transitions on the RD group: transfer-lock, `delegateLock` and the mirror callback. Two of them also pass through the RD Noto sequencer. Hence the network-wide DvP ceiling of ~5 DvP/s sustained (15 ÷ 3) to ~8 DvP/s peak (25 ÷ 3).
- **Sequencer count.** Each Asset Instance adds two sequencers on node1. `TargetActiveSequencers` defaults to 50 (`V config/pkg/pldconf/sequencermgr.go:87`). Its effect with more than ~24 concurrently busy instances is `?` (not traced).
- **Group size.** Pente endorsement re-executes the transition's EVM once per group member (`PenteDomain.java`). With m identities in a BI-only group, node1 does m re-executions per transition. **Keep m = 1** (one dedicated notary identity per group, #29) unless separation of duties needs more.
- **No failover.** No other node can take over (#3, ADR-0002). A node1 outage stops every new operation. The R2 probe saw a transfer queue for 90.2 s with no receipt and settle after node1 returned, with no fund loss (`bp/noto-pente/findings/2026-11-24-r1-r2-r3-live.md:73-80`; `.work/evidence/2026-11-25/besu-noto-pente/R2.log:46,66`).

## Throughput estimate and assumptions

| Quantity | Value | Label and source |
|---|---|---|
| Block period, finality | 2 s, final on inclusion (QBFT) | MEASURED (config), `genesis.json` `blockperiodseconds: 2` |
| Block gas limit | 1e9 (target-gas-limit raised further) | MEASURED (config), `genesis.json`, `config.toml` |
| Pente transition gas limit (Paladin default) | 4,000,000 per private transaction | Source, `V core/go/internal/domainmgr/domain.go:88`; cluster sets no override for noto/pente (hook-external-calls research #19) |
| Same-network public ERC-20 / Stealth capacity | 1,500 TPS without saturation; 754-844 TPS stealth | MEASURED (live), `docs/findings/2026-11-24-besu-tps-ladder.md`, `2026-11-25-besu-full-rerun.md` |
| Noto hooks RD transfer, sustained (p99 < 5 s) | 16 TPS at C=32 (run 1, p99 2,013 ms). Later runs had no step under 5 s: 15.47 (p99 4,006 ms, which passes, run 2), 14.9 (p99 6.0 s), 14.42 (p99 6.5 s) | MEASURED (live), E2 |
| Noto hooks RD transfer, peak | 25.82 at C=128; 23.95 at C=256; 22.52 at C=96; 23.28 at C=384 | MEASURED (live), E2 |
| DvP, network-wide | ~5/s sustained, ~8/s peak | ESTIMATED (3 RD transitions per DvP) |
| Gas per second at 8 DvP/s | ~32M gas/s ≈ 64M per block ≈ 6 % of the block limit | ESTIMATED |
| Aggregate Noto ops on node1 across instances | ~60 ops/s | Inference (linear CPU extrapolation) |

Assumptions:

1. Lock operations (`createTransferLock`, `createBurnLock`, `delegateLock`) cost node1 about as much time as a transfer. No lock or DvP ladder was ever run: `stress-noto.ts --mode=dvp` exists, but there is no `out/stress-noto-dvp-*` file.
2. The v2 hook logic (core hook, Contract Module, authorizations, time guard) does not add much assembly time over the upstream `NotoTrackerERC20` used in the measurements. The v2 hooks do not exist yet.
3. Measurements come from one workstation through `kubectl port-forward`, in a closed loop with one run per ladder, using synthetic 1-unit transfers. Senders were node2-3 in run 1 and node2-4 in run 2. In the run 2 ladder, the cross-region Bank C (node4) carried a similar share.
4. v2 keeps the cluster's `sequencerManager` tuning and the same node sizing: Paladin 4 CPU / 8 GiB limit, Besu 3 CPU / 6 GiB.

## Gas model

Anchors:

- **MEASURED (live):**
  - a Pente-wrapped Noto RD transfer used **235,434** gas: tx `0x1d954bc3…42ef`, block 2,901,529, `to` = the RD hook group, 2 logs;
  - a two-leg `RestrictedAtom.execute` used **336,420** gas: tx `0x924c0cf7…ccdc`, block 2,900,679, 5 logs.
- **MEASURED (offline)**, inner call gas from E6: `Noto.mint` 77,425; `Noto.transfer` (1 in, 2 out) 86,274; `Noto.createLock` as a prepared transfer-lock 323,030; `delegateLock` 65,967; `spendLock` 73,435.
- **MEASURED (offline)**, `RestrictedAtomFactory.create`:
  - 284,375-568,553 in the repo's own tests, with mock callData;
  - **2,064,277** with realistic callData: a guard operation, two 644-byte `spendLock` calls and two cancel calls. Storing about 2.6 KB of callData dominates.
- **Consistency check.** The live block that holds the atom execute also has an unattributed 1,620,210-gas transaction. That is the order of an atom create, but it cannot be attributed.

**Pente overhead ≈ 235,434 − 86,274 ≈ 150k per transition.** This includes intrinsic gas, calldata, state commitments, the endorsement signature check and the external-call loop. The other rows add this overhead to the offline Noto gas:

| Step | Gas | Label |
|---|---|---|
| mint | ~0.23M | ESTIMATED |
| transfer | 0.235M | MEASURED (live) |
| createTransferLock / createBurnLock | ~0.47M | ESTIMATED |
| delegateLock | ~0.22M | ESTIMATED |
| mirror callback (`handleDelegateUnlock`, Pente only, no Noto call) | ~0.13-0.15M | ESTIMATED |
| atom create (guard + 2 legs + 2 cancel) | ~2.1M | MEASURED (offline) |
| atom execute (2 legs + guard) | ~0.34-0.35M | MEASURED (live) for 2 legs; ESTIMATED for the guard |

DvP ≈ 2 × 0.47 + 2.1 + 2 × 0.22 + 0.34 + 2 × 0.14 ≈ **4.1M** (ESTIMATED).

Error bars: ±30-50 %. The offline runs warm storage across calls within one test, and the v2 hooks will differ. The ranking holds even so: atom create is the largest item, and nothing approaches the 4M Pente limit or the 1e9 block limit.

**Cheap lever, not needed for a sandbox (inference):** most of an atom create's gas is spent storing cancel callData that is never used on the happy path. Storing a hash instead of the callData would cut it.

## Latency notes

- **One block per operation at low load.** A Noto operation in hooks mode completes inside one block period at low load: p50 2,002 ms and p99 2,089 ms at C=4, measured with a 500 ms poll. The Noto assembly, the notary endorsement, the Pente endorsement and the submission all fit within the 2 s block (E2).
- **Under load:** p50 4-6 s and p99 10-16 s at C=96-192.
- **Serial DvP steps.** A DvP is ledger-bound by its sequential steps.
  - **Steps in v2:** transfer-lock on both legs (in parallel) → atom create → delegate both (in parallel) → execute. That is 4 blocks, ≈ 8 s minimum.
  - **Mirror callback:** a fifth block follows (`handleDelegateUnlock`) before `SETTLED` (reconciled) can be recorded. The e2e report saw the private tracker lag the base ledger "a few seconds" (`bp/noto-pente/docs/e2e-report-2026-10-17.md:97`).
  - **Comparison:** the repo's current outright trade runs 8 confirmed steps serially, with separate `lock` and `prepareUnlock` and no `createTransferLock`. It took 19.1 s (2026-11-24) and 19.2 s (2026-11-25) from harness start to the `SETTLED` timestamp. That includes `ts-node` start-up and the balance wait (E3).
  - **Saving:** in v2, using `createTransferLock` (lock and prepare in one Noto operation, `V domains/noto/internal/noto/handler_create_transfer_lock.go`) and running the legs in parallel saves ~4 blocks.
- **Off-ledger steps come on top.** These steps add time beyond the ledger steps, and their latency is `?`:
  - signed Business Messages and atom verification by both parties before they delegate;
  - Mock RTGS;
  - Mock D-ETP;
  - backend outbox and inbox;
  - reconciliation.

## Unknowns (`?`)

- `?` Live gas of every operation except transfer and atom execute. No other receipt with `gasUsed` exists on disk. The 2026-11-26 evidence run says it recorded receipts, but its evidence folders are not present locally.
- `?` Throughput and latency of lock operations and of a full DvP under load. The DvP ladder was never run.
- `?` Assembly cost of the v2 core hook and Contract Module, which are not written yet: authorization checks, Entitlement payment authorizations, time-guard external calls.
- `?` Aggregate throughput with many active Asset Instances on node1, and the behaviour of `TargetActiveSequencers` (default 50) when more than ~24 instances are busy.
- `?` Which of node1 CPU, Postgres or event indexing binds first when several instances run concurrently.
- `?` How far several RD transfers from one Treasury Wallet (coupon or Redemption payouts) can be pipelined within a block. Paladin can chain dependent transactions, but this was not measured.
- `?` End-to-end latency of the off-ledger legs listed under "Latency notes".
- `?` Whether node1's sizing (4 CPU / 8 GiB) stays adequate once v2 runs the extra deployment, servicing and reconciliation load on the same node.

## Evidence

- **E1** Live receipts:
  - `Rupiah-Digital-Eksplorasi/.work/evidence/2026-11-24/shots/noto-R2-queued-receipt.txt`: Noto RD transfer, 235,434 gas, `to` = RD hook group `0xdb1cc29b…5994`, which is the "cash issuer privacy group" in `bp/.work/noto-setup.log`;
  - `.../noto-R3-atom-receipt.txt`: atom execute, 336,420 gas; block total 1,956,630 over 2 tx.
- **E2** Noto ladders:
  - `bp/noto-pente/bond/out/stress-noto-transfer-2026-11-24T08-15-28-582Z.json` (C = 4-48);
  - `...-2026-11-24T16-07-11-737Z.json` (C = 32-192);
  - `Rupiah-Digital-Eksplorasi/benchmarks/results/besu-noto-pente/2026-11-2{4,5,6}-*.json`;
  - findings `docs/findings/2026-11-24-besu-tps-ladder.md`, `2026-11-25-besu-full-rerun.md`, `2026-11-26-besu-evidence-rerun.md`, `2026-11-26-besu-evidence-report.md`;
  - driver `bp/noto-pente/bond/src/stress-noto.ts`.
- **E3** DvP timing:
  - `.work/evidence/2026-11-24/besu-noto-pente/R3.log` and `.work/evidence/2026-11-25/besu-noto-pente/R3.log` (harness start versus trade `timestamp`);
  - step sequence in `bp/noto-pente/bond/src/lib/outright.ts:200-285`.
- **E4** Network config:
  - `bp/network/deploy/inputs/genesis.json`;
  - `bp/network/deploy/gen/besu/templates/config.toml`;
  - `bp/network/deploy/gen/paladin/templates/paladin.yaml:186-205`.
- **E5** Paladin source:
  - `V`: `domains/noto/internal/noto/noto.go:739-763, 1196-1213`;
  - `V`: `handler_transfer_common.go:139` (`buildEndorsePlan`: sender plus notary);
  - `V`: `handler_create_{transfer,burn,mint}_lock.go`, `handler_mint.go`, `handler_burn_common.go`, `handler_delegate_lock.go` (each wraps an `on*` hook call when in hooks mode);
  - `V`: `domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:198-205, 317-321`;
  - `V`: `core/go/internal/sequencer/coordinator/coordinating.go:418` and `dispatch_loop.go:33-83`;
  - `V`: `config/pkg/pldconf/sequencermgr.go:70-94`;
  - `F`: `coordinating.go:465`.
- **E6** Offline Foundry run (scratch copy, Foundry 1.7.1, solc 0.8.28, evm `shanghai`). Inputs:
  - upstream `V solidity/contracts/domains/noto/Noto.sol` and its interfaces;
  - the repo's `bp/noto-pente/contracts/src/RestrictedAtom{,Factory}.sol`;
  - OpenZeppelin 5.4.0 (`contracts`, `contracts-upgradeable`).

  A test called `mint`, `transfer`, `createLock` with both commitments, `delegateLock`, `spendLock` and `RestrictedAtomFactory.create` with realistic callData, and logged `gasleft()` deltas. The repo's own `RestrictedAtom` gas report came from the same copy. Nothing was written to the source repo.
- **E7** Flow shapes from ADR-0002, ADR-0006 to ADR-0011 and the prior research branches:
  - `research/dual-hooks-dvp` (step order; `handleDelegateUnlock` as a notary-sent private transaction);
  - `research/hook-external-calls` (guard in the same transition; Pente gas default);
  - `research/deploy-order` (saga steps).
