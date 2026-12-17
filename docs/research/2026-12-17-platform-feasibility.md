# Platform feasibility from source

Date: 2026-12-17. Ticket: radityaaa43/RD-v2#58. Feeds #57 (validation gate separation) and the Gate A tests in #18. I read source only. Nothing ran against the cluster and I sent no transactions.

Sources:

- **`fork:`** = `radityaaa43/paladin` at `89e34e2c80f76f2001bab6d71e7f84c34c67f0fb`, https://github.com/radityaaa43/paladin/blob/89e34e2c8/
- **`v1.0.0:`** = upstream `LFDT-Paladin/paladin` tag `v1.0.0`, https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/
- **`repo:`** = sibling repo `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/`, read-only

Earlier research builds on unmerged branches: `research/notary-availability` (`docs/research/2026-12-17-notary-availability.md`, below "notary-availability") and `research/burn-mint-lock` (`docs/research/2026-12-17-burn-mint-lock.md`, below "burn-mint-lock"). I re-read every code claim used here at `fork:`.

Fork delta: 69 commits on top of the fork base `559567e38`. In the paths this note uses, only three change:

- the sequencer originator and coordinator: commits `1d600fc6`, `1953f5df`, `ca2418e9`, `0da5af7b`;
- `solidity/contracts/shared/Atom.sol`: the import of its reentrancy guard;
- Zeto.

`domains/noto`, `domains/pente`, `core/go/internal/statemgr`, `core/go/internal/domainmgr`, `core/go/pkg/blockindexer` and `Noto.sol` have no fork commits (`git log 559567e38..89e34e2c8 -- <paths>`). I found the same logic at `v1.0.0` for every Q3 and Q4 path cited below. The one exception is the state qualifier set (Q1).

## Answer

| # | Question | Answer | Confidence | Evidence (file:line) | Gate A test that confirms it |
|---|---|---|---|---|---|
| 1 | Historical Noto state at a past Besu block | **No native query.** State queries return only current status (`confirmed`, `unconfirmed`, `spent`, `all`). Confirm and spend records hold a transaction UUID, not a block number. Private calls, Pente's `pgroup_call` included, ignore the block option. **A deterministic projection by replay is feasible** on BI's notary node. Replay the six Noto V1 events of the contract, up to block B, in `(block, txIndex, logIndex)` order, and resolve the surviving state ids through `pstate_queryContractStates` with qualifier `all`. Inference: the hook mirror at B needs the same treatment, and it lags delegated spends. | High (no native query). Medium (projection: designed from source, not run) | `fork:sdk/go/pkg/pldapi/states.go:50-84`; `fork:core/go/internal/statemgr/state_status_qualifier.go:29-42`; `fork:core/go/db/migrations/postgres/000004_create_state_record_tables.up.sql:3-15`; `fork:core/go/internal/sequencer/sequencer.go:831-872`; `fork:domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:628-645`; `fork:solidity/contracts/domains/interfaces/INoto.sol:63-125`; `fork:core/go/pkg/blockindexer/block_indexer_rpc.go:36-46` | **T18-A**: run the replay projection on BI's node at a past block B. It must match a full state dump taken while the chain stood at B, and a second run must give a byte-identical result. |
| 2 | Undelegated lock cancellation by its owner | **The owner can't cancel alone, and no path works without BI's notary node.** There is no private `cancel` method. `unlock` on a prepared lock reverts on-chain: the `spendTxId` is pinned and the outputs are new. Two recovery paths exist, both through the notary and its hook: **(a)** `delegateLock` to the owner's own address, then the owner submits the receipt's `cancelCall` as a public transaction; **(b)** inference: a BI hook function that emits a `PenteExternalCall` to `Noto.cancelLock` with the prepared cancel args. Before delegation the Pente group is the spender. A lock created with plain `lock` and never prepared can still be released with `unlock` to the owner. | High (no private cancel; `unlock` reverts). Medium (path a: the on-chain checks allow it; not run). Low-medium (path b: inference) | `fork:domains/noto/internal/noto/handlers.go:60-92`; `fork:domains/noto/internal/noto/handler_lock.go:164`; `fork:domains/noto/internal/noto/handler_prepare_unlock.go:53,146`; `fork:domains/noto/internal/noto/handler_unlock.go:200-215`; `fork:solidity/contracts/domains/noto/Noto.sol:633-637,659-683,714-733`; `fork:solidity/contracts/domains/pente/PentePrivacyGroup.sol:158-205` | New **T16-A** variant (undelegated): prepare, then try `unlock` (expect a revert). Then path (a): delegate to self and call `cancelCall`. Then path (b): a hook-mediated `cancelLock`. Each must return the full amount to the owner with finality, and the mirror must match. **T33** covers the related upstream #1423. |
| 3 | `handleDelegateUnlock` replay after a BI node restart | **Exactly once, when BI's node returns**, as long as the event handler succeeds. The block indexer resumes from its persisted checkpoint. Three writes commit in one DB transaction: the Noto event handler, the `handleDelegateUnlock` private transaction it inserts, and the event-stream checkpoint. A crash before commit therefore replays the batch, and a crash after it finds the transaction already persisted, to be resumed. **Caveats:** (i) a handler error, such as missing state data, retries the whole batch forever and **stalls every Noto contract's event stream on BI's node**; (ii) a callback that reverts in the hook, or that hits 20 assemble errors in the fork, ends with a failure receipt and is never retried; (iii) the transaction carries no idempotency key. | High (exactly-once enqueue). Medium (execution outcome) | `fork:domains/noto/internal/noto/events.go:138-180,215-287`; `fork:core/go/internal/domainmgr/domain.go:181-184,833-865`; `fork:core/go/internal/domainmgr/event_indexer.go:225-290,327-337`; `fork:core/go/pkg/blockindexer/event_streams.go:756-806`; `fork:core/go/internal/sequencer/originator/transaction/assembling.go:30-32,137-158` | **T1** (atom executed while node1 is down; after restart, exactly one `handleDelegateUnlock` receipt per lock) and **T13-A**. Add a kill of node1 *during* catch-up: still exactly one callback transaction per `NotoLockSpent`. |
| 4 | Queued transactions after restart vs `RECONCILIATION_PENDING` | **They run first. A flag raised after restart cannot be relied on.** BI's sequencer resumes its own pending transactions as soon as the block indexer has loaded its last stored block. It waits for neither indexer catch-up nor the domain backlog. Bank-originated transactions are re-delegated to BI's static coordinator and run when transport returns, as the R2 live run showed. Paladin has no admission gate or pause. A barrier holds only if it **fails closed**: the flag is set before or while BI's node is down (inference: on a public guard contract that the hook calls), or BI's node starts with transaction resume disabled. | High (they run first). Medium (fail-closed barrier: inference) | `fork:core/go/internal/sequencer/sequencer.go:78-81,108-210`; `fork:core/go/pkg/blockindexer/block_indexer.go:183-200,258-265,312-336`; `fork:config/pkg/pldconf/sequencermgr.go:47-49,103-105`; `fork:domains/noto/internal/noto/noto.go:769-771`; `repo:findings/2026-11-24-r1-r2-r3-live.md:69-80` | **T26-A**, two runs: (1) record that queued BI-local and bank-originated transactions settle before any flag raised after restart; (2) the guard flag is set while node1 is down, and every queued mirror-dependent operation reverts while the `handleDelegateUnlock` backlog still applies. **T17-A** proves the guard revert mechanism. |

## 1. Historical Noto state at a past Besu block

### What the platform offers

- **State status qualifiers are current-status only.** Four exist: `confirmed` (a confirm record and no spend record), `unconfirmed`, `spent` and `all` (`fork:sdk/go/pkg/pldapi/states.go:57-66`). `UnmarshalJSON` rejects anything else (`:68-84`). The type comment says the set is "open to extension with forms … such as a reference to a particular point in the history of the chain" (`:50-52`), but no such form exists. The SQL filter only checks whether a confirm or spend record exists (`fork:core/go/internal/statemgr/state_status_qualifier.go:29-42`).
- `v1.0.0` also had `available` and a UUID qualifier (`v1.0.0:sdk/go/pkg/pldapi/states.go:54,73`). The UUID named an in-flight domain query context, not a block. Both were removed upstream before the fork base: commits `41e2f098` ("remove UUID support- domain query contexts no longer need to close") and `1c5be78b` ("remove available state").
- **Record tables have no block column.** `state_confirm_records`, `state_spend_records`, `state_read_records` and `state_info_records` hold `(domain_name, state, transaction UUID)` (`fork:core/go/db/migrations/postgres/000004_create_state_record_tables.up.sql:3-29`). The transaction UUID is the first 16 bytes of the on-chain Noto `txId` (`fork:core/go/internal/domainmgr/event_indexer.go:323`, `:457-466`).
- **The state RPCs** are `pstate_queryStates`, `pstate_queryContractStates`, `pstate_queryNullifiers`, `pstate_queryContractNullifiers` and a few schema and transfer calls. None takes a block (`fork:core/go/internal/statemgr/statestore_rpc.go:38-45`).
- **Private calls run against current state.** `PrivacyGroupEVMCall` embeds `PublicCallOptions.Block` (`fork:sdk/go/pkg/pldapi/privacy_group.go:93-99`, `fork:sdk/go/pkg/pldapi/public_tx.go:33-35`). But `CallPrivateSmartContract` builds a fresh domain query context and never reads `Block` (`fork:core/go/internal/sequencer/sequencer.go:831-872`). Pente's `execCall` loads accounts through `AssemblyAccountLoader` on that context (`fork:domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:628-645`). Its block context only sets the EVM's `block.number` and `block.timestamp`; it doesn't select historical state. So neither Noto `balanceOf` nor the hook mirror can be read at block B natively.
- **What does exist** is the block-indexer RPC surface: `bidx_queryIndexedEvents`, `bidx_getTransactionEventsByHash`, `bidx_decodeTransactionEvents`, `bidx_getConfirmedBlockHeight` and `bidx_getBlockByNumber` (`fork:core/go/pkg/blockindexer/block_indexer_rpc.go:36-46`). Indexed events carry `block_number`, `transaction_index` and `log_index`, and the catch-up query orders by exactly those columns (`fork:core/go/pkg/blockindexer/event_streams.go:810-830`).

### Minimum deterministic projection by replay

Inference, designed from the code above and not run. Run it on BI's node, which is the notary and receives every Noto state (notary-availability E4 and E5: states are distributed to `{notary, from, to}`).

1. **Fix B.** B is the highest Besu block whose timestamp is at or before the Record Date or Redemption cutoff, found from `bidx_getBlockByNumber`. Accept B only when B ≤ `bidx_getConfirmedBlockHeight` and the Noto domain event stream checkpoint is ≥ B. How to read that checkpoint over RPC: `?` 2.
2. **Event set.** For the Noto contract address, take every log at or below B with one of the six V1 signatures. All six carry their state ids in the event (`fork:solidity/contracts/domains/interfaces/INoto.sol:63-125`; Transfer emitted at `fork:solidity/contracts/domains/noto/Noto.sol:313`). The Noto domain applies the same rules to its own records (`fork:domains/noto/internal/noto/events.go:77-190`):

| Event | Spend | Create |
|---|---|---|
| `Transfer(txId, sender, inputs, outputs, …)`: transfer, mint, burn | `inputs` | `outputs` |
| `NotoLockCreated` | `inputs` | `outputs`, `contents` (locked coins), `newLockState` |
| `NotoLockUpdated` | `oldLockState` | `newLockState` (`contents` are only read) |
| `NotoLockSpent`, `NotoLockCancelled` | `inputs` (locked coins), `oldLockState` | `outputs` |
| `NotoLockDelegated` | `oldLockState` | `newLockState` |

3. **Order.** Sort by `(block_number, transaction_index, log_index)` from contract deployment to B. Decode each log with the Noto ABI (`bidx_decodeTransactionEvents` per transaction hash). Indexed events store no decoded data. Inference: decoding needs the Besu node to still serve those receipts.
4. **Fold.** Start from an empty set S. For each event, remove the spent ids from S and add the created ids. An id spent but never created, or created twice, is a projection error: stop.
5. **Resolve.** Look up every id in S with `pstate_queryContractStates` on the coin, locked-coin and lock-info schemas, with qualifier `all` and an `id IN (…)` filter. Ownership at B is:
   - coins: `owner → Σ amount`;
   - locked coins: the lock owner, which ADR-0010 requires;
   - lock-info states: open locks, with owner, spender and prepared or delegated status.

   Any id in S with no state data means the projection is incomplete and must fail. It must not count that id as zero.
6. **Determinism.** The input is canonical on-chain data plus content-addressed state data, since a state id is the hash of the state, so a re-run yields the same output.
7. **Reorg and finality.** QBFT gives immediate finality. The indexer default is `requiredConfirmations: 0` (`fork:config/pkg/pldconf/blockindexer.go:47`), so the indexer treats the head as confirmed. The guard in step 1 is enough. If Besu were ever run with a non-final consensus, B would need a confirmation depth: `?` 3.

A cheaper variant (inference): join `state_confirm_records.transaction` and `state_spend_records.transaction` to the block of the event whose `txId` matches (UUID = first 16 bytes). Owned at B means confirmed at or below B and not spent at or below B. This needs the same event decode, so it isn't simpler.

**Hook mirror at the same B (inference).** The mirror is private EVM state in the Pente group. It has the same limits: no historical call, so it needs a replay of Pente transitions or of the hook's private event logs from Pente receipts. It is also **not equal to Noto at B by design**:

- A delegated atom spend or cancel changes Noto with no hook call. The mirror only catches up when `handleDelegateUnlock` lands, which is later (§3).
- The reconciliation must therefore compare `NotoProjection(B)` against `MirrorProjection(B)` plus the `handleDelegateUnlock` effects still pending for `NotoLockSpent` and `NotoLockCancelled` events at or below B. Otherwise any atom settled just before B shows up as a mismatch.
- The upstream sample tracker also mishandles mint and burn locks (burn-mint-lock §2).

## 2. Undelegated lock cancellation

- **No private cancel.** Noto's private methods are `mint`, `transfer`, `transferFrom`, `burn`, `burnFrom`, `lock`/`createLock`, `unlock`, `createTransferLock`, `createMintLock`, `createBurnLock`, `prepareUnlock`, `prepareMintUnlock`, `prepareBurnUnlock` and `delegateLock` (`fork:domains/noto/internal/noto/handlers.go:60-92`). None cancels.
- **Which locks are prepared.**
  - A plain `lock` creates the lock with `SpendTxId` zero (`fork:domains/noto/internal/noto/handler_lock.go:164`).
  - `createTransferLock`, `createMintLock` and `createBurnLock` pin a `spendTxId` at creation (`handler_create_transfer_lock.go:171`, `handler_create_mint_lock.go:141`, `handler_create_burn_lock.go:157`).
  - Every `prepare*Unlock` pins a fresh `spendTxId` (`handler_prepare_unlock.go:53,146`; `handler_prepare_burn_unlock.go:166`; `handler_prepare_mint_unlock.go:147`).
  - A lock state with spend outputs but no `spendTxId` is invalid (`fork:domains/noto/internal/noto/locks.go:135-137`).
- **`unlock` can't release a prepared lock.** The handler sends `spendLock(lockId, {txId: <this transaction's id>, inputs, freshly assembled outputs})` (`fork:domains/noto/internal/noto/handler_unlock.go:200-215`). `_spendLock` reverts with `NotoInvalidTransaction` when the pinned `spendTxId` differs (`fork:solidity/contracts/domains/noto/Noto.sol:667-668`), and then with `NotoInvalidUnlockHash`, because new outputs never hash to the prepared commitment (`:671-682`). For a plain, never-prepared `lock`, `unlock` to the owner works: both checks are skipped when the commitments are zero.
- **Who may call `cancelLock`.** `cancelLock` is `onlySpender` (`Noto.sol:633-637`). Before delegation the spender is the notary, and in hooks mode the notary is the Pente group contract (notary-availability E3 and E4). `updateLock` (re-prepare) is allowed only while `owner == spender` (`Noto.sol:466-480`).
- **Path (a): delegate to self, then cancel.**
  - `delegateLock` requires both commitments to be set (`Noto.sol:725-727`). The notary checks that the sender owns the lock (`fork:domains/noto/internal/noto/handler_delegate_lock.go:172`), and any `newSpender` is allowed.
  - The owner delegates to its own Signing Identity address. It then submits the receipt's `cancelCall` (`fork:domains/noto/internal/noto/receipts.go:300-330`) as a public transaction.
  - Needs: the notary node and every hook-group node, which today means BI, for the `delegateLock`. The hook's `onDelegateLock` must allow it; the sample tracker just forwards (`fork:solidity/contracts/private/NotoTrackerERC20.sol:230-237`). After that, the owner's own node and Besu are enough.
  - Afterwards, BI's node runs `handleDelegateUnlock` because the spender is not the hook address (`events.go:163-168`), so the mirror updates later (§3).
- **Path (b), inference: a hook-mediated cancel.**
  - `PentePrivacyGroup._transition` runs `_invokeExternal` from the group contract (`fork:solidity/contracts/domains/pente/PentePrivacyGroup.sol:158-205`). The group is the spender of an undelegated lock, so a custom hook function can emit `PenteExternalCall(noto, cancelLock(lockId, cancelArgs, data))` with the prepared cancel args.
  - `handleDelegateUnlock` is skipped when the spender is the hook address (`events.go:167`). The same hook function must therefore update the mirror, which it can do atomically.
  - This is BI acting, not the owner. Because BI must act, it gives the "BI releases" row of a recovery table a concrete mechanism. Not supported by any upstream hook. Not tested.
- **Consequence for ADR-0013.** A prepared, undelegated lock is recoverable only while BI's notary node and hook group are up. While they are down, nobody can move it, not even its owner. Once delegated, only the delegate can move it (burn-mint-lock §4).

## 3. `handleDelegateUnlock` after a BI node restart

- **The trigger.** For a `NotoLockSpent` or `NotoLockCancelled` event, the notary node calls `handleNotaryPrivateUnlockV1` when it is the notary, the Noto runs in hooks mode, and the spender is not the hook group (`fork:domains/noto/internal/noto/events.go:138-180`). That call loads the lock, input and output states, and builds a `handleDelegateUnlock` Pente invoke from `NotaryLookup` through `Callbacks.SendTransaction` (`:215-287`). The request has **no idempotency key** (`:276-285`). The code carries a TODO: "this method should not be invoked directly on the event loop, but rather via a queue" (`:212-214`).
- **Same DB transaction.** `domain.SendTransaction` calls `txManager.SendTransactions(ctx, c.dbTX, …)` on the in-flight request's DB transaction (`fork:core/go/internal/domainmgr/domain.go:833-865`). That transaction belongs to the event batch: the domain registers `HandlerDBTX: d.handleEventBatch` (`domain.go:181-184`), and `handleEventBatchForContract` binds the request to that DB transaction (`fork:core/go/internal/domainmgr/event_indexer.go:327-337`). The block indexer runs the handler and `updateCheckpoint` in one `persistence.Transaction` (`fork:core/go/pkg/blockindexer/event_streams.go:790-806`, `:756-781`).
- **On restart.** The indexer restores its block checkpoint (`fork:core/go/pkg/blockindexer/block_indexer.go:312-336`). The event stream reads its own persisted checkpoint (`event_streams.go:469-495`) and catches up from `indexed_events` in order (`:810-830`). Events from blocks settled while BI was down are therefore delivered once BI indexes them.
- **Effect:** at most one committed callback transaction per event, and at least one after restart. That is exactly-once enqueue. The persisted private transaction is then resumed by the sequencer even across a further restart (§4).
- **Same at `v1.0.0`:**
  - the callback: `v1.0.0:domains/noto/internal/noto/events.go:151,199,260`;
  - the same-transaction insert: `v1.0.0:core/go/internal/domainmgr/domain.go:870`;
  - the checkpoint commit: `v1.0.0:core/go/pkg/blockindexer/event_streams.go:774-781`.

Caveats:

1. **A handler error blocks the stream.** `runBatch` retries with `retryable = true` and no cap (`event_streams.go:790-806`). If `handleNotaryPrivateUnlock` errors, for example `MsgMissingStateData` when BI lacks the output states (`events.go:235,243`), the batch never commits. The stream is named per domain, not per contract (`domain.go:178`). Inference: one bad event stops confirmations and callbacks for **every** Noto contract on BI's node.
2. **Execution is not guaranteed to succeed.** A revert in the hook is final and is not retried. Two known causes:
   - The upstream tracker underflows on mint locks and does nothing on burn locks (burn-mint-lock §2). Its `handleDelegateUnlock` is at `fork:solidity/contracts/private/NotoTrackerERC20.sol:239-250`.
   - Fork commit `1d600fc6` turns 20 consecutive assemble errors into a revert with a failure receipt (`fork:core/go/internal/sequencer/originator/transaction/assembling.go:30-32,137-158`).

   In both cases the mirror stays wrong until the backend repairs it.
3. **Finding the callbacks.** The backend sees these callbacks only as BI-originated Pente transactions with no idempotency key. It must find them through a receipt listener, which has a persisted per-listener checkpoint (`fork:core/go/internal/txmgr/receipt_listeners.go:59-66,633-650`), and map them to the lock by decoding `lockId` from the call. A failure receipt must count as unknown or a mismatch, never as done.
4. **Ordering.** The callbacks are created in event order. Inference: nothing found orders them against other Pente transactions in the same group, such as queued Noto hook calls (§4).

## 4. Queued transactions after restart

- **BI-local pending transactions resume immediately.**
  - `Start` calls `pollForIncompleteTransactions` (`fork:core/go/internal/sequencer/sequencer.go:78-81`). The poll waits only until `GetConfirmedBlockHeight` succeeds (`:117-131`), then resumes every pending private transaction ordered by `created` and repeats on a ticker (`:134-210`).
  - On restart `restoreCheckpoint` sets `highestConfirmedBlock` from the last stored block before any new block is read (`fork:core/go/pkg/blockindexer/block_indexer.go:183-200`, `:327-334`). `GetConfirmedBlockHeight` succeeds as soon as that is set (`:258-265`).
  - So resume starts **before** the indexer has caught up and before the domain event stream has processed the outage backlog, and long before the backend can act.
  - Same at `v1.0.0` (`v1.0.0:core/go/internal/sequencer/sequencer.go:80,109-142`; `v1.0.0:core/go/pkg/blockindexer/block_indexer.go:330`).
- **Bank-originated transactions run when transport returns.** Noto pins coordination and submission to the notary node: `COORDINATOR_STATIC` and `SUBMITTER_COORDINATOR` (`fork:domains/noto/internal/noto/noto.go:769-771`). The bank's originator keeps the transaction and re-delegates it to BI. Live R2 run: a transfer queued on node2 while node1 was down settled after node1 returned (`repo:findings/2026-11-24-r1-r2-r3-live.md:69-80`). BI's backend is not in that path.
- **No pause or admission gate.** I found none in the sequencer, the transaction manager or the RPCs. The fork's sequencer commits (`1953f5df`, `ca2418e9`, `0da5af7b`) concern prepare-only dispatch, not holding work back.
- **The only node-level knob is resume.**
  - `transactionResumePollInterval` (default `5m`), `transactionResumeMaxTransactions` (default `100000`) and `transactionResumePageSize` (`fork:config/pkg/pldconf/sequencermgr.go:47-49,103-105`). A non-positive interval disables resume with "Sequencer transaction resume disabled" (`sequencer.go:110-113`).
  - Disabling it holds back only BI-local transactions. It does nothing for bank-originated delegations or for new transactions, the `handleDelegateUnlock` backlog included. The backlog stays unaffected, which is what a barrier needs.
  - Inference: a two-phase start (resume off, reconcile, close the barrier, restart with resume on) is possible but operationally crude.
- **Consequence.** Raising `RECONCILIATION_PENDING` through a Pente transaction after BI returns races the queued Noto hook calls in the same group, with no ordering guarantee. Per ADR-0013 Considered Options, the "flag after restart" design is therefore not proven, and source says it fails.

**A fail-closed barrier (inference, for T26-A and T17-A).**

1. Put the flag in a small **public guard contract** on Besu. The hook checks it through a `PenteExternalCall` in the same transition. A guard revert then reverts the whole Noto operation at inclusion time, whatever the queue order. This is the pattern from `research/pente-timestamp`, and T17-A tests its mechanism.
2. The backend sets the flag **when it detects that BI's node is down**. It must send that public transaction through a Besu signing path that doesn't depend on BI's Paladin node.
3. Optionally, a lease: the guard fails closed when `block.number` exceeds the last heartbeat plus N. This covers the backend being down too. The lease must be checked in the public guard, not in the private EVM: there `block.number` is the originator's possibly stale indexer height (`research/pente-timestamp` §1).
4. The hook must **exempt `handleDelegateUnlock`** from the guard, or the backlog that the barrier waits for can never drain.
5. Queued operations then revert rather than wait. Banks resubmit after reopen under the same business idempotency keys (ADR-0013).

## Unknowns (`?`)

1. **Projection not run.** The replay in §1 hasn't been executed. Not checked either: whether BI's node holds state data for every id. The upstream #1423 unlock-input issue (T33) could leave ids that don't resolve.
2. **Domain stream checkpoint over RPC.** `event_streams.go:375` exposes `CheckpointBlock` in a status struct, but I didn't trace which RPC returns it for the internal domain stream. Without it, step 1 of the projection must use a proxy: wait until the Noto receipts at or below B are present.
3. **Reorg handling with non-final consensus.** Not checked. QBFT makes it moot for this sandbox.
4. **Delegate-to-self in a real hook.** Whether BI's production hook should allow `delegateLock` to the owner's own address, and whether the sibling repo's hooks do. Not checked.
5. **Hook-mediated `cancelLock`.** Path (b) has not been run. Open points: whether the Noto domain then indexes the cancel outputs as confirmed for the owner (`events.go:138-160` suggests yes), and whether `externalCallsEnabled` is set on the hook groups.
6. **Callback ordering after restart.** Whether `handleDelegateUnlock` callbacks and queued hook calls interleave within the Pente group's sequencer. Unknown. The barrier above makes it irrelevant.
7. **Disabled resume.** Whether pending BI-local transactions stay intact for the next restart with resume enabled. The code suggests yes, since they stay pending in the DB. Not tested.
