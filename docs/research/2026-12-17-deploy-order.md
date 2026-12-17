# Noto-hook deployment order and activation gating

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #38. Follows the round-1 decisions on #10 (option B, immutable binding; deployment saga `DRAFT → … → DEPLOYED → ACTIVE`). Builds on #29 (`docs/research/2026-12-17-notary-identities.md`, branch `research/notary-identities`), #19 (`docs/research/2026-12-17-hook-external-calls.md`, branch `research/hook-external-calls`) and #31 (`docs/research/2026-12-17-rpc-authorization.md`, branch `research/rpc-authorization`). Status: research input. Source reading only. Nothing was run, and the cluster was not contacted.

Sources:
- `F` = the cluster fork `radityaaa43/paladin@89e34e2c8`.
  - In the fork's history, nothing under `domains/noto`, `domains/pente`, `solidity/contracts/domains/{noto,pente,interfaces}` or `solidity/contracts/private` changes after the fork base `559567e38` (`git log 559567e38..89e34e2c8 -- <those paths>` is empty).
- `V` = upstream `LFDT-Paladin/paladin` tag `v1.0.0` (`6d4b91343`). `v1.0.0` is not an ancestor of the fork. The files cited below are identical at `V` for the Solidity (`Noto.sol`, `NotoFactory.sol`, `INotoHooks.sol`, `PenteFactory.sol`, `PentePrivacyGroup.sol`; `git diff v1.0.0 89e34e2c8` on them is empty). The Go and Java deploy code differs only by refactors with the same behavior (for example, `noto.go` `InitDeploy` is at `V:566` and `PrepareDeploy` at `V:605`. The hooks-mode notary swap is at `V:645`, the signer choice at `V:652`, the non-local signer check at `V sequencer.go:285`, and the idempotency clash at `V transaction_submission.go:592`).
- `bp/` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/` at `bfbb390`.

Terms follow `GLOSSARY.md`. Identity names other than `bi.asset.registrar` (for example `bi.asset.deployer`, `bi.asset.admin`, `srbi-001.notary`) are placeholders proposed here.

## Answer

**There is no real cycle.**
- Noto takes the hook at construction: the Pente group's public address, the hook's private address, and the group's salt and members. It never changes them afterwards.
- The hook does not need the Noto address to be deployed. Noto passes its own address to every hook call as `prepared.contractAddress`.
- So the order is: group → hook (and module) → Noto. Then comes one **set-once bind** that tells the hook which Noto it serves. This is defense-in-depth, not a Paladin requirement.
- Predicting the Noto address is not viable. `NotoFactory` uses plain `CREATE` on a factory that every deployer on the chain shares.

**Deploy order for one Asset Instance** (all on BI's node, node1). The "signs" column gives the base-ledger key that pays and submits, and the `msg.sender` the contracts see.

| # | Step | Paladin call | Base-ledger signer | Who the contract sees | Saga status |
|---|---|---|---|---|---|
| 0 | Resolve the dedicated notary identity, e.g. `srbi-001.notary@node1`, to its address (no transaction) | `ptx_resolveVerifier` | none | — | `DEPLOYING` |
| 1 | Create the BI-only Pente group with `externalCallsEnabled: true` and the Series id in `name`/`properties` | `pgroup_createGroup` with `transactionOptions.idempotencyKey` | random `pente.deploy.<uuid>` key. The cluster sets no `fixedSigningIdentity` | — (factory call) | `DEPLOYING` |
| 2 | Deploy the core hook into the group. Constructor args: notary address, minting address, admin address, registry address, Asset Instance id, and optionally the module. Status starts at `DEPLOYED` (inactive) | `pgroup_sendTransaction` (bytecode, no `to`) with `idempotencyKey`, `from: bi.asset.deployer` | group endorser key (Pente coordinator) | `msg.sender` = `bi.asset.deployer` | `DEPLOYING` |
| 2b | Deploy the Contract Module and bind it to the core hook (see "Module" below) | `pgroup_sendTransaction` | group endorser key | `bi.asset.deployer` | `DEPLOYING` |
| 3 | Deploy Noto: `notary: "srbi-001.notary@node1"`, `notaryMode: "hooks"`, `options.hooks = {publicAddress: <group address>, privateAddress: <hook>, privateGroup: {salt, members}}` | `ptx_sendTransaction` type `private`, domain `noto`, with `idempotencyKey`, `from: bi.asset.deployer` (not used by Noto) | random `noto.deploy.<uuid>` key | factory → proxy. `Noto.notary` = group address | `DEPLOYING` |
| 4 | Verify Noto's config off chain: hook address, group, `notaryLookup`. Then bind `hook.bindNoto(noto)` once | `domain_getSmartContractByAddress`, then `pgroup_sendTransaction` | group endorser key | `bi.asset.admin` | `DEPLOYING` |
| 5 | Load private policy: eligibility, supply cap, Denomination, limits, CID/version mirror | `pgroup_sendTransaction` (one or more) | group endorser key | `bi.asset.admin` | `DEPLOYING` |
| 6 | Register in `AssetRegistry`: Series code, Noto, group address (as the instance's status writer), CID and version, module version, status `DEPLOYED` | `ptx_sendTransaction` type `public` | `bi.asset.registrar` | `bi.asset.registrar` | `DEPLOYED` |
| 7 | **Activate**: `hook.activate()` sets private status `ACTIVE` and emits `PenteExternalCall(registry, activate(instanceId))` in the same transition | `pgroup_sendTransaction` | group endorser key | hook: `bi.asset.admin`. Registry: group address | `ACTIVE` |

**Who deploys, and can it differ from the notary? Yes.**
- The notary identity signs nothing during deployment. Noto only resolves its address, and in hooks mode it replaces that address on chain with the group address. It stores the lookup string, which later pins the coordinator.
- Noto and Pente deploys are signed by a random per-deploy key (`<domain>.deploy.<uuid>`) unless the domain sets `fixedSigningIdentity`, and the cluster does not set it.
- The `from` of a Noto deploy is passed to the domain but not used.
- One constraint: upstream's `NotoTrackerERC20` sets `_notary = msg.sender` in its constructor. With that pattern the hook deployer *must* be the notary. The RD core hook must take the notary address as a constructor argument instead.

**Activation gating: yes, and it can be one atomic step.**
- In hooks mode, every state-changing Noto domain operation runs through the hook. That covers mint, transfer, burn, lock, the create-lock variants, unlock, the prepare-unlock variants and delegate-lock.
- Noto applies no checks of its own in hooks mode. So a core hook whose every `on*` callback reverts unless `status == ACTIVE` makes the instance unusable until activation.
- No lock can exist before activation. So the delegated-spender paths that skip the hook (`spendLock`, `cancelLock`, `delegateLock` by a spender) have nothing to act on.
- Activation can set the registry status in the same Besu transaction. The hook's `activate()` changes private status and emits a `PenteExternalCall` to `AssetRegistry`. `PentePrivacyGroup.transition` runs it after the state updates. If the registry reverts (wrong status, a second active instance for the Series), the whole transition reverts, private status included (#19).
- The repo already runs this pattern: `BondTracker.setActive()` mirrors private status to `BondTrackerPublic`, which is owned by the group address.
- The cost: `AssetRegistry` must accept the status change from the **group address** registered for that instance. On that path it cannot require `bi.asset.registrar`, because the caller is the group contract.

**Detecting a deployed-but-unregistered instance.** Use Paladin idempotency keys derived from the Series and step, for example `series:<id>:v<n>:group`. Add a saga record per step, and enforce uniqueness in the registry:
- Every deploy call (`pgroup_createGroup`, `pgroup_sendTransaction`, `ptx_sendTransaction`) accepts an `idempotencyKey`. A retry with the same key fails with `PD012220 idempotencyKey already used by submitted transaction <id>`, and `ptx_getTransactionByIdempotencyKey` returns the original. Its receipt gives the address. So a crash between "submitted" and "recorded" never creates a second group, hook or Noto, as long as the saga reuses the key.
- Without the key, a retry *does* create a second group: `pgroup_createGroup` always draws a random genesis salt.
- `AssetRegistry` refuses a second registration, and a second `ACTIVE`, for one Series code while an earlier instance is not `ABANDONED`. This holds even if the backend's database is lost, because the registry check is on chain.
- An orphan is any group, hook or Noto whose idempotency key or Series property matches but which has no registry entry. It stays inactive by construction, because its hook was never activated. It can be abandoned (marked in the saga) without on-chain cleanup.

## Evidence

### E1. Noto takes the hook at deploy, fixed for life

- `InitDeploy` requires `options.hooks.publicAddress`, and, unless `devUsePublicHooks`, `privateAddress` and `privateGroup` (`F domains/noto/internal/noto/noto.go:569-595`). It only checks that they are present. It does not check that the group or hook exists.
- `PrepareDeploy` copies `PrivateAddress` and `PrivateGroup` into the deploy data and replaces the on-chain notary with `hooks.PublicAddress` (`noto.go:646-651`). It calls `NotoFactory.deploy` or `deployImplementation` (`noto.go:664-707`). The cluster runs `factoryVersion: 2` (`bp/network/deploy/gen/paladin/templates/paladin.yaml:215`).
- `NotoFactory._deploy` creates an `ERC1967Proxy` with `Noto.initialize(name, symbol, notary)` and emits `PaladinRegisterSmartContract_V0(txId, instance, buildConfig(data))` (`F solidity/contracts/domains/noto/NotoFactory.sol:93-113`). `Noto.initialize` stores only name, symbol and notary (`Noto.sol:126-135`). The hook address and group live only in the registration event's config data.
- `InitContract` decodes that config on every node into `Options.Hooks` (`noto.go:718-771`). No Noto function or RPC rewrites it (inference: `Noto.sol` has no setter for config data, and the domain reads it from the registration event).
- The hook call goes to exactly that stored address: `wrapHookTransaction` builds a Pente `invoke` to `Hooks.PrivateGroup` / `Hooks.PrivateAddress` (`noto.go:1215-1229`).
- **Consequence: Noto must be deployed after the hook.** If Noto points at an address in the group that has no code yet, the Pente call succeeds with no `PenteExternalCall`. #19 §1 describes that "undefined" outcome: the Noto transaction is marked successful, but the Noto contract is never called (inference). That rules out deploying Noto first against a predicted hook address.

### E2. The hook does not need the Noto address to be deployed

- `INotoHooks` passes `PreparedTransaction {contractAddress, encodedCall}` to every callback (`F solidity/contracts/domains/interfaces/INotoHooks.sol:15-18, 25-124`). Upstream hooks emit `PenteExternalCall(prepared.contractAddress, prepared.encodedCall)` without storing a Noto address (`F solidity/contracts/private/NotoTrackerERC20.sol:46` and others).
- Why bind anyway (inference): any Noto deployed with the same `notary` lookup and the same hook address would also be served by this hook. Its mints would count against this Series' private supply cap and limits. A set-once `bindNoto` plus `require(prepared.contractAddress == noto)` closes that. Before the bind, `status != ACTIVE` already makes every callback revert, so the window is harmless.
- The hook cannot check Noto's config on chain itself. A private Pente contract has no read access to public state: `bp/noto-pente/contracts/src/BondTracker.sol:42-46` keeps a mirror for exactly that reason (inference from the repo's own note, not from Pente source). So the saga must verify the Noto config off chain before the bind: `domain_getSmartContractByAddress` (`F core/go/internal/domainmgr/rpcmodule.go:39`). `AssetRegistry`, being public, *can* check `INoto(noto).notary() == msg.sender (group)` during activation (`Noto.sol:56`, `notary` is public).

### E3. Predicting the Noto address is not viable

- `new ERC1967Proxy(...)` in `NotoFactory._deploy` is `CREATE`. The address depends on the factory's nonce (`NotoFactory.sol:101-106`), and every Noto deploy on the chain increments that nonce. The same holds for `PenteFactory.newPrivacyGroup` (`F solidity/contracts/domains/pente/PenteFactory.sol:30-42`).
- Inside a group, private contract addresses are `CREATE(sender, nonce)` on the group's private state (`F domains/pente/src/main/java/io/kaleido/paladin/pente/evmrunner/EVMRunner.java:121`). In a fresh group with a dedicated deployer, the module and hook addresses are therefore predictable. Inference: the saga does not need this. It reads addresses from receipts.

### E4. Who signs each step

- **Noto deploy.** The signer is `fixedSigningIdentity`, else `noto.deploy.<uuid>` (`noto.go:658-662`). Core uses `res.Signer` as the base-ledger `from` (`F core/go/internal/domainmgr/domain.go:622-624`; `F core/go/internal/sequencer/sequencer.go:279-306`). The signer must be local to the node (`sequencer.go:287-293`). The deploy's `from` reaches the domain only as `txSpec.From` (`domain.go:589`), and Noto's deploy path does not read it (inference: no `From` reference in `validateDeployAndGetLogContext`, `InitDeploy` or `PrepareDeploy`).
- **Notary.** It appears only as a required verifier (`noto.go:597-604`) and as the stored `NotaryLookup` (`noto.go:617-628`). In hooks mode its address is not written on chain (`noto.go:651`). `InitContract` sets `StaticCoordinator` to that lookup and `IsNotary` on the notary's node (`noto.go:746, 770`). So the notary key never signs a deploy. It signs later, as `msg.sender` of every hook call (#29 E2).
- **Pente group.** The group-init transaction `from` is `fixedSigningIdentity`, else `domains.pente.pgroupinit.<id>` (`F core/go/internal/groupmgr/manager.go:307-313`). The factory call is signed by `pente.deploy.<uuid>` unless `fixedSigningIdentity` is set (`PenteDomain.java:171-175`).
- **Cluster.** The `domains:` block sets no `fixedSigningIdentity` for `noto` or `pente` (`bp/network/deploy/gen/paladin/templates/paladin.yaml:213-220`), so both use random keys. Besu gas cost for these keys `?` (see open questions).
- **Hook / module deploy and admin calls.** The private EVM runs with the Pente `from` as sender (#29 E2, `PenteDomain.java:296`). So `msg.sender` in the constructor and in `bindNoto`/`activate` is the BI identity the backend chooses. Pente accepts any `from` (#29 E3), so this is a backend control, not a ledger guarantee (#31).
- **Repo precedent: deployer ≠ notary.** The bond Noto is deployed by `bondIssuer` with `notary: bondCustodian` (`bp/noto-pente/bond/src/index.ts:202-217`). The cash Noto is deployed by `cashIssuer` with `notary: cashIssuer`. Its tracker is deployed from `cashIssuer` too, because the upstream tracker takes `_notary = msg.sender` (`index.ts:122-146`; `F NotoTrackerERC20.sol:34-36`).
- **Repo precedent: order.** In both cases: group (with `externalCallsEnabled: true`) → private tracker → Noto → mint (`index.ts:113-154, 157-217`). The bond adds a public tracker before the private one, owned by the group address (`index.ts:167-185`).

### E5. Every state-changing Noto operation goes through the hook

- `wrapHookTransaction` is called from these handlers: `handler_mint.go:255`, `handler_transfer_common.go:243`, `handler_burn_common.go:238`, `handler_lock.go:407`, `handler_create_transfer_lock.go:367`, `handler_create_mint_lock.go:308`, `handler_create_burn_lock.go:337`, `handler_unlock.go:262`, `handler_prepare_unlock.go:345`, `handler_prepare_mint_unlock.go:288`, `handler_prepare_burn_unlock.go:315` and `handler_delegate_lock.go:288`. It is also called from `events.go:258`, for `handleDelegateUnlock` after a delegated unlock (all `F domains/noto/internal/noto/`). The read-only handlers (`balanceOf`, `name`, `symbol`, `decimals`) do not need it.
- On chain, `transfer`, `mint`, `createLock` and `updateLock` require `msg.sender == notary`, which is the group (`Noto.sol:85-88, 274-300, 408-425, 466-472`). `spendLock`, `cancelLock` and `delegateLock` require the lock's spender (`Noto.sol:594, 633, 714`). A new lock's spender is the notary (group) until it is delegated (`Noto.sol:424-425`). So before activation, with no lock ever created, the only way to change Noto state is a direct `PenteExternalCall` from some contract in the group. That is #29's attack path A, closed only by RPC control (#31).

### E6. Atomic activation with the registry

- `PentePrivacyGroup.transition` validates endorsements, applies the state updates and then runs every external call in the same transaction (`F solidity/contracts/domains/pente/PentePrivacyGroup.sol:120-129, 158-203, 291-299`). External calls need `externalCallsEnabled`, which is fixed at group initialization (`PentePrivacyGroup.sol:82-101`; set from the deploy param at `PenteDomain.java:164-169`).
- A revert in an external call reverts the whole transition and ends in failure receipts with no leftover locks (#19 Answer).
- Repo precedent: `BondTracker.setActive()` changes private `_status` and emits `PenteExternalCall(_publicTracker, setActive())` (`bp/noto-pente/contracts/src/BondTracker.sol:174-183`). `BondTrackerPublic.setActive` is `onlyOwner`, and the owner is the group address (`bp/noto-pente/contracts/src/BondTrackerPublic.sol:64-69, 154`; owner set at `bond/src/index.ts:177`). `onMint` is gated on private status (`BondTracker.sol:246-255`).

### E7. Idempotency and duplicate detection

- `pldapi.TransactionInput.IdempotencyKey`: "409 Conflict will be returned on attempt to re-submit" (`F sdk/go/pkg/pldapi/transaction.go:88`). On an insert conflict, txmgr looks up existing transactions by key and returns `PD012220 idempotencyKey already used by submitted transaction %s` with `key=id` (`F core/go/internal/txmgr/transaction_submission.go:569-592`; `core/go/internal/msgs/en_errors.go:413`, marked "relied on by operator, and apps"). Lookup by key: `ptx_getTransactionByIdempotencyKey` (`F core/go/internal/txmgr/rpcmodule.go:44`).
- Privacy groups: `pgroup_createGroup` takes `transactionOptions.idempotencyKey` and puts it on the deploy transaction (`manager.go:303-306`). `pgroup_sendTransaction` takes `idempotencyKey` (`F sdk/go/pkg/pldapi/privacy_group.go:43, 85`; `manager.go:524`).
- The group genesis salt is always random (`manager.go:255`), so the group id differs on every call. Only the idempotency key, or a query on the group's `name`/`properties` (`manager.go:256-258`; `pgroup_queryGroups`, `groupmgr_rpc.go:40`), finds an earlier attempt.
- Idempotency keys are stored per node in that node's database (inference: `QueryTransactions` on the local persistence). They protect against backend retries and node restarts. They do not protect against losing node1's database. The registry uniqueness check covers that case.

## Activation-gating options

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. Hook status + atomic registry mirror (recommended)** | Core hook `status ∈ {DEPLOYED, ACTIVE, …}`. Every `on*` callback requires `ACTIVE`. `activate()` (admin `msg.sender`, requires Noto bound and policy loaded) sets `ACTIVE` and emits `PenteExternalCall(AssetRegistry.activate(instanceId))`. The registry checks `msg.sender == registered group`, entry status `DEPLOYED`, no other `ACTIVE` for the Series, and optionally `INoto(noto).notary() == msg.sender` | One Besu transaction: private policy state and registry status cannot diverge. It meets "registry status must match private policy state". The registry rejects a second active instance on chain. The pattern is proven in `BondTracker`/`BondTrackerPublic` | The registry has two kinds of writer: `bi.asset.registrar` for register/CID, and the per-instance group for status. Status changes after activation (freeze, pause, mature) must also come from the hook, or the two diverge. Registration must happen before activation. A registry bug blocks activation (fails closed) |
| **B. Hook status, registry updated by saga order** | `hook.activate()`, then `bi.asset.registrar` sets registry `ACTIVE` in a second transaction | The registry keeps a single writer. Simpler registry | A window where the hook is active and the registry says `DEPLOYED`, or a crash leaves them diverged until the saga resumes. Activation must come first: the registry status alone never activates. A backend that trusts the registry can be wrong for that window |
| **C. Registry-driven gate** | The hook reads the registry status before allowing an operation | Single source | **Not possible**: a private Pente contract cannot read public state (E2, inference). A registry-side gate would only cover paths that call the registry, and Noto never calls it |
| **D. Gate in Noto itself** | — | — | **Not available**: Noto has no pause or activation flag. In hooks mode it delegates all policy to the hook (E5) |

Whichever option is chosen, the invariant "an uninitialized contract is never active" holds only if `activate()` itself checks its preconditions. It must require Noto bound, module bound and policy loaded. The saga order alone does not guarantee this.

### Module binding (option B composition)

- The module must only accept calls from the core hook. So it needs the hook's address, and the hook needs the module's address.
- Two ways to break that cycle:
  1. The core hook creates the module with `new` in its constructor. This is the pattern `BondTracker` uses for `InvestorList` (`BondTracker.sol:119`). There is no bind step, but each module variant needs its own core hook bytecode.
  2. Deploy the module with `admin = bi.asset.deployer`, then the core hook with the module address. The hook can record `module.codehash` for artifact traceability (inference: EXTCODEHASH should work in Pente's Besu EVM, not checked). Then call `module.bindHook(hook)` once.
- Option 2 keeps the core hook reusable, as round 1 decided. Either way, freeze the binding when the hook is activated.

## Saga detection of a deployed-but-unregistered instance

Per step, the saga stores `{idempotencyKey, txId, receipt, address, verified}` before it moves on (round-1 decision). On resume:

1. **Step has an address** → re-verify it and continue.
2. **Step has an idempotency key but no address** → resubmit with the same key.
   - On `PD012220`, take the transaction id from the error, or call `ptx_getTransactionByIdempotencyKey`.
   - Wait for its receipt. A Noto deploy receipt carries the new `contractAddress`. For a group, use `pgroup_getGroupById`/`pgroup_queryGroups` by genesis transaction or by the Series property.
   - For a Pente private deploy, the address comes from the domain receipt `?` (see open questions).
3. **Lost saga state** (for example, the backend database was restored) → two checks:
   - Query `pgroup_queryGroups` by the Series `name`/property, and `domain_querySmartContracts` for Noto contracts whose config points at those groups. This finds orphans.
   - Query `AssetRegistry` by Series code. This finds registered instances.
   - A Noto with no registry entry is an orphan. It is inactive by construction, so the saga may abandon it and start a new instance with a new key generation (`…:v<n+1>:…`).
4. **Registry entry `DEPLOYED`, hook not active** → resume at activation. Activation fails if another instance for the Series is already `ACTIVE`, so a race between two saga runners cannot produce two active instances.

## Open questions (`?` = unverified)

- `?` **Noto is upgradeable by its notary, which is the group.** `Noto._authorizeUpgrade` is `onlyNotary` (`Noto.sol:167`). So any contract in the hook group can emit `PenteExternalCall(noto, upgradeToAndCall(...))`: the core hook, a module, or a contract deployed by anyone who can submit to the group (#29 path A). This conflicts with "modules cannot change after activation" and with immutable binding. The core hook and modules must never forward arbitrary calls, and RPC control must block deploys into the group after setup (#31). Needs its own ticket: is this risk acceptable, or should RD register a non-upgradeable Noto implementation through `NotoFactory.registerImplementation` (factory owner only)?
- `?` How a Pente private deploy's contract address appears in the receipt (`domainReceipt`) on the fork. The repo helpers read it (`newERC20Tracker`, `newBondTracker`), but the exact path was not traced in Pente source.
- `?` Whether `domain_querySmartContracts` can filter on the decoded Noto config (hook address or group). It may only return raw config that the saga must decode.
- `?` Whether random `*.deploy.<uuid>` signer keys need Besu funding on the cluster (gas price 0 is assumed, not checked), and whether a `fixedSigningIdentity` per domain is preferable for auditability. Setting it is a cluster config change, which is out of scope here.
- `?` Whether idempotency-key records survive Paladin's transaction pruning, if any is configured. Not checked.
- Inference (not tested live): the Noto "silent success" when the hook address has no code. It comes from #19's reading of the code.
