# Pente EVM timestamp and business-time semantics

Date: 2026-12-17. Ticket: #2. Track: `besu-noto-pente`. Builds on `docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md` §1, which left `block.timestamp` inside Pente as `?`. Source read at upstream `559567e38` (fork base), `v1.0.0` and `main` (2026-12-17). Nothing was run against the cluster: the API server at `127.0.0.1:6443` refused connections, so the live config was not checked.

## Answer

**What it is.** Inside Pente's ephemeral EVM, `block.number` and `block.timestamp` are the number and timestamp (Unix seconds) of the **latest base-ledger (Besu) block that the assembling node's block indexer had stored when it assembled the transaction**. The assembling node is the originator: the node that submitted the Pente transaction. The assembler writes both values into the transaction's `info` state. Every endorser re-executes with **those recorded values**, so all endorsers see the same `block.timestamp`.

**What endorsers do not check.** No endorser compares the recorded block number or timestamp with its own view of the chain. The base-ledger contract does not check them either: `info` states are hashed into the signed transition but are never checked on-chain. The value is therefore whatever the originator's node puts there. Nothing in the protocol stops a modified originator node from recording a past or future time. It is also always **earlier** than the block in which the transition finally lands, by an amount that has no on-chain bound.

**Verdict.** In a Noto hook, the chained Pente call is signed by the notary, which is BI in this sandbox. `block.timestamp` is then BI's node clock with extra steps. It is good enough for BI-trusted, coarse rules such as "Maturity reached" or a Record Date freeze, where BI is already the trusted notary and seconds of lag do not matter. It is **not** a neutral, authoritative business clock. Do not rely on it alone when the party that gains from bending time is the originator, or for exact cut-offs. Examples: Auction or lock expiry where a bank submits, and daily limits that a member's node could game.

**Recommended pattern (inference).** Keep business-time decisions in BI's backend and pass them as explicit inputs or state flags. Example: BI calls `setStatus(MATURED)` or `openRecordDateFreeze()`. Where a deadline must hold against every party, add a `PenteExternalCall` to a small public guard contract. The guard checks the real Besu `block.timestamp` at inclusion and reverts the whole transition if the time is outside the window. The QBFT validator set enforces it, not one node. This pattern has not been tested.

## Evidence

Abbreviation: `paladin@559567e38:` = `https://github.com/LFDT-Paladin/paladin/blob/559567e38c386b8c89b1ae414fee6ce76dd3fe61/`.

### 1. Where the block context comes from

| Step | Code | Source |
|---|---|---|
| The node builds a block context from its block indexer's highest stored block | `buildBlockContext` → `blockIndexer.GetLatestConfirmedBlockMetadata` → `{BlockNumber, BlockTimestamp}` | `paladin@559567e38:core/go/internal/domainmgr/private_smart_contract.go#L101-L110` |
| Called for assemble (and exec-call), on the originator. The comment says assemble is an originator-only operation that uses only local data. | `blockCtx, err := dc.buildBlockContext(ctx)`; passed in `AssembleTransactionRequest.BlockContext` and kept in `PostAssembly.BlockContext` | same file `#L217-L247` (assemble), `#L515-L530` (exec call) |
| "Latest confirmed" means the highest block the indexer has persisted. It is set after the DB write. | `highestConfirmedBlock ... // set after we persist blocks`; `GetLatestConfirmedBlockMetadata` returns it | `paladin@559567e38:core/go/pkg/blockindexer/block_indexer.go#L95`, `#L267-L273`; updates at `#L333`, `#L636`, `#L712` |
| The timestamp is the raw Ethereum block timestamp in seconds | `newHighestBlock.Timestamp = int64(block.Timestamp)`; `Timestamp: blocks[0].Timestamp.Time().Unix()` | `block_indexer.go#L333`, `#L636` |
| Default `requiredConfirmations` is 0, so the head block counts as "confirmed" | `RequiredConfirmations: confutil.P(0)` | `paladin@559567e38:config/pkg/pldconf/blockindexer.go#L47` |
| Proto meaning | `block_number`: "Base ledger block number at which this operation is performed"; `block_timestamp`: "Timestamp for the provided base ledger block number" | `paladin@559567e38:toolkit/proto/protos/to_domain.proto#L349-L352` |

### 2. How Pente uses it

| Step | Source |
|---|---|
| `PenteTransaction` takes `baseBlock` and `baseBlockTimestamp` from the block context (or 0 if it is absent) | `paladin@559567e38:domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteTransaction.java#L117-L124` |
| Assemble builds that `PenteTransaction` with the request's block context and runs the EVM | `.../pente/domain/PenteDomain.java#L287-L297` |
| The EVM gets a `VirtualBlockchain(blockNumber, blockTimestamp)` as `blockValues`. `getNumber()` and `getTimestamp()` return exactly these values. | `.../pente/evmrunner/EVMRunner.java#L72-L77`, `#L140`, `#L208`; `.../pente/evmstate/VirtualBlockchain.java#L33-L37`, `#L54-L62` |
| The assembler records `baseBlock` and `baseBlockTimestamp` in the `TransactionInputInfoState` info state. The state goes to every group member. | `PenteTransaction.java#L293-L307`, `#L357-L369`; schema `PenteConfiguration.java#L184-L193` |

### 3. Endorsers see the same value but do not validate it

- Endorse rebuilds the EVM transaction **from the info state**: `PenteEVMTransaction.buildFromInput(this, request.getInfo(0)...)`. It then re-executes. `PenteDomain.java#L376-L385`. `buildFromInput` takes `baseBlock` and `baseBlockTimestamp` from that state (`PenteEVMTransaction.java#L154-L183`), and `invokeEVM` uses them (`#L221-L224`).
- The endorser's own `request.getBlockContext()` goes only into a `PenteTransaction` (`PenteDomain.java#L380`). That object is used to build the EIP-712 endorsement payload, which covers state IDs and external calls (`PenteDomain.java#L428-L434`; `PenteTransaction.java#L418`). In the Pente Java source, nothing calls `getBaseBlock()` or `getBaseBlockTimestamp()` on that object, and nothing compares it with the recorded values. Search: `grep -rn "getBaseBlock" domains/pente/src/main/java` at `559567e38` returns only the getters and the assembler's write path.
- The coordinator also forwards the *assembler's* block context in the endorsement request: `BlockContext: t.pt.PostAssembly.AssembleResponse.GetBlockContext()` (`paladin@559567e38:core/go/internal/sequencer/coordinator/transaction/endorsing.go#L214`; `transport_client.go#L907`).
- On-chain, `info` hashes are part of the signed transition hash (`paladin@559567e38:solidity/contracts/domains/pente/PentePrivacyGroup.sol#L206-L221`). The docs say "info states will not be checked" (`paladin@559567e38:doc-site/docs/architecture/pente.md#L218`). `PentePrivacyGroup.sol` contains no `block.timestamp` or `block.number` check.
- The only bound on originator drift is a sequencer liveness check, not a validity check. The originator rejects an assemble request when its block height differs from the coordinator's by more than `blockHeightTolerance` (`paladin@559567e38:core/go/internal/sequencer/originator/transaction/assembling.go#L242-L248`). The coordinator rejects delegations on the same rule (`coordinator/inactive.go#L44-L53`). Default tolerance is 5 blocks (`config/pkg/pldconf/sequencermgr.go#L82`). This runs in node software that the originator operates, so it is not a guarantee against a dishonest originator.

**Consequence.** All endorsers execute with one identical `block.timestamp`, so endorsement is deterministic. Every member can audit the value afterwards because the info state is distributed to all of them. But the originator chooses the value, and no other party checks it at endorsement time.

### 4. Who the originator is for a Noto hook

- `msg.sender` in every hook is the resolved notary (`paladin@559567e38:doc-site/docs/architecture/noto.md#L544-L545`). The hook call is a chained Pente transaction that Noto's `Prepare` builds after the notary endorses (`domains/noto/internal/noto/handler_mint.go#L272-L289`, `noto.go#L1215`).
- Inference: the chained transaction is submitted from the notary's node, which is BI's node1 here. Its `block.timestamp` is therefore BI node1's indexer head. For a standalone private contract (for example a bank-to-BI subscription contract), the originator is whichever member's node submits that call.

### 5. Version history

- Before `v1.0.0-rc.8`, Pente did not feed the base-ledger timestamp. Commit `f57ce6b12` "use base ledger blockTimestamp in pente txs" (2026-03-09) added it, and the first tags that contain it are `v1.0.0-rc.8` and `v1.0.0`. The test `PenteDomainTests.testBlockTimestamp` deploys `TimestampTest.sol`, which only checks that the timestamp is between 2000 and 2100 (`paladin@559567e38:solidity/contracts/testcontracts/TimestampTest.sol#L5-L12`; `domains/pente/src/test/java/.../PenteDomainTests.java#L527-L574`).
- At `v1.0.0` the values travel differently. `buildTransactionSpecification` sets `BaseBlock` and `BaseBlockTimestamp` from `GetLatestConfirmedBlockMetadata` (`private_smart_contract.go#L109`, `#L138-L140` at `v1.0.0`), and `PenteTransaction` reads `tx.getBaseBlock()` (`PenteTransaction.java#L118-L119` at `v1.0.0`). The source is the same, and so is the endorser behaviour: re-execute from the info state. Between `v1.0.0` and `559567e38` the values moved into a separate `BlockContext` message.
- `559567e38` → `main`: `VirtualBlockchain.java`, `PenteEVMTransaction.java` and `PenteTransaction.java` have no diff. `EVMRunner.java` changes only the address used in log output. `private_smart_contract.go` changes only contract-config caching. `buildBlockContext` is unchanged.
- The cluster fork `radityaaa43/paladin@89e34e2c8` touches none of these files. `gh api .../compare/559567e38...89e34e2c8` lists 175 changed files: Zeto, sequencer prepare-flush, `Atom.sol` and Zeto contracts. No Pente, `domainmgr` or block-indexer file is in the list.

### 6. Other block values inside Pente (side findings)

| Opcode | Value | Source |
|---|---|---|
| `block.coinbase` | **a new random address per `EVMRunner` instance**. The assembler and each endorser get different values, so a contract that reads `coinbase` would fail endorsement (inference). | `EVMRunner.java#L66-L68`, `#L74`, `#L142` |
| `block.gaslimit` | `Long.MAX_VALUE` (`// TODO`) | `VirtualBlockchain.java#L36` |
| `blockhash(n)` | lookup returns `null` (`// TODO: lookup blocks`) | `VirtualBlockchain.java#L69-L72` |
| `block.prevrandao` / `difficulty` / `basefee` | `null` | `VirtualBlockchain.java#L39-L52` |

Do not use any of these in hook or private contract logic.

### 7. Cluster timing (from repo config, not live)

- Besu QBFT `blockperiodseconds: 2`, `requesttimeoutseconds: 4`; no `emptyblockperiodseconds` set (`Rupiah-Digital-Eksplorasi/platforms/besu-paladin/network/deploy/inputs/genesis.json:29-31`).
- Paladin nodes use a WebSocket base-ledger endpoint (`network/deploy/gen/paladin/templates/paladin.yaml:150-154`). The template does not override `blockIndexer` or `blockHeightTolerance`, so the defaults apply: 0 confirmations, tolerance 5.
- Inference: Pente `block.timestamp` is normally a few seconds behind wall-clock time when the transaction is assembled. It then falls further behind the block that includes the transition, by however long endorsement and dispatch take.

## Alternatives for a business clock

All rows are design inference. None has been tested.

| Option | How | Trust assumption | Fits |
|---|---|---|---|
| **A. Pente `block.timestamp` as is** | `require(block.timestamp >= maturityDate)` in the hook | The originator's node, which is BI for Noto hooks. Lags by seconds to minutes. The value can be audited afterwards from the info state. | Coarse rules where BI is the trusted party anyway |
| **B. Explicit, BI-set state** | BI's backend decides the business time (WIB calendar, holidays) and moves a private status: `setMatured()`, `openRecordDateFreeze(id)`, `closeAuction(id)`. Hooks gate on the status, not on the clock. | BI as operator. This matches how the upstream bond uses `setActive` as a BI action. | Maturity, Record Date, Auction close. Easiest to explain and replay. |
| **C. Time passed as a validated input** | The caller passes `asOf` (for example a business date). The hook checks it against stored windows and optionally `abs(asOf − block.timestamp) ≤ tolerance`. | The submitter. Nothing beyond A unless BI also signs `asOf` and the hook verifies the signature with `ecrecover`, which works in the private EVM. | Daily limits keyed by business date, where BI signs or submits |
| **D. Public guard via `PenteExternalCall`** | The hook or private contract also emits `PenteExternalCall(TimeGuard, checkWindow(notBefore, notAfter))`. The guard runs on Besu inside the same transaction as the transition (`PentePrivacyGroup.sol#L197-L203`, `#L291-L299`: `functionCall` reverts on failure) and checks the real `block.timestamp`. | The QBFT validators (one per org, 4 nodes). This is the strongest neutral clock available. The window bounds become public calldata. Failure shows up late, at base-ledger submission, after endorsement. | Auction or lock expiry, and any deadline a counterparty must not bend |
| **E. Public time oracle read from inside Pente** | Not possible directly. The private EVM loads only private account states: `AssemblyAccountLoader` and `EndorsementAccountLoader` (`PenteDomain.java#L295`, `#L384`). External calls are one-way side effects whose return values never reach the private EVM. An oracle would have to be mirrored into private state by an oracle identity's own Pente transaction. | The oracle signer plus that mirror's staleness | Not recommended |

Daily limits also need a day boundary in WIB (UTC+7) and a holiday calendar. The live OPA gateways already enforce daily limits, hours and holidays at the RPC layer (prior note §1, `network/opa/README.md:38-40`). Inference: keep daily limits in OPA or BI's backend, or use option C. Do not derive them from Pente `block.timestamp`.

## Open questions (`?`)

- `?` Does a Noto hook that emits a **second** `PenteExternalCall` (for example to a `TimeGuard`) next to the prepared Noto call work end to end? `noto.md#L532-L542` mentions "additional custom policies and side-effects" but also calls anything other than emit-or-revert "undefined behavior".
- `?` After a base-ledger revert of a Pente transition (option D), what state do Noto and Pente end up in on the fork: retry, failure receipt, or a stuck lock? The fork has failure-receipt patches (`fork-commits.md`), not checked here.
- `?` Live check: Besu block cadence when idle (empty blocks every 2 s?) and the live Paladin `blockIndexer` and `sequencerManager` config. The cluster API was unreachable.
- `?` Is the chained hook transaction always submitted from the notary's node, or can it run on another node? This is inferred from the notary-signed `msg.sender`, not traced through the sequencer.
- `?` What happens in the private EVM when a contract calls `blockhash` or reads `prevrandao`, given the `null` returns: a revert or a Java exception? Not tested.
