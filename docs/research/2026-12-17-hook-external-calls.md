# Multiple external calls from a Noto hook

Date: 2026-12-17. Ticket: #19. Track: `besu-noto-pente`. Builds on `docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md` §1 and on the Pente timestamp note (#2, branch `research/pente-timestamp`), which proposed the guard pattern (option D). Source read at upstream `559567e38` (fork base), `v1.0.0` and `main` (`67b3c0cf3`, 2026-12-15), and at the cluster fork `radityaaa43/paladin@89e34e2c8`. Nothing was run. The cluster was not contacted.

## Answer

**Yes, it works, and upstream tests this exact shape.** A Noto hook can emit a second `PenteExternalCall` to a public time-guard contract next to the prepared Noto call. Upstream's own test contract `NotoHooksRevertable` does this: it emits an external call to `RevertableTarget.check()` and then the prepared Noto call. Upstream's `test/` suite expects the Noto transfer to end with a **failure receipt** that carries the target's revert reason. Neither the Noto domain nor Pente limits a hook to one external call:

- Noto does not look at what the hook emits. Its `Prepare` wraps the hook call as a Pente `invoke` and hands it to Paladin core as a chained private transaction.
- Pente collects **every** `PenteExternalCall` log from the private EVM run, in order, into a list.
- Every endorser re-derives that list from its own re-execution and signs it (EIP-712 `ExternalCall[]`).
- `PentePrivacyGroup.transition` runs the calls one by one with OpenZeppelin `functionCall`, after the state updates, in the same base-ledger transaction.

The "undefined behavior" in `noto.md` covers a hook that neither emits the prepared call nor reverts. It does not ban extra calls.

**If the guard reverts on Besu, the whole transition reverts atomically.** This includes the Noto call and the Pente state changes. Then, on the fork as deployed:

1. **Pente child transaction.** `functionCall` bubbles the guard's revert data. Pente treats as retryable only its own three errors (`PenteInputNotAvailable`, `PenteReadNotAvailable`, `PenteOutputAlreadyUnspent`) or revert data shorter than 4 bytes. A guard error is neither, so the revert is **non-retryable**. The Pente transaction gets a failure receipt with the revert data. Its sequencer locks are released.
2. **Noto parent transaction.** The receipt writer finds the chained-dispatch mapping. It forwards the on-chain revert, with the guard's revert data, to the Noto coordinator. Noto treats only `NotoInvalidInput` as retryable. Any other guard error is **non-retryable**, so the Noto transaction also gets a **failure receipt**, and its sequencer locks are released.
3. **States.** The transition reverted, so Besu recorded no spend and no confirm. The Noto input coins, any Noto lock, and the hook contract's Pente account states stay as they were on-chain. They stay available, because Paladin derives availability from indexed base-ledger spend and confirm records. The would-be outputs are never confirmed. Nothing is left locked, and nothing retries forever.

**Design rules for the guard** (inference from the code above unless stated):

- **Revert with a custom error that has 4 or more bytes of data.** Do not name it `NotoInvalidInput` or after any `Pente*` error, or Paladin re-runs the whole flow up to 3 more times. Upstream's test expects exactly 4 dispatches for `NotoInvalidInput`. A bare `revert()` is safe too: OpenZeppelin 5.4 turns empty revert data into `FailedCall()`, which has a 4-byte selector.
- **Emit the guard call before the prepared Noto call.** It fails sooner and gives a clearer reason. Upstream's test uses this order.
- **The guard runs only on the transition that carries the hook.** In DvP, `delegateLock` hands the lock to the `Atom`. `Atom.execute()` then calls Noto directly as the delegated spender, and no hook runs. To put a deadline on settlement, add the `TimeGuard` call as an `Atom` operation. A hook guard only checks the time when `prepareUnlock` or `delegateLock` lands. `handleDelegateUnlock` runs after the unlock is confirmed, so a guard there cannot stop the unlock.
- **A failed guard leaves a Noto lock where it was.** It is not stuck. The lock can still be used by any operation the hook allows. If the hook guards every way out of a lock (unlock, cancel, refund) with the same expiring window, the lock **is** stuck by design. Give the refund path the opposite window, `notBefore = deadline`.

**Verdict for #2's option D.** The guard pattern works on the fork as deployed. A guard revert costs one failed Besu transaction plus a failure receipt on both the Pente and the Noto transaction. It needs no manual cleanup. It has not been run end to end on this cluster.

## Evidence

Abbreviations:
- `paladin@559567e38:` = `https://github.com/LFDT-Paladin/paladin/blob/559567e38c386b8c89b1ae414fee6ce76dd3fe61/`
- `oz@5.4.0:` = `https://github.com/OpenZeppelin/openzeppelin-contracts/blob/v5.4.0/`

### 1. What the docs say

`paladin@559567e38:doc-site/docs/architecture/noto.md#L532-L542`: the hook decides whether the operation is allowed "and to trigger any additional custom policies and side-effects". Then: "Each hook should have one of two outcomes": emit `PenteExternalCall` with the prepared transaction, or revert. "Failure to trigger one of these two outcomes will result in undefined behavior." The section is identical at `v1.0.0`. Reading the code below, "undefined" covers a hook that does not emit the prepared call (inference). In that case the Pente transition succeeds and the Noto transaction is marked successful, but the Noto contract is never called. Extra calls are not what the warning is about.

### 2. Noto does not inspect hook output

| Step | Source |
|---|---|
| In hooks mode, `Prepare` builds the base-ledger Noto call, ABI-encodes it into `prepared = {contractAddress, encodedCall}`, and wraps `onMint(...)` as the transaction to prepare | `paladin@559567e38:domains/noto/internal/noto/handler_mint.go#L227-L290`; `hooks.go#L133-L136` |
| `wrapHookTransaction` turns it into a PRIVATE Pente `invoke(group, to, inputs)` | `noto.go#L1215-L1229` |
| No Noto source mentions `PenteExternalCall` or `ExternalCall` (`git grep -i externalcall 559567e38 -- domains/noto` returns nothing) | — |
| After the parent's dispatch commits, the coordinator submits the chained child into the sequencer as a new transaction | `core/go/internal/sequencer/coordinator/dispatch_loop.go#L170-L190` |
| The cluster template states that every Noto RD transfer runs a chained Pente hook on node1 | `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/network/deploy/gen/paladin/templates/paladin.yaml:196-197` |

### 3. Pente supports a list of external calls

| Step | Source |
|---|---|
| `parseExternalCalls` loops over **all** EVM logs and appends each `PenteExternalCall` to an `ArrayList` | `paladin@559567e38:domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java#L239-L256` |
| Assemble stores the list in domain data (`DomainData(contractAddress, externalCalls)`) | `PenteDomain.java#L258-L263` |
| Each endorser re-executes, re-parses the calls from its own logs, and signs an EIP-712 payload that includes them | `PenteDomain.java#L428-L440`; type `ExternalCall[]` at `PenteTransaction.java#L418-L445` |
| Prepare puts the list into `transition(txId, states, externalCalls, signatures)` | `PenteDomain.java#L468-L491` |
| On-chain: the transition hash covers every call (`_buildExternalCallsHash`). After the state updates and the `PenteTransition` event, it loops `_invokeExternal` over the array | `paladin@559567e38:solidity/contracts/domains/pente/PentePrivacyGroup.sol#L197-L203`, `#L206-L237` |
| `_invokeExternal` = `contractAddress.functionCall(encodedCall)`, after the `externalCallsEnabled` check | `PentePrivacyGroup.sol#L291-L299` |
| `functionCall` bubbles non-empty revert data as is. Empty revert data becomes `Errors.FailedCall()`. A call to an address with no code becomes `AddressEmptyCode` | `oz@5.4.0:contracts/utils/Address.sol#L62-L64`, `#L102-L147`. Lockfile pins `@openzeppelin/contracts` `5.4.0` (`paladin@559567e38:solidity/package-lock.json#L3353-L3355`) |
| Upstream precedent: `BondTracker.onMint` calls `_onMint` (prepared Noto call) and then emits a second call, `onIssue`, to the public tracker | `paladin@559567e38:solidity/contracts/private/BondTracker.sol#L115-L126`; also `#L139-L144` |

`PentePrivacyGroup.sol` is byte-identical between `v1.0.0` and `559567e38`. The fork does not touch it (`git diff --stat 559567e38 89e34e2c8`).

### 4. Upstream test of a hook plus a failing extra call

- `paladin@559567e38:solidity/contracts/testcontracts/NotoHooksRevertable.sol#L38-L56`: `_emitPreparedAndRevertable` emits `PenteExternalCall(revertableTarget, check())` **then** the prepared call. `_emitPreparedAndNotoInvalidInput` does the same with `checkNotoInvalidInput()`. Added in commit `33662a629` "noto hooks test" (2026-04-15).
- `solidity/contracts/testcontracts/RevertableTarget.sol#L11-L18`: `check()` runs `revert("Configured to fail")`. `checkNotoInvalidInput()` runs `revert NotoInvalidInput(bytes32(0))`.
- `test/internal/testsuite/noto_failable_hooks.go` (upstream `pldtest` suite, `test/README.md#L389-L415`) sends Noto `transfer`s. Expectations (`#L507-L603`):
  - `FAIL` (extra call reverts with `Error(string)`): `receipt.Success == false`, and `FailureMessage` contains "Configured to fail" (text or hex).
  - `INVALID_INPUT` (extra call reverts with `NotoInvalidInput`): failure with selector `8b8ff76e`, **and exactly 4 dispatches** in sequencer activity. That is 1 attempt plus 3 retries.
  - `REVERT` (hook reverts inside the private EVM): failure with "Configured to revert".
  - Informational, not counted as failures: `PenteInputNotAvailable` and `PD012256` (dependency failed) under load.

This is upstream's own scenario for #19. I found no evidence that it has run against the fork image or this cluster (`?`).

### 5. Failure path on the fork (sequencer at `559567e38` + fork patches)

| Step | Source |
|---|---|
| Private-transaction dispatch skips `eth_estimateGas` and uses the domain `defaultGasLimit`, so a guard that would revert is still mined and reverts on-chain. It is not rejected at submission. | `paladin@559567e38:core/go/internal/domainmgr/private_smart_contract.go#L476-L481` |
| Pente `defaultGasLimit` is the default, 4,000,000. The cluster sets 30,000,000 only for Zeto. | `core/go/internal/domainmgr/domain.go#L88`; `paladin.yaml:213-219` (noto/pente `config: {}` without gas), `:248` (zeto) |
| Besu returns revert data in receipts (`revert-reason-enabled=true`), and the block indexer keeps `revertReason` | `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/network/deploy/gen/besu/templates/config.toml:35`; `core/go/pkg/blockindexer/block_indexer.go#L663` |
| Coordinator `Dispatched` + `ConfirmedReverted`: record the revert, then go to `Pooled` / `PreAssembly_Blocked` if `guard_CanRetryRevert`, else to `Reverted` with `RevertTransactionInGrapher`, `NotifyOriginatorOfNonRetryableRevert`, `NotifyDependentsOfRevertedConfirmation`, `FinalizeNonRetryableRevert` | `core/go/internal/sequencer/coordinator/transaction/state_machine.go#L945-L979` |
| `canRetry = domain.IsBaseLedgerRevertRetryable(revertData) && revertCount <= baseLedgerRevertRetryThreshold` | `coordinator/transaction/confirming.go#L50-L97` |
| Threshold default 3. The cluster does not override it. | `config/pkg/pldconf/sequencermgr.go#L81`; `paladin.yaml:198-202` |
| Pente retryable only for `< 4` bytes or its three selectors | `PenteDomain.java#L56-L60`, `#L913-L928` |
| Noto retryable only for `NotoInvalidInput`. Unparseable data is non-retryable. | `domains/noto/internal/noto/noto.go#L146-L148`, `#L1478-L1493` |
| Non-retryable: `QueueTransactionFinalize` with `FailureMessage`, `RevertData` and `OnChain` writes the failure receipt. Locks are released (`ForgetTransactionAndLocks`). Entering `Reverted` also runs `ResetTransactionLocks` and `CascadeChainedDependencyFailure`. | `confirming.go#L169-L195`, `#L220-L238`, `#L266-L270`; `state_machine.go#L1028-L1033` |
| When the child's receipt is persisted, `FinalizeTransactions` looks up `chained_dispatches` and calls `HandleChainedTransactionOutcome(origTxID, receiptType, failureMessage, revertData, onChain)` after commit | `core/go/internal/txmgr/persisted_receipt.go#L193-L230` |
| `RT_FailedOnChainWithRevertData` becomes a `ConfirmedRevertedEvent{RevertReason, OnChain}` on the parent's coordinator. The parent then runs the same state machine with **Noto's** retry rule. | `core/go/internal/sequencer/sequencer.go#L698-L745` |
| The receipt failure text comes from `CalculateRevertError` over ABIs stored on the node. With no stored guard ABI the text is hex. The upstream test accepts both. | `persisted_receipt.go#L144-L154` |
| Availability is set from base-ledger confirm and spend records. A reverted transition writes neither, so inputs stay available and outputs stay unconfirmed. | `core/go/internal/statemgr/state_availability.go#L28-L51` |

**Fork patches** (`radityaaa43/paladin`, `559567e38..89e34e2c8`):
- `1d600fc6f` "give stuck private txs a failure receipt": after 20 consecutive **assemble** errors, the originator reports a revert. It also makes Zeto missing-lock a REVERT. It does not apply here: the guard path assembles fine and fails on-chain.
- `1953f5dff` / `ca2418e94` / `0da5af7b6` "prepare-only dispatch must not hold the flush": these cover `PREPARE_TRANSACTION` intents that never get a confirmation. They do not apply either: the Noto parent has a chained child, and the child has a public transaction, so both get confirmations. The only file in this path that the fork touches is `state_machine.go`, with one added action, `action_RecordPrepareOnlyDispatch`, on entry to `Dispatched`. The test commit says the prepare-only flag "is cleared on retryable revert (repool), non-retryable revert and chained dependency failure" (`ca2418e94`).

**Upstream `main` (`67b3c0cf3`) vs `559567e38`** for the same files:
- `RevertTransactionInGrapher` now calls `t.resetGrapherLocks` instead of `ForgetTransactionAndLocks`.
- `Pooled` gains add-to-pool and remove-from-pool actions.
- `persisted_receipt.go` also marks transactions `completed`.

None of these changes the retry or chained-outcome semantics. `PentePrivacyGroup.sol`, `PenteDomain.java` and the Noto retry rule are unchanged.

### 6. Where a time guard can and cannot act (DvP)

- `Atom.execute()` runs each operation with `functionCall` and reverts all of them if one fails (`paladin@559567e38:solidity/contracts/shared/Atom.sol#L60-L71`). A `TimeGuard.checkWindow(...)` operation in the Atom therefore makes the whole settlement fail after the deadline (inference, not tested).
- Once a lock is delegated (`spender != owner`), Noto accepts calls only from the spender. The notary path and the hook do not run at execution time (`solidity/contracts/domains/noto/Noto.sol#L95-L107`).
- `handleDelegateUnlock` is a follow-up hook transaction that Noto sends after it sees the unlock event (`domains/noto/internal/noto/events.go#L258-L286`). `INotoHooks` says it must never revert (prior note §1).

## Open questions (`?`)

- `?` Not run end to end on this cluster or the fork image. Upstream's `noto_failable_hooks` suite exists, but I found no record of a run against `89e34e2c8`. Running it, or a small TimeGuard variant, on the sandbox would close this.
- `?` Behaviour at `v1.0.0`. Its sequencer is the older design, and I did not trace its chained-failure routing. The cluster runs the `559567e38`-based fork, so this matters only if someone redeploys the stock `v1.0.0` image.
- `?` What exactly happens when a hook does **not** emit the prepared call ("undefined behavior"). Inference from §5: the Pente transition succeeds, the parent is marked successful, and the Noto contract is never called. Could the parent's input coins then stay held by the grapher's "detached locks" (`confirming.go#L35-L47`), since no spend record ever arrives? Not traced.
- `?` Gas: a guard call plus the Noto call under Pente's 4,000,000 default limit. This is expected to be fine (inference), but not measured. An out-of-gas on the **outer** transaction gives empty revert data, which Pente treats as retryable: up to 3 re-runs, then failure.
- `?` Whether the node that writes the parent's receipt always holds the parent's ABI-decoding context for a custom guard error. This affects only the readability of the receipt text, not the outcome.
