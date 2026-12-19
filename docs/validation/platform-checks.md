# Platform checks: upstream defects and provenance

Results of T33, T34-A, T35 and AC-N06.1 (spec §3.6, §3.7, §11.3; NFR-06, ADR-0015; issue #109). They are recorded under the result rules of spec §11.7.

- **Where:** the local devnet (`infra/devnet`, seam S3), with BI, Bank BRI, Bank Mandiri and Bank BCA, at the ADR-0015 baseline: the official Paladin release v1.0.1-rc.2, unmodified (a pre-release, chosen by the driving developer), image by digest, operator chart, CRDs and SDK 1.0.1-rc.2, Besu QBFT chain id 1337.
- **When:** 2026-12-18, after the devnet moved from the former fork (`radityaaa43/paladin@89e34e2c8`) to v1.0.1-rc.2 on a fresh chain.
- **How to re-run:** `pnpm devnet:smoke` runs `apps/backend/s3/upstream-defects.test.ts` and `apps/backend/s3/provenance.test.ts` and writes fresh evidence to `apps/backend/s3/evidence/`. The evidence of this run is in `evidence/109/`.

v1.0.1-rc.2 contains both upstream fixes: #1423 (merge `57ce064f4`, fix `0e796d5bc`) and #1394 (merge `66a554f5e`, fix `489bbab99`) are ancestors of the release. The former fork lacked both; v1.0.0 lacks both too.

Each test asserts how the pinned baseline behaves today. A changed baseline makes the test fail, and the check is then run again.

| ID | Result | Finding |
|---|---|---|
| T33 | `PASSED` | #1423 ruled out on the baseline: a direct Noto `unlock` succeeds, and so do lock, partial lock amount, unlock through a prepared spend, cancellation and recovery |
| T34-A | `PASSED` | #1394 ruled out on the baseline: Pente records an event against the contract that emitted it |
| T35 | `PASSED` (devnet) | the Noto implementation deployed by the operator matches upstream v1.0.1-rc.2 byte for byte, metadata hash included; its proxy matches OpenZeppelin `ERC1967Proxy` 5.4.0 on its own |
| AC-N06.1 | `PASSED` on the devnet; `INCONCLUSIVE` at S4 | on the devnet, the §3.7 record is complete for every deployed artifact and matches what runs; at S4 see the last limit below |

## T33: upstream #1423, Noto unlock input handling

**Setup.** A disposable Noto variant 2 in `notaryMode: hooks` sits behind a hook that applies no policy (`contracts/test/s3/PassThroughHook.sol`). The notary, the hook's privacy group and the delegate are on BI's node. The lock owner and the recipient are on Bank BRI's node. The owner holds one coin of 100. Evidence: `evidence/109/T33.json`.

| Operation | Outcome | #1423 |
|---|---|---|
| partial lock amount: lock 30 of the 100 coin | succeeds; 70 stays spendable | ruled out |
| unlock: direct `unlock` of that lock to the recipient | succeeds; the recipient gets 30 | ruled out (fixed upstream) |
| unlock through a prepared spend: lock 20 → `prepareUnlock` → `delegateLock` to a BI identity → that identity submits `spendLock` | succeeds; the recipient gets 20 | ruled out |
| cancellation: lock 20 → `prepareUnlock` → `delegateLock` to a BI identity → that identity submits the lock's `cancelCall` | succeeds; the owner gets the 20 back | ruled out |
| lock and recovery: lock the owner's whole balance of 50 (no remainder) → `prepareUnlock`, not delegated → the owner delegates to itself and submits `cancelCall` | succeeds; the owner gets the 50 back | ruled out |

**Former fork.** The direct `unlock` reverted on Besu with `NotoInvalidUnlockInputs("1","2")`: the fork's `handler_unlock.go` passed the lock-info state to `spendLock` as a second locked input. Upstream fix `0e796d5bc` filters by schema.

**v2 impact: none.** v2 never sends a direct `unlock`: every leg is prepared by `lock` → `prepareUnlock` → `delegateLock` → `spendLock` (spec §11.7), recovery is delegate-to-self followed by `cancelCall` (spec §9.4, T16-A-U), and `RdCoreHook.onUnlock` reverts `Unsupported`.

## T34-A: upstream #1394, Pente event attribution

**Setup.** In a BI-only privacy group, `LogCaller.set` calls `LogEmitter.set`, and `LogEmitter` emits `Changed` (`contracts/test/s3/LogAttribution.sol`). Evidence: `evidence/109/T34-A.json`.

**Outcome: ruled out.** The Pente receipt has one log. Its address is the emitter's, `0x39e2…92d9`; `LogCaller` is `0xc4e6…1335`.

**Former fork.** Its `EVMRunner.runFrame` stamped every log with the top-level frame's contract address, so the log carried `LogCaller`'s address. Upstream fix `489bbab99` uses each log's own emitter.

**v2 impact: none.** [ADR-0020](../adr/0020-event-emission-at-the-transaction-target.md) keeps its contract rule: every event a backend consumes is emitted by the contract the transaction is sent to, and Contract Modules emit no events. v2 is correct with or without the fix.

## T35: Noto implementation and proxy

**How it was checked.** The test compiles upstream's Noto and OpenZeppelin `ERC1967Proxy` with solc-js 0.8.30 and upstream's `solidity/hardhat.config.ts` settings: `shanghai`, optimizer on with 200 runs, `viaIR`.

- **Compiler version:** the version that the deployed bytecode's metadata names.
- **Sources:** Paladin v1.0.1-rc.2 (`979a6692c`; its `solidity/` equals the image's source commit `67b3c0cf3`), vendored unchanged in `contracts/vendor/paladin-v1.0.1-rc.2`, and OpenZeppelin 5.4.0, the version in upstream's lockfile, pinned in `apps/backend`.
- **Source unit names:** the same as hardhat's.

Evidence: `evidence/109/T35.json`.

- **Implementation** `0x5aa4…5253`, the operator's `noto` deployment and the factory's default implementation, read from a fresh instance's ERC-1967 slot:
  - its creation bytecode equals the compiled creation bytecode;
  - its runtime bytecode equals the compiled runtime bytecode, metadata hash included, once the two immutables are set aside;
  - both immutables hold the implementation's own address, as UUPS requires.
- **Proxy** `0x29de…aef0`, a disposable Noto instance: its runtime bytecode is exactly the compiled `ERC1967Proxy`, which has no immutables. Its slot points to the verified implementation.
- **Mutation check:** after one comment line was appended to the vendored `Noto.sol`, the implementation comparison failed.

**Not covered:** the address in §3.6, `0xca6AbE53…a953`, is the shared network's implementation. RD-v2 stays off the shared cluster, so that address is verified with the dedicated deployment (S4). It stays `[PROVISIONAL: T35]` until then.

## AC-N06.1: provenance record

`apps/backend/s3/provenance.ts` builds the §3.7 record from what runs: the pods, the operator's SmartContractDeployments and the chain. `provenance.test.ts` checks the record for completeness and against the pinned baseline in `infra/devnet/devnet.sh`. Evidence: `evidence/109/provenance.json`, which lists 32 contracts, 3 proxies, 17 containers and 12 asset bindings.

| §3.7 class | Recorded |
|---|---|
| runtime | the image digest of every running container: Paladin, sidecar PostgreSQL, Besu, the private IPFS swarm's kubo nodes, operator. Each one equals its pinned digest, and every pinned image runs. Also the Paladin source commit and operator chart version |
| dependency | the SDK version (1.0.1-rc.2), the `pnpm-lock.yaml` hash, and the compiler version and settings for upstream Paladin contracts (solc 0.8.30) and for RD-v2's own (`contracts/foundry.toml`, solc 0.8.28) |
| contract | for every deployment: source repository and commit, solc version and metadata hash from the bytecode, ABI hash, creation bytecode hash and runtime bytecode hash |
| deployment | chain id, genesis hash, address, deployment transaction, receipt status, block number and block hash |
| proxy | `noto-factory-proxy`, `pente-factory-proxy` and `zeto-factory-proxy`: the proxy, the implementation from the ERC-1967 slot and the implementation's bytecode hash. Noto instance proxies: T35 |
| asset binding | every RD Asset Instance the S3 deployment saga (`s3/deployment.test.ts`) registered: instance id, Series code, registry status, Terms Manifest CID and version, module version; its `AssetRegistry` (address, deployment transaction and block, runtime bytecode hash); the registration transaction; its hook group and Noto, each a proxy with deployment transaction, ERC-1967 implementation and the implementation's bytecode hash; its hook by address, group and module version. Every Noto that is not `COMPROMISED` points at the operator's `noto` implementation; the `COMPROMISED` one was upgraded on purpose by B-COMP (`s3/integrity.test.ts`), run on the same devnet |

**Limits.**

- **Paladin source commit:** the record takes the commit from the pinned baseline (`PALADIN_SOURCE`). It is the official image's own `commit` label, `67b3c0cf3`; the tag v1.0.1-rc.2 (`979a6692c`) adds only `examples/` to it. The record does not read the label itself.
- **Zeto contracts:** the operator ships them (v2 does not use them). Each one's settings are covered by its metadata hash, which commits to the compiler settings and the source hashes, but they are not listed separately.
- **Poseidon libraries:** they are generated bytecode and carry no compiler metadata.
- **Hooks:** a core hook lives inside its BI-only Pente privacy group, so Besu holds no bytecode for it. It is bound by address, group and module version (`RdCoreHook@<bytecode hash>`).
- **Asset bindings:** the record lists what earlier S3 runs registered on this devnet; on a brand-new devnet, `s3/deployment.test.ts` must run once before the record has any.
- **S4:** AC-N06.1 is an S4 criterion (spec §11.5). At S4 it is `INCONCLUSIVE` (`multi-org-e2e.md`): `apps/backend/s4/operations.test.ts`
  compares only the four app image ids, with build attestation off, and no §3.7 record is built for the S4 ledger contracts or
  the S4 RD instance.
