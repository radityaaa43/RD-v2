# Noto burn-lock, mint-lock and atomic execution

Date: 2026-12-17. Ticket: radityaaa43/RD-v2#4. Builds on `2026-12-17-rd-dfabi-sandbox-v2-research.md` (§2, §3, §6). That note's facts are not repeated here. Nothing here was run against the cluster.

## Answer

1. **On the base ledger, both paths work with hooks and an atom.** `createBurnLock` and `createMintLock` create a lock that is already prepared: the spend and cancel hashes and a pinned `spendTxId` are set at creation. `prepareBurnUnlock` and `prepareMintUnlock` re-prepare it. After `delegateLock(atom)`, the atom is the on-chain spender. An atom operation holding the receipt's `unlockCall` (`spendLock`) runs the burn or the mint, all or nothing with the other legs. Noto treats these locks like transfer locks, and no domain or `Noto.sol` code blocks them. In hooks mode the domain applies none of the basic-mode checks (`restrictMint`, `allowBurn`, `allowLock`), so the hook contract must enforce who may mint or burn.
2. **The breakage is in the private mirror of the upstream sample hooks, after the ledger has settled.** When a delegate spends or cancels a lock, the notary node sends a separate Pente transaction, `handleDelegateUnlock(recipients = outputs)`. The upstream `NotoTrackerERC20`/`NotoLocks` handle this wrongly for both kinds of lock:
   - **Mint lock:** the hook never records the lock. The delegated spend then underflows (`lock.amount == 0`) and reverts. The recipients' minted amount never reaches the mirror. This is the bug in `upstream-tickets.md` #2.
   - **Burn lock** (not in `upstream-tickets.md`): a burn spend has no outputs, so the hook gets no recipients. Nothing is burned on the mirror: the holder's balance, `totalSupply` and `lockedBalance` stay too high.
   - The repo's `BondTracker` has both bugs. It also leaves `onCreateBurnLock`/`onPrepareBurnUnlock` at the upstream defaults, so a burn lock skips the `burn > unsold` gate that `onBurn` applies.
3. **The bug is present at every ref checked:** `v1.0.0`, the fork base `559567e38`, the fork `89e34e2c8`, `v1.0.1-rc.2` and `main` (`67b3c0cf3`, 2026-12-15). `NotoTrackerERC20.sol`, `NotoLocks.sol`, `Noto.sol` and `INotoHooks.sol` are byte-identical in all of them. The upstream fix is **PR LFDT-Paladin/paladin#1392** ("Keep the Noto tracker example in step with Noto"). It fixes both the mint and the burn settlement, plus pending-balance, caller and direct-transfer gaps. It is **open and unmerged**, with review required and no reviews yet.
4. **Cancellation.**
   - **Before delegation**, the on-chain spender is the notary. In hooks mode that is the Pente group address. `Noto.sol` lets only the spender call `cancelLock`, and Noto has no private "cancel" method. A lock owner who wants out has two moves: re-prepare the lock with `prepare*Unlock`, or delegate it to their own address and submit `cancelCall` themselves. This is inference. A plain `unlock` of a prepared lock should revert, because `spendTxId` is pinned (inference, not tested).
   - **After delegation**, only the delegate can spend, cancel or re-delegate. The notary's `updateLock` reverts with `LockImmutable`.
   - **`cancelCall`** is `cancelLock(lockId, cancelArgs, data)`. It consumes the lock and its locked coins and creates the prepared cancel outputs. For a burn lock, the full amount goes back to the owner. For a mint lock, there are no outputs: nothing is minted and the lock is deleted.
   - **Upstream `Atom.cancel()` only sets a status flag.** It cannot call `cancelLock`, so legs delegated to a cancelled upstream atom stay stranded (inference). The repo's `RestrictedAtom` releases them.
5. **`burnFrom` plus a separate RD transfer is not the only fallback.**
   - **Atomic, with paths the repo already runs:** the holder transfer-locks the DFABI to BI's custodian, and BI locks RD to the holder, in one atom. BI then burns the received DFABI in a separate step that only BI controls.
   - **Fully atomic:** a burn-lock leg in the atom, once the tracker is fixed (a local port of PR #1392's burn and mint handling).
   - **Non-atomic:** the holder's own `burn`, or BI's `burnFrom` (hooks mode only), plus an RD transfer.

## Evidence

Citations: `paladin@559567e38:` = https://github.com/LFDT-Paladin/paladin/blob/559567e38/ (the fork base; for the files below the fork `89e34e2c8` and `main` are identical, see §5). `repo:` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/`.

### 1. Domain paths (`domains/noto/internal/noto/`)

**`createBurnLock`** (`handler_create_burn_lock.go`)
- Basic mode only checks `allowBurn`. In hooks mode, `checkAllowed` returns nil: `:64-72`.
- It spends the **sender's** coins (`:86`) and creates locked coins owned by the sender (`:99`). The remainder and the cancel outputs go to the `from` party (`:107`, `:118`).
- The private lock state has `Owner = Spender = sender`, no spend outputs, the cancel outputs and a fresh `spendTxId`: `:148-158`.
- The notary checks: inputs = locked + remainder, spend outputs total 0, cancel = locked amount, and the sender owns the inputs: `:232-244`.
- Base-ledger call: `createLock` (`:283`). In hooks mode it is wrapped in `onCreateBurnLock` with `Sender = From = sender` (`:325-335`), so the hook cannot tell the tx sender from the `from` party.

**`prepareBurnUnlock`** (`handler_prepare_burn_unlock.go`)
- The "sender must equal `from`" check runs in basic mode only: `:66-82`.
- The amount must equal the locked total exactly (`:123-126`). The cancel outputs go back to `from`, with no spend outputs.
- In V1 the notary requires the sender to be the private lock owner (`:236` → `locks.go:119-121`).
- Base-ledger call: `updateLock` (`:285`). Hook: `onPrepareBurnUnlock` with `Sender = From = from` (`:304`).

**`createMintLock`** (`handler_create_mint_lock.go`)
- Only basic mode with `restrictMint` limits it to the notary (`:56-66`). In hooks mode anyone may send it, and the hook must refuse.
- The lock has `Owner = Spender = sender`, the spend outputs are the recipients' new coins, and there are **no cancel outputs** (`:135-139`).
- The notary rejects any inputs, locked outputs or cancel outputs (`:210`). Hook: `onCreateMintLock` with `Sender = sender` (`:298`).

**`prepareMintUnlock`** (`handler_prepare_mint_unlock.go`)
- Basic mode checks `restrictMint` and `allowLock` (`:55-66`).
- Cancel outputs are always empty (`:145`). Hook: `onPrepareMintUnlock` (`:278`).

**`delegateLock`** (`handler_delegate_lock.go`)
- The new private lock state sets `Spender = delegate` (`:105`). The notary requires the sender to be the lock owner (`:166`).

**Receipts** (`receipts.go:258-330`)
- Any lock with a `spendTxId` gets `unlockCall` = `spendLock(lockId, {txId: spendTxId, inputs: locked IDs, outputs: SpendOutputs, data})` and `cancelCall` = `cancelLock(…, outputs: CancelOutputs …)` (`:308`, `:314`).
- The receipt fields are declared in `pkg/types/states.go:43-53`. The SDK exposes them as `unlockCall` and `cancelCall` (`sdk/typescript/src/interfaces/transaction.ts:171,174`).

**SDK.** `createMintLock`, `createBurnLock`, `prepareMintUnlock`, `prepareBurnUnlock`, `delegateLock`, `spendLock`, `cancelLock`, `encodeSpendLock` and `encodeCancelLock` are in `sdk/typescript/src/domains/noto.ts:411-606`. `createBurnLock` and `prepareBurnUnlock` take a `from` verifier.

### 2. `Noto.sol` lock model (`solidity/contracts/domains/noto/Noto.sol`)

- `createLock` is `onlyNotary`. It sets `lock.owner = lock.spender = msg.sender`, which is the notary, or the Pente group in hooks mode: `:408-428`.
- `updateLock` is `onlyNotary`. It reverts with `LockImmutable` when `owner != spender`, so a delegated lock cannot be re-prepared: `:466-480`.
- `spendLock` and `cancelLock` are `onlySpender`: `:594-598`, `:633-637`.
- `_spendLock`:
  - It requires `txId == options.spendTxId` when one is set (`:667`).
  - It requires the hash to equal the spend or cancel commitment, and it consumes every locked input.
  - It then deletes the lock: `:659-700`.
- `delegateLock` is `onlySpender`. It requires both commitments to be set and then sets `spender = newSpender`: `:714-733`.
- The docs say a delegate can hand the lock back by re-delegating to the owner. In V1 that owner address is the notary (`doc-site/docs/architecture/noto.md:625`).
- `noto.md:255,423` still say "re-delegate to the zero address" cancels a delegation. Inference: in V1 that leaves `spender = 0`, and then nobody can act on the lock (`requireSpender`). The text looks left over from V0 (`noto.md:632-640`).
- Private ABI (`solidity/contracts/domains/interfaces/INotoPrivate.sol`): `lock`, `unlock`, `createTransferLock`, `createMintLock`, `createBurnLock`, `prepareUnlock`, `prepareMintUnlock`, `prepareBurnUnlock`, `delegateLock`. **There is no private cancel.**

### 3. Delegated settlement into the hooks (`domains/noto/internal/noto/events.go`)

- For **both** `NotoLockSpent` and `NotoLockCancelled`, the notary node calls `handleNotaryPrivateUnlock`. It does so when it is the notary, the token is in hooks mode, and the spender is not the hook group address: `:138-172`.
- That function builds `recipients` from the unlock event's output coins and sends a **new** transaction, `handleDelegateUnlock`, from `NotaryLookup` to the hook group: `:215-287`.
- What the hook receives:
  - burn spend: no recipients;
  - burn cancel: one recipient (the owner, full amount);
  - mint spend: the minted recipients;
  - mint cancel: no recipients.

### 4. Upstream sample hooks (`solidity/contracts/private/`; identical in `repo:contracts/vendor/paladin-v1.0.0/`, checked with `diff`)

- `NotoTrackerERC20.onCreateMintLock` and `onPrepareMintUnlock` are `onlyNotary(sender)` and call only `_onPrepareUnlock`, never `_locks.onLock`: `:152-160`, `:207-215`.
- `onCreateBurnLock` calls `_locks.onLock(lockId, from, amount)`, then prepares with no recipients: `:217-228`.
- `handleDelegateUnlock` runs `from = ownerOf(lockId)`, then `_locks.handleDelegateUnlock`, then `_transfer(from, to, amount)` for each recipient: `:239-250`.
- In `NotoLocks.onUnlock`, `lock.amount -= recipients[i].amount` (`:44-48`).
  - Mint lock: `amount == 0`, so the subtraction reverts.
  - Burn spend: there are no recipients, so it does nothing. `_burn` is never called, and `lockedBalance[from]` stays raised (`:37`).
- **Inference.** Adding `_locks.onLock` to the mint hooks, as `upstream-tickets.md` #2 implies, is not enough on its own. With `from = address(0)`, OpenZeppelin `_transfer` reverts on a zero sender. With `from = notary`, it moves the notary's mirror balance. Settlement has to `_mint`, and that is what PR #1392 does with its per-lock `spendKind` (Transfer/Mint/Burn).
- The repo's `BondTracker` overrides only the mint-lock hooks: it adds a custodian-only recipient check and still makes no `onLock` call (`repo:contracts/src/BondTracker.sol:460-485`).
  - Its `handleDelegateUnlock` (`:500-575`) inlines the same `ownerOf`, `handleDelegateUnlock` and `_transfer` steps. Inference: so it has the same mint underflow and the same burn no-op.
  - Its burn-cancel fallback (`:532-540`) does accept the burn **cancel** shape.
- `BondTracker.onBurn` gates burns during a distribution (`burn > unsold`, `:287-308`). `onCreateBurnLock` and `onPrepareBurnUnlock` are not overridden, so a burn lock bypasses that gate (inference).
- RD's cash tracker is the plain upstream `NotoTrackerERC20` (`repo:bond/src/helpers/erc20tracker.ts:20`, `repo:bond/src/index.ts:124`).
- `examples/spend-lock-tokens/src/create-mint-lock.ts:81` uses `notaryMode: "basic"`, so no hook runs. `upstream-tickets.md` #2 says this example "would hit the revert". That is not correct: the example runs no hook, so it does not reach the revert.

### 5. Versions and upstream status

- Checked with `git diff` in a fresh clone of `LFDT-Paladin/paladin`, with the fork commit imported from the local fork checkout.
- `Noto.sol`, `NotoTrackerERC20.sol`, `NotoLocks.sol`, `INotoHooks.sol`, `INotoPrivate.sol`, `noto.md` and the SDK `noto.ts` are identical at `v1.0.0`, `559567e38`, `89e34e2c8`, `v1.0.1-rc.1`, `v1.0.1-rc.2` and `main` `67b3c0cf3`.
- The fork's `shared/Atom.sol` differs from upstream only in its OpenZeppelin reentrancy-guard import.
- The Go handlers changed between `v1.0.0` and `559567e38`: typed errors, nullifier specs on remainder and cancel outputs (nullifier variant only), and `StateQueryContext` passed into `buildPrepareUnlockParams`.
- From `559567e38` to `main`, the handlers above are identical. The only change in this area is `handler_unlock.go`, which now filters the locked-coin schema.
- PR #1392: https://github.com/LFDT-Paladin/paladin/pull/1392. Opened 2026-10-28, last updated 2026-12-02. State OPEN, `reviewDecision: REVIEW_REQUIRED`, 0 reviews. It changes `NotoTrackerERC20.sol`, `NotoLocks.sol` and `BondTracker.sol`, adds tests, and **changes the `NotoTrackerERC20` constructor** (notary address) and the return value of `NotoLocks.getLock`.
- Searching upstream issues and PRs for "mint lock", "burn lock", `createMintLock`, `handleDelegateUnlock` and `onCreateMintLock` found nothing else relevant. Issue #701 ("Tokens should support minting/burning locked tokens") is closed.

### 6. Test coverage upstream

- `domains/integration-test/noto_test.go`: `TestNotoCreateMintLock` (`:655`), `TestNotoCreateBurnLock` (`:746-863`), `TestNotoPrepareMintUnlock` (`:865`) and `TestNotoPrepareBurnUnlock` (`:988`).
- These tests deploy with `helpers.DeployNoto(..., notary, nil)`, which is **basic mode with no hooks**. They delegate to the holder's own key, then call `spendLock` publicly (`:824-850`). This is the "delegate to self, then submit the call" pattern for an owner.
- No upstream test runs a burn or mint lock through Pente hooks or an atom. PR #1392 adds `test/internal/testsuite/noto_pente_tracker.go` for that.

### 7. Atom and cancellation

- Upstream `Atom.execute()` makes each operation call (`shared/Atom.sol@v1.0.0:60-71`), so `msg.sender` is the atom, which satisfies `onlySpender`. Mint-lock legs have `lockedStateCount = 0` and zero inputs, which `_spendLock` accepts.
- `Atom.cancel()` (`:102-108`) only sets `status = Cancelled`. No function on the atom can call `cancelLock` or `delegateLock`, so a delegated leg cannot be recovered (inference).
- `repo:contracts/src/RestrictedAtom.sol` stores cancel operations (`:101,131`). `cancel()` and `retryRelease()` call each leg's `cancelCall` (`:219-276`).

### 8. Non-atomic and atomic fallbacks

- `burnFrom` is rejected in basic mode (`handler_burn_from.go:48-49`), so it is a hooks-mode-only operation, enforced by the hook.
- Bank gateways deny `burnFrom` (prior note §4, `network/opa/README.md:38`). It is therefore an operation run by BI.
- Alternatives, with inference marked:

| Option | Atomic? | Status |
|---|---|---|
| Holder transfer-locks DFABI to custodian + BI locks RD to holder, one atom; BI `burn`s afterwards | DvP atomic; burn is a separate BI step | Uses the transfer-lock path the repo runs today (prior note §2) |
| Burn-lock leg (holder) + RD lock leg (BI) in one atom | Fully atomic | Ledger side works; tracker needs PR #1392's burn handling ported, and `BondTracker` needs burn-lock gates |
| `burnFrom` (BI) + RD `transfer` | Not atomic | Works in hooks mode |
| Holder `burn` + RD `transfer` | Not atomic | Works; holder-initiated |

## Unverified (`?`)

- `?` Whether the notary's own `unlock` of a prepared burn or mint lock reverts on-chain. The inference comes from `Noto.sol:667` and `handler_unlock.go`, which uses its own tx id, but no test checks it.
- `?` What Paladin does when `handleDelegateUnlock` reverts inside Pente: whether it gives a failed receipt, retries or blocks. `handleNotaryPrivateUnlock` returns an error only if submission fails (`events.go:276-286`), and an error there fails the event batch (`:168-171`). The behaviour on the fork, which has failure-receipt patches, has not been tested.
- `?` `createBurnLock` with `from` ≠ sender. The domain sends the sender's remainder and the cancel outputs to `from` (`handler_create_burn_lock.go:107,118`), while the hook sees `from = sender` (`:328`). This looks unintended. Callers should pass `from` = sender. Upstream has no test for this case.
- `?` Whether PR #1392 will merge in this form, and whether it will reach a `v1.0.1` final.
- `?` A live end-to-end run of a burn-lock leg or a mint-lock leg through an atom on this cluster. Not done.
- `?` Whether the `?` on node1's image in the prior note matters here. It does not appear to: the contracts are identical across all refs.

## Sources

- Upstream: https://github.com/LFDT-Paladin/paladin at `v1.0.0`, `559567e38`, `v1.0.1-rc.2`, `main` `67b3c0cf3`. Files: `domains/noto/internal/noto/{handler_create_burn_lock,handler_prepare_burn_unlock,handler_create_mint_lock,handler_prepare_mint_unlock,handler_delegate_lock,handler_unlock,handler_unlock_common,handler_burn_from,handlers,locks,events,receipts}.go`, `domains/noto/pkg/types/{abi,states}.go`, `solidity/contracts/domains/noto/Noto.sol`, `solidity/contracts/domains/interfaces/{INotoHooks,INotoPrivate}.sol`, `solidity/contracts/private/{NotoTrackerERC20,NotoLocks}.sol`, `solidity/contracts/shared/Atom.sol`, `sdk/typescript/src/domains/noto.ts`, `doc-site/docs/architecture/noto.md` (site https://lfdt-paladin.github.io/paladin/head/architecture/noto/), `domains/integration-test/noto_test.go`, `examples/spend-lock-tokens/src/create-mint-lock.ts`.
- Fork: `radityaaa43/paladin` at `89e34e2c8` (local checkout `~/eksplorasi-paladin/build-v1/paladin`).
- Upstream PR https://github.com/LFDT-Paladin/paladin/pull/1392 and issue https://github.com/LFDT-Paladin/paladin/issues/701.
- Repo: `noto-pente/upstream-tickets.md`, `contracts/src/{BondTracker,RestrictedAtom}.sol`, `contracts/vendor/paladin-v1.0.0/`, `bond/src/index.ts`, `bond/src/helpers/erc20tracker.ts`.
