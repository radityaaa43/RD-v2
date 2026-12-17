# Non-member reach into BI-only Pente groups over the Paladin transport

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #33. Follows #31 (`docs/research/2026-12-17-rpc-authorization.md` on branch `research/rpc-authorization`) and #29 (`docs/research/2026-12-17-notary-identities.md` on branch `research/notary-identities`). Status: research input. Source reading only. Nothing was run against the cluster, and no message was sent to any node.

Sources:
- `L` = upstream Paladin at the fork base `559567e38`: `https://github.com/LFDT-Paladin/paladin/blob/559567e38c386b8c89b1ae414fee6ce76dd3fe61/`.
- `V` = upstream `v1.0.0`: `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`.
- Fork `89e34e2c8` (`radityaaa43/paladin`): `git diff --stat 559567e38 89e34e2c8` touches 14 files under `core/go/internal/sequencer`. None of them is a file cited below (`transport_client.go`, `coordinator/endorsing.go`, `coordinator/coordinating.go`, `coordinator/state_machine.go`, `originator/transaction/delegated.go`). The fork has no diff under `core/go/internal/transportmgr`, `domains/noto` or `domains/pente` (notary-availability research, §Versions). So `L` is what the cluster runs for everything below.
- `bp/` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/`.

Terms follow `GLOSSARY.md`. "BI's node" = node1, which hosts the notary and the BI-only hook groups. "Bank node" = any other registered Paladin node.

## Answer

**Partly, and enough that restricting BI's RPC to BI's own backend is not sufficient on its own.**

1. **Run and sign: yes.** Any registered peer can send BI's node an `EndorsementRequest` for any Pente group contract BI's node knows. BI's node then runs the Pente EVM endorsement and, if the result is consistent, signs it with the key of the identity named in the request. Nothing checks that the requesting node hosts a group member, or that it is a coordinator for the group (E3, E4).
   - What gets signed is not chosen by the requester as raw bytes. Pente computes the payload itself: an EIP-712 hash over the input, read, output and info state IDs, plus the external calls that BI's own EVM run produced (E4).
   - The EVM runs over state data and a signed transaction **supplied in the request**. Neither the core endorse path nor Pente's endorse checks that the supplied state data hashes to the state IDs being signed, or that those states exist on BI's node (E4). **Whether a bank node can turn this into a transition the chain accepts for a BI-only group, without holding the group's private state, is `?` 1.** This is the main open point. It needs a test on a non-production network, not more reading.
2. **Delegate a Pente transaction to BI's node: yes, with limits.** A bank node can delegate a transaction to BI's Pente coordinator, provided its `from` is an identity on the bank node. That check exists at `559567e38` but **not** at `v1.0.0` (E2). BI's coordinator then asks the bank node to assemble it, so the assembly result comes from the bank node. The outcome depends on the same endorsement checks as in point 1 (`?` 1).
3. **Make BI's node originate or assemble its own transactions for a peer: no.** BI's originator only answers `AssembleRequest` and `PreDispatchRequest` from the coordinator it delegated to (E5).
4. **Legitimate Noto path: bounded.** A bank delegates its Noto transfer to the notary node, which is the static coordinator. The notary checks the sender's signature, input ownership and amounts. It then builds the `onTransfer` hook call itself, with group, hook address and function fixed by the token config. The bank controls only its own transfer: `to`, `amount` and the free-form `data` bytes, which go to the hook unchanged. `sender` is the verified submitter (E6). **The bank cannot choose hook inputs beyond its own transfer. The one exception is `data`, which the hook must treat as untrusted.**
5. **Side effects that are not signing**, each `?` until tested:
   - Any `EndorsementRequest` adds the sender to BI's endorser candidates for that Pente contract, and records it as the active coordinator (E3, `?` 2).
   - Any peer can write a receipt for any transaction ID into BI's node (E7, `?` 3).

**The transport has no per-peer or per-message-type ACL.** The gRPC transport verifies that the peer's mTLS certificate matches a node registered on chain, and that is all (E1). The live `paladin.yaml` configures only port and address. Every Organization's node must reach BI's `:9000`, because Noto delegation to the notary needs it. So a network-level block is not an option.

### What a bank node can ask BI's node to do

"Checks" means what BI's node verifies about the *sender* before it acts. All senders are authenticated as *some* registered node (E1). Line numbers are `L` unless marked `V`.

| Component / message type | BI's node checks | Can lead to | Evidence |
|---|---|---|---|
| Sequencer `EndorsementRequest` | Proto well-formed, has a tx ID and an idempotency key. Block height within tolerance. Private state data not pending. **No check that the sender hosts a group member or is a coordinator candidate. No check that `Party` is a group member.** | BI runs domain `EndorseTransaction` and signs the domain-computed payload with `Party`'s key. The key is created on demand under `autoHDWallet`/`keySelector: .*`. The response goes back to the sender. For Pente this means an EVM run over request-supplied data (`?` 1). Also adds the sender to the endorser candidates (`?` 2). | `transport_client.go:883-943`; `coordinator/endorsing.go:246-320`; `coordinator/state_machine.go:102-128` (Idle) |
| Sequencer `DelegationRequest` | Each tx `from` must be on the sending node (`559567e38`). **`V` has no such check.** | BI's coordinator for that contract takes the tx, asks the sender to assemble it, gathers endorsements (BI's own included), prepares and submits it. For Noto this is the legitimate path (E6). For Pente, `?` 1. | `transport_client.go:721-789` (check `:760-769`); `V` `transport_client.go:417-452`; `coordinator/coordinating.go:183-187` |
| Sequencer `AssembleRequest`, `PreDispatchRequest` | Must come from the originator tx's current delegate | Nothing, unless the sender is the coordinator BI chose | `originator/transaction/delegated.go:80-104` |
| Sequencer `QueryAvailableStatesRequest`, `GetSpentStateIDsRequest` | Sequencer must already be loaded. Sender identity not checked further in the handler (`?` 4). | Read of the coordinator's ahead-of-chain state view (state IDs / availability). Read-only: no signing. | `transport_client.go:323-391` |
| Sequencer `HandoverRequest`, `CoordinatorHeartbeatNotification` | Sequencer loaded. Priority rules in the state machine. | Coordinator role changes (`?` 2). No signing. | `transport_client.go:561-594, 858-881` |
| Sequencer responses (`*Response`, `*Error`, `*Rejection`, `NonceAssigned`, `TransactionSubmitted`, `TransactionConfirmed`, `Dispatched`) | Matched against in-flight requests by ID | State-machine progress for BI's own in-flight txs. Not traced in depth (`?` 4). | `transport_client.go:38-102` |
| Reliable `StateDistribution` | State hash must match the ID (domain or default hashing) | A well-formed state is stored on BI's node. No signing. | `reliable_msg_handler.go:113-135, 243`; `statemgr/state.go:64-90`; `statemgr/abi_schema.go:372` |
| Reliable `PrivacyGroup` | Genesis parse and validation | A privacy group record is stored. No signing. | `reliable_msg_handler.go:136-148, 346`; `groupmgr/manager.go:360-376` |
| Reliable `PrivacyGroupMessage` | Parse. `Node` set from the sender. | The message is stored. No signing. | `reliable_msg_handler.go:149-157, 364` |
| Reliable `PreparedTransaction` | JSON parse | A prepared-transaction record is stored. Nothing is submitted. | `reliable_msg_handler.go:158-169, 312` |
| Reliable `Receipt` | Shape of the receipt only. **No check that the sender has any relation to the tx.** | A receipt (success or failure) is written for any tx ID (`?` 3) | `reliable_msg_handler.go:170-181, 304`; `txmgr/persisted_receipt.go:99-170` |
| Reliable `PublicTransactionSubmission`, `SequencingActivity` | Parse. Dispatcher / sequencing node forced to the sender. | Tracking records only | `reliable_msg_handler.go:182-212` |
| `IDENTITY_RESOLVER` | not traced (`?` 4) | Verifier lookups for BI's identities (addresses). Read-only. | `transport.go:193-210` |

## Evidence

### E1. Transport authentication: node identity only

- Receive path: the plugin passes `FromNode`. The manager parses the message and routes it on `msg.Component` to the reliable message handler, the sequencer or the identity resolver (`core/go/internal/transportmgr/transport.go:129-210`).
- `FromNode` is the verified certificate name (`transports/grpc/internal/grpctransport/grpc_transport.go:209`). The verifier takes exactly one peer cert, takes the name from the CN (or a `certSubjectMatcher`), fetches the node's registered transport details, and checks the cert against the registered issuers (`tls_verifier.go:141-200`). `directCertVerification` defaults to `true` (`config.go:35-45`).
- No allowlist of peers or message types exists in this path. The repo's transport config is `{"port": 9000, "address": "0.0.0.0"}` (`bp/network/deploy/gen/paladin/templates/paladin.yaml:173-182`).
- Consequence: every node in the registry (all four Organizations) is an authenticated sender for every message type above.

### E2. Delegation

- The handler builds a `PrivateTransaction` from each delegated entry. At `L` it rejects any entry whose `from` node differs from the sender: "a node may only delegate transactions whose From is one of its own identities" (`core/go/internal/sequencer/transport_client.go:760-769`). It then loads the sequencer and queues the event (`:782-788`). The coordinator accepts it (`coordinator/coordinating.go:183-187`).
- At `V` the same handler sets `Originator` from the payload `from` with no node check (`V` `core/go/internal/sequencer/transport_client.go:417-452`). The check came with upstream PR #1377 ("sequencer-msg-validation"), which is the fork-base merge commit `559567e38`.
- The coordinator sends `AssembleRequest` to the originator node (#29 E3: `coordinator/transaction/assembling.go:135-151`). For a delegated Pente tx, the assembly result therefore comes from the bank node.

### E3. Endorsement requests are served to any peer

- The handler copies the request's tx spec, verifiers, signatures, input/read/output/info states and attestation request into a `PrivateTransactionEndorseRequest`, plus `Party` and `FromNode` (`transport_client.go:883-943`). The comment says "Endorser is resolved by the coordinator goroutine via KeyManager".
- In `Idle` (also `Observing`, `Elect` and others), the state machine always runs `action_AddEndorsementRequestSenderToEndorserCandidates` in `COORDINATOR_ENDORSER` mode (Pente's mode). It then rejects only on block-height tolerance or pending private state data. Otherwise it sets the sender as the active coordinator and handles the request (`coordinator/state_machine.go:102-128`).
- `endorse` resolves `Party`'s key with `ResolveKeyNewDatabaseTX` (`coordinator/endorsing.go:251`), which creates it if missing under `autoHDWallet`/`.*` (#29 E4). It calls the domain (`:265`). On `SIGN` it checks only that the domain's endorser is on this node (`:291`). It then signs the domain-returned payload (`:298-302`) and sends the response to `FromNode`.
- `updateEndorserCandidates` adds new nodes to the candidate pool, recomputes the priority list and notifies the co-located originator (`coordinator/coordinating.go:204-235`).
- Same structure at `V`: `V` `coordinator/endorsing.go:143` (candidate update), `:168-227`.

### E4. What Pente endorsement verifies

- The core passes the request's states straight to the domain, with no ID/hash or existence check (`core/go/internal/domainmgr/private_smart_contract.go:350-394`).
- Pente `endorseTransaction` (`domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:362-452`):
  - It deserializes input and read accounts from each state's `StateDataJson`. It recovers the EVM transaction from the single info state, i.e. the signed raw transaction.
  - It re-executes the transaction, checks that every loaded account came from the supplied inputs and that the outputs match, then builds the EIP-712 payload from the state **IDs** and the external calls of its own run.
  - It does not compare data against IDs. It does not check that `from` is a member (#31 E4).
  - `validateStateHashes` is unsupported: "Pente uses the standard state hash generation of Paladin" (`:606-609`). In this codebase that hash check runs when states are *received* or *written* (`statemgr/state.go:64-90`; `statemgr/domain_query_context.go:253`). It is not on the endorse path read here.
- On chain, the transition checks endorsements and spends input IDs (#31 E4: `PentePrivacyGroup.sol:120-129, 158-204`). The chain sees only IDs.
- **`?` 1:** whether a request whose state data does not correspond to the IDs can still produce a BI signature that the chain accepts. Reading alone does not settle this: a hash check may exist in a layer not read here (for example inside `PersistedAccount`, `EndorsementAccountLoader` or the EIP-712 builder). Even with no check, the requester would still need valid unspent input IDs and a consistent transaction. Treat this as unverified, and as the item to test first.

### E5. Originator-side requests are bound to the chosen coordinator

- `validator_AssembleRequestFromCurrentDelegate` and `validator_PreDispatchRequestFromCurrentDelegate` reject a request whose sender is not `txn.currentDelegate` (`core/go/internal/sequencer/originator/transaction/delegated.go:80-104`).
- A peer can therefore not make BI's node assemble one of BI's own transactions, unless BI delegated to that peer. See `?` 2 for how a peer might become that coordinator.

### E6. The legitimate Noto path and its hook inputs

- Noto pins the coordinator to the notary's node (`domains/noto/internal/noto/noto.go:770`, `COORDINATOR_STATIC`). A bank's transfer arrives at BI's node as a `DelegationRequest` whose `from` is the bank's identity (E2).
- Notary endorsement (`handler_transfer_common.go:125-154`) checks amounts (`:136`), that `from` owns the inputs (`:139`) and the sender's signature over the encoded transfer (`:148`). The attestation plan is sender `SIGN` plus notary `ENDORSE` (`:121`).
- Prepare runs on the notary node. It requires the notary attestation from `NotaryLookup` (`:260-264`). It builds `TransferHookParams{Sender, From, To, Amount, Data, Prepared}`, with `Sender` the resolved verifier of `req.Transaction.From` (`:212-258`).
- `wrapHookTransaction` wraps it as a Pente `invoke` with `Group`, `To` and the function (`onTransfer`) taken from the token's config (`noto.go:1215-1229`). The chained private tx's `from` is the prepare signer (`core/go/internal/domainmgr/private_smart_contract.go:452-463`). Per upstream docs, hook `msg.sender` is the notary address (#29 E2).
- **So the bank chooses `to`, `amount` and `data` for its own transfer, and nothing else in the hook call.** `data` is arbitrary bytes passed to the hook as-is. The repo hooks must not base authorization on it (inference).

### E7. Receipts from peers

- `RMHMessageTypeReceipt` is parsed and handed to `FinalizeTransactions` (`reliable_msg_handler.go:170-181, 304`).
- `FinalizeTransactions` validates the receipt's shape and inserts it, with no check that the transaction exists locally, belongs to a domain the sender is part of, or was sent to that node (`core/go/internal/txmgr/persisted_receipt.go:99-170`).
- **`?` 3:** what happens on conflict with a receipt BI's node writes itself, and whether BI's backend could be misled about a hook or transfer outcome. Not traced.

## Open questions (`?`)

1. Can a non-member node's `EndorsementRequest` (or a Pente delegation it assembles itself) produce a BI endorsement that a `PentePrivacyGroup` transition accepts, for a BI-only group whose private state the node does not hold? It depends on whether state data is bound to state IDs on the endorse path (E4). **Proposed: its own ticket, a controlled test on a non-production network.**
2. In `COORDINATOR_ENDORSER` mode, can a non-member node, by sending endorsement requests or handover/heartbeat messages, become BI's active coordinator or rank above BI for a BI-only group? If so, BI's node would delegate its hook transactions to that node. That would expose hook inputs, and BI's node would then answer that node's `AssembleRequest` (E3, E5). **Proposed: its own ticket.**
3. Receipt injection (E7): conflict behavior and impact on BI's backend.
4. Not traced in depth: the identity resolver handler, state-view handlers, response handlers and the privacy group message validation in `groupmgr`. None of them signs anything, based on the dispatch code (`transport.go:193-210`, `transport_client.go:38-102`).

## Implications for the v2 "backend-only RPC, no OPA" idea (inference)

- Restricting BI's RPC to BI's backend closes the #31 paths (non-member `from` on node1, forged `sender`, deploy into a hook group). It does not cover the transport path above, which needs no RPC access.
- The transport cannot be closed to banks, because Noto delegation to the notary needs it (E1, E6).
- Possible fork-level controls, none built or tested:
  - Reject `EndorsementRequest` unless `FromNode` hosts a member of the group, or is a coordinator candidate, and `Party` is a group member.
  - Verify input/read state hashes, and their presence on the local node, before endorsing.
  - Ignore receipts for transactions the sender did not coordinate.
- Even with those controls, the hook contract fix from #31 (`msg.sender == notary`) still applies.
