# Platform checks: upstream defects and provenance

Results of T33, T34-A, T35 and AC-N06.1 (spec §3.6, §3.7, §11.3; NFR-06, ADR-0015; issue #109). They are recorded under the result rules of spec §11.7.

- **Where:** the local devnet (`infra/devnet`, seam S3), with BI, Bank BRI, Bank Mandiri and Bank BCA, at the ADR-0015 baseline: Paladin fork `89e34e2c8` by image digest, operator chart and SDK 1.0.0, Besu QBFT chain id 1337.
- **When:** 2026-12-18.
- **How to re-run:** `pnpm devnet:smoke` runs `apps/backend/s3/upstream-defects.test.ts` and `apps/backend/s3/provenance.test.ts` and writes fresh evidence to `apps/backend/s3/evidence/`. The evidence of this run is in `evidence/109/`.

The fork does not contain either upstream fix. Upstream #1423 (merge `57ce064f4`, fix `0e796d5bc`) and #1394 (merge `66a554f5e`, fix `489bbab99`) are not ancestors of `89e34e2c8`.

Each test asserts how the pinned baseline behaves today. A changed baseline, such as a cherry-picked fix, makes the test fail, and the check is then run again.

| ID | Result | Finding |
|---|---|---|
| T33 | `PASSED` | #1423 reproduced for a direct Noto `unlock`; ruled out for lock, partial lock amount, unlock through a prepared spend, cancellation and recovery |
| T34-A | `PASSED` | #1394 reproduced: Pente records an event against the contract the transaction was sent to, not the contract that emitted it |
| T35 | `PASSED` (devnet) | the Noto implementation deployed by the operator matches upstream v1.0.0 byte for byte, metadata hash included; its proxy matches OpenZeppelin `ERC1967Proxy` 5.4.0 on its own |
| AC-N06.1 | `PASSED` on the devnet; `NOT_TESTED` at S4 | the §3.7 record is complete for every deployed artifact and matches what runs |

## T33: upstream #1423, Noto unlock input handling

**Setup.** A disposable Noto variant 2 in `notaryMode: hooks` sits behind a hook that applies no policy (`contracts/test/s3/PassThroughHook.sol`). The notary, the hook's privacy group and the delegate are on BI's node. The lock owner and the recipient are on Bank BRI's node. The owner holds one coin of 100. Evidence: `evidence/109/T33.json`.

| Operation | Outcome | #1423 |
|---|---|---|
| partial lock amount: lock 30 of the 100 coin | succeeds; 70 stays spendable | ruled out |
| unlock: direct `unlock` of that lock to the recipient | **reverts on Besu:** `PD012216: Transaction reverted NotoInvalidUnlockInputs("1","2")`; the recipient gets nothing and the lock stays in place | **reproduced** |
| unlock through a prepared spend: lock 20 → `prepareUnlock` → `delegateLock` to a BI identity → that identity submits `spendLock` | succeeds; the recipient gets 20 | ruled out |
| cancellation: lock 20 → `prepareUnlock` → `delegateLock` to a BI identity → that identity submits the lock's `cancelCall` | succeeds; the owner gets the 20 back | ruled out |
| lock and recovery: lock the owner's whole balance of 50 (no remainder) → `prepareUnlock`, not delegated → the owner delegates to itself and submits `cancelCall` | succeeds; the owner gets the 50 back | ruled out |

**Cause.** The fork's `handler_unlock.go` passes every input state to `spendLock`. In variant 1 and later, that includes the lock-info state. Noto therefore counts two locked inputs where the lock has one. `prepareUnlock`, `delegateLock`, `spendLock` and `cancelLock` filter by schema and are not affected.

**v2 impact: none.** v2 never sends a direct `unlock`:

- every leg is prepared by `lock` → `prepareUnlock` → `delegateLock` → `spendLock` (spec §11.7);
- recovery is delegate-to-self followed by `cancelCall` (spec §9.4, T16-A-U);
- `RdCoreHook.onUnlock` reverts `Unsupported`.

Under §3.6, the fix is cherry-picked only if v2 is affected, so no cherry-pick is needed. This holds only while v2 keeps away from direct `unlock`. Any design that adds a direct `unlock` reopens this item.

## T34-A: upstream #1394, Pente event attribution

**Setup.** In a BI-only privacy group, `LogCaller.set` calls `LogEmitter.set`, and `LogEmitter` emits `Changed` (`contracts/test/s3/LogAttribution.sol`). Evidence: `evidence/109/T34-A.json`.

**Outcome: reproduced.** The Pente receipt has one log. Its address is `LogCaller`'s, `0xf742…af5`. The emitter is `0xc35a…f15`.

**Cause.** The fork's `EVMRunner.runFrame` stamps every log with the top-level frame's contract address. Upstream now uses each log's own emitter.

**Scope.** Only event attribution is wrong. `PenteExternalCall` extraction matches logs by topic, not by address, so external calls, Noto submission among them, work as designed.

**v2 impact: yes.** BI's backend attributes Pente events to the correct contract (§7.4, `[PROVISIONAL: T34-A]`). A DFABI core hook calls its Discount Module or Fixed Coupon Module in the same privacy group (§4.1). Any event a module emits during such a call is recorded against the hook.

**Decision: [ADR-0020](../adr/0020-event-emission-at-the-transaction-target.md).** The driving developer decided on 2026-12-18 to mitigate in contracts, with **no fork change**: every event a backend consumes is emitted by the contract the transaction is sent to, never by a contract it calls, so Contract Modules emit no events. Because the defect is mitigated at contract level, condition (B) of the §3.6 fork-change rule is not met, and upstream `489bbab99` is not cherry-picked. T34-A stays the evidence that the rule is needed.

## T35: Noto implementation and proxy

**How it was checked.** The test compiles upstream's Noto and OpenZeppelin `ERC1967Proxy` with solc-js 0.8.30 and upstream's `solidity/hardhat.config.ts` settings: `shanghai`, optimizer on with 200 runs, `viaIR`.

- **Compiler version:** the version that the deployed bytecode's metadata names.
- **Sources:** Paladin v1.0.0 (`6d4b9134`), vendored unchanged in `contracts/vendor/paladin-v1.0.0`, and OpenZeppelin 5.4.0, the version in upstream's lockfile, pinned in `apps/backend`.
- **Source unit names:** the same as hardhat's.

Evidence: `evidence/109/T35.json`.

- **Implementation** `0x8f1f…b26e`, the operator's `noto` deployment and the factory's default implementation, read from a fresh instance's ERC-1967 slot:
  - its creation bytecode equals the compiled creation bytecode;
  - its runtime bytecode equals the compiled runtime bytecode, metadata hash included, once the two immutables are set aside;
  - both immutables hold the implementation's own address, as UUPS requires.
- **Proxy** `0xa559…11d3`, a disposable Noto instance: its runtime bytecode is exactly the compiled `ERC1967Proxy`, which has no immutables. Its slot points to the verified implementation.
- **Mutation check:** after one comment line was appended to the vendored `Noto.sol`, the implementation comparison failed.

**Not covered:** the address in §3.6, `0xca6AbE53…a953`, is the shared network's implementation. RD-v2 stays off the shared cluster, so that address is verified with the dedicated deployment (S4). It stays `[PROVISIONAL: T35]` until then.

## AC-N06.1: provenance record

`apps/backend/s3/provenance.ts` builds the §3.7 record from what runs: the pods, the operator's SmartContractDeployments and the chain. `provenance.test.ts` checks the record for completeness and against the pinned baseline in `infra/devnet/devnet.sh`. Evidence: `evidence/109/provenance.json`, which lists 30 contracts, 3 proxies, 17 containers and 34 asset bindings.

| §3.7 class | Recorded |
|---|---|
| runtime | the image digest of every running container: Paladin, sidecar PostgreSQL, Besu, the private IPFS swarm's kubo nodes, operator. Each one equals its pinned digest, and every pinned image runs. Also the fork source commit and operator chart version |
| dependency | the SDK version (1.0.0), the `pnpm-lock.yaml` hash, and the compiler version and settings for upstream Paladin contracts (solc 0.8.30) and for RD-v2's own (`contracts/foundry.toml`, solc 0.8.28) |
| contract | for every deployment: source repository and commit, solc version and metadata hash from the bytecode, ABI hash, creation bytecode hash and runtime bytecode hash |
| deployment | chain id, genesis hash, address, deployment transaction, receipt status, block number and block hash |
| proxy | `noto-factory-proxy`, `pente-factory-proxy` and `zeto-factory-proxy`: the proxy, the implementation from the ERC-1967 slot and the implementation's bytecode hash. Noto instance proxies: T35 |
| asset binding | every RD Asset Instance the S3 deployment saga (`s3/deployment.test.ts`) registered: instance id, Series code, registry status, Terms Manifest CID and version, module version; its `AssetRegistry` (address, deployment transaction and block, runtime bytecode hash); the registration transaction; its hook group and Noto, each a proxy with deployment transaction, ERC-1967 implementation and the implementation's bytecode hash; its hook by address, group and module version. Every Noto that is not `COMPROMISED` points at the operator's `noto` implementation; the four `COMPROMISED` ones were upgraded on purpose by B-COMP (`s3/integrity.test.ts`), run on the same devnet |

**Limits.**

- **Paladin source commit:** the image carries no source-revision label, so the record takes the commit from the pinned baseline, not from the image.
- **Zeto contracts:** the operator ships them (v2 does not use them). Each one's settings are covered by its metadata hash, which commits to the compiler settings and the source hashes, but they are not listed separately.
- **Poseidon libraries:** they are generated bytecode and carry no compiler metadata.
- **Hooks:** a core hook lives inside its BI-only Pente privacy group, so Besu holds no bytecode for it. It is bound by address, group and module version (`RdCoreHook@<bytecode hash>`).
- **Asset bindings:** the record lists what earlier S3 runs registered on this devnet; on a brand-new devnet, `s3/deployment.test.ts` must run once before the record has any.
- **S4:** AC-N06.1 is an S4 criterion (spec §11.5). It is `NOT_TESTED` until the record is built against the dedicated deployment.
