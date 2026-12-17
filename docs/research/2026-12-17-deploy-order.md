# Noto-hook deployment order and activation gating

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #38. Feeds the deployment saga in #10 (round 1 decisions, option B immutable binding). Builds on #29 (`docs/research/2026-12-17-notary-identities.md`, branch `research/notary-identities`), #19 (`docs/research/2026-12-17-hook-external-calls.md`, branch `research/hook-external-calls`) and #31 (`docs/research/2026-12-17-rpc-authorization.md`, branch `research/rpc-authorization`). Status: research input. Source reading only. Nothing was run. The cluster was not contacted.

Sources:

- `F` = the cluster fork `radityaaa43/paladin` at `89e34e2c8`: `https://github.com/radityaaa43/paladin/blob/89e34e2c80f76f2001bab6d71e7f84c34c67f0fb/`.
  - The fork adds nothing to `domains/noto`, `domains/pente`, `solidity/contracts/domains/noto`, `solidity/contracts/domains/pente` or `solidity/contracts/private` after its upstream base `559567e38` (`git log 559567e38..89e34e2c8 -- <those paths>` is empty).
- `V` = upstream `LFDT-Paladin/paladin` tag `v1.0.0` (`6d4b913`): `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`.
  - `Noto.sol`, `NotoFactory.sol`, `INotoHooks.sol`, `PenteFactory.sol`, `PentePrivacyGroup.sol` and `NotoTrackerERC20.sol` are byte-identical between `V` and `F`.
  - The Go and Java deploy code differs in refactoring only. The behavior cited below is the same at `V` (line numbers for `V` are given where they differ).
- `bp/` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/` at `bfbb390`.

Terms follow `GLOSSARY.md`. Identity names other than the per-instance notary and `bi.asset.registrar` are placeholders (see §5).

## Answer

**There is no real cycle.** Noto takes the hook's location at deploy time and stores it for good. The hook does not need the Noto address to be constructed, because Noto passes its own address to the hook on every call (`prepared.contractAddress`). So the order is fixed: group, then hook, then Noto. The hook should still learn the Noto address afterwards, through a set-once bind, so that it refuses calls for any other Noto contract. Noto's factory is permissionless, so anyone can deploy a second Noto that points at the same hook (inference, §E4).

**Deploy order for one Asset Instance** (everything on BI's node1):

| # | Step | API | Paladin `from` | Base-ledger signer | Sender inside the private EVM |
|---|---|---|---|---|---|
| 0 | Reserve the Asset Instance id and the notary name (for example `srbi-001.notary`) in the app DB. Resolve the notary's address. | app DB; key resolution | n/a | n/a | n/a |
| 1 | Create the BI-only Pente group with `externalCallsEnabled: true`. Put the Asset Instance id in its name or properties. | `pgroup_createGroup` with `idempotencyKey` | Auto: `domains.pente.pgroupinit.<groupId>` | A **random** key `pente.deploy.<uuid>` (the cluster sets no `fixedSigningIdentity`) | n/a |
| 2 | Deploy the Contract Module, then the core hook, into the group. The hook constructor gets the notary address, the Minting Wallet address, the module address, the registry address and the Asset Instance id. Status starts as `DEPLOYED` (inactive). | `pgroup_sendTransaction` (bytecode) with `idempotencyKey` | BI deployment identity (placeholder `bi.asset.deployer`) | The group's coordinator endorser key `<member>.<salt>` (#29, inference) | `bi.asset.deployer` |
| 3 | Deploy Noto: `notary: "srbi-001.notary@node1"`, `notaryMode: "hooks"`, `options.hooks = {publicAddress: <group>, privateAddress: <hook>, privateGroup: {salt, members}}`. | `ptx_sendTransaction` (`type: private`, `domain: noto`) with `idempotencyKey` | `bi.asset.deployer` (Noto ignores it) | A **random** key `noto.deploy.<uuid>` | n/a |
| 4 | Read Noto's registered config back and check it: hook address, group, notary lookup. | `domain_getSmartContractByAddress` | n/a | n/a | n/a |
| 5 | Bind: `hook.bindNoto(noto)`, set-once, allowed only while `DEPLOYED`. | `pgroup_sendTransaction` | BI admin identity (placeholder `bi.asset.admin`) | group endorser key | `bi.asset.admin` |
| 6 | Load the private policy: eligibility, caps, Denomination, limits, Tranche cap. | `pgroup_sendTransaction` | `bi.asset.admin` | group endorser key | `bi.asset.admin` |
| 7 | Register in `AssetRegistry`: Asset Instance id, Series code, Noto address, group address, terms CID and version, module version. Status `DEPLOYED`. The registry refuses a second non-abandoned instance for the same Series. | `ptx_sendTransaction` (`type: public`) | `bi.asset.registrar` | `bi.asset.registrar` | n/a |
| 8 | Activate: `hook.activate()`. It requires a bound Noto and complete config. It sets the private status to `ACTIVE` and emits `PenteExternalCall(AssetRegistry.activate(id))` in the same transition (option G1, §3). | `pgroup_sendTransaction` | `bi.asset.admin` (after BI Approver sign-off in the backend) | group endorser key | `bi.asset.admin`. The registry sees `msg.sender` = the group contract. |
| 9 | First mint (Primary Award settlement). | Noto `mint` | Minting Wallet identity | The notary's chained hook call, then the group transition | The hook sees `msg.sender` = notary and `sender` = minter (#29) |

**Who signs what.** The notary Signing Identity signs **nothing** during deployment. Noto only resolves its address in `InitDeploy`. In hooks mode, Noto then stores the group address as the on-chain `notary`, and keeps the notary name only as the coordinator lookup (§E2). The notary first signs at step 9, when Noto submits the chained hook call as the notary. So the deployer can be, and should be, a different identity from the notary. One catch: upstream `NotoTrackerERC20` sets `_notary = msg.sender` in its constructor. Reusing it would force deployer = notary. The RD core hook must take the notary address as a constructor argument (§E5).

**Activation gating.** Noto has no pause or allowlist of its own in hooks mode. Every state-changing Noto domain operation goes through a hook callback: mint, transfer, burn, lock, the lock variants, unlock, prepare-unlock and delegate-lock (§E3). So the hook alone can refuse all of them until activation: every `on*` callback reverts unless the status is `ACTIVE`. A refused callback gives a clean failure receipt and leaves nothing locked (#19). Activation can be **one atomic Besu transaction** that also sets the registry status (G1). The cost is that the registry must accept that write from the instance's group contract, not only from `bi.asset.registrar`. That conflicts with the round-1 wording, so it needs a decision (§5).

**Saga retry detection.** Use three layers. (1) A deterministic Paladin `idempotencyKey` per step. A resubmit returns `PD012220` with the existing transaction id. (2) Discovery by the per-instance notary name: every Noto whose `notaryLookup` is `srbi-001.notary@node1` belongs to that Asset Instance. (3) `AssetRegistry` makes uniqueness per Series an on-chain rule, both at register time and at activate time. Only (3) rules out two active instances. (1) and (2) only avoid waste and find orphans (§4).

## Evidence

### E1. Noto takes the hook location at deploy time; there is no later setter

- Deploy params: `notary` lookup, `notaryMode`, optional `implementation`, and `options.hooks` (`F domains/noto/pkg/types/abi.go:38-45`). `NotoHooksOptions` = `publicAddress` (the group contract), `privateGroup` (salt and members) and `privateAddress` (the hook contract inside the group) (`F domains/noto/pkg/types/config.go:107-117`).
- `InitDeploy` requires all three in hooks mode. It never checks that the group or the hook exists (`F domains/noto/internal/noto/noto.go:569-606`; `V noto.go:566-603`).
- `PrepareDeploy` stores `PrivateAddress`, `PrivateGroup` and the fully qualified `NotaryLookup` in the config `data`. It replaces the on-chain notary with `hooks.publicAddress` (`F noto.go:627-651`; `V noto.go:645`).
- `NotoFactory._deploy` creates an ERC-1967 proxy with `initialize(name, symbol, notary)` and emits `PaladinRegisterSmartContract_V0(txId, instance, buildConfig(data))` (`F solidity/contracts/domains/noto/NotoFactory.sol:93-113`). `deploy` and `deployImplementation` have no access modifier (`:40-55`, `:79-91`).
- `Noto.initialize` stores only name, symbol and notary (`F solidity/contracts/domains/noto/Noto.sol:126-135`). `buildConfig` echoes `data` back without storing it (`:137-151`). Noto has no function that changes `notary` or the hook config.
- Every node reads the hook location from the registration event in `InitContract` (`F noto.go:718-786`). Paladin stores that config when it indexes the event. So the binding from Noto to the hook is immutable for the life of the contract (inference: no code path rewrites it).
- Each hook call is a PRIVATE Pente `invoke` to `{group: PrivateGroup, to: PrivateAddress}` (`F noto.go:1215-1229`).

Consequence: the group and the hook must exist before Noto is deployed. If Noto pointed at a hook address that does not exist yet, a call into empty code would succeed and emit no `PenteExternalCall`. #19 §1 shows that Noto then marks the operation successful, but nothing happens on the base ledger (inference). So deploying Noto first, against a predicted hook address, is unsafe even before activation.

### E2. Who signs each deploy step

- **Noto deploy.** The signer is `n.fixedSigningIdentity`. If that is unset, it is a fresh `noto.deploy.<uuid>` key on every deploy (`F noto.go:658-662`; `V noto.go:652-655`). The core takes the domain's `Signer`, requires it to be local, and submits the factory call from that key's address (`F core/go/internal/domainmgr/domain.go:621-639`; `F core/go/internal/sequencer/sequencer.go:274-306`). The transaction's own `from` reaches the domain as `txSpec.From` (`domain.go:589`), and Noto never reads it (`noto.go:870-888`).
- `fixedSigningIdentity` is a per-domain node setting (`F config/pkg/pldconf/domainmgr.go:39`). The cluster sets only `config: {factoryVersion: 2}` for Noto and `config: {}` for Pente (`bp/network/deploy/gen/paladin/templates/paladin.yaml:213-220`). So both domains deploy from random keys today.
- **Notary.** `InitDeploy` lists `params.Notary` as the only required verifier, for address resolution (`noto.go:597-605`). No signature from the notary is collected during deploy.
- **Pente group.** `CreateGroup` draws a random genesis salt (`F core/go/internal/groupmgr/manager.go:255`). It takes `idempotencyKey` from the transaction options (`:303-305`). It defaults `from` to `domains.pente.pgroupinit.<id>` unless the domain has a fixed identity (`:306-312`). Pente's `prepareDeploy` then signs `newPrivacyGroup` with `fixedSigningIdentity` or a random `pente.deploy.<uuid>` (`F domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:156-191`). Endorsers are group-scoped identities built from salt and members (`PenteDomain.java:94-128`).
- **Private contract deploy into the group.** The private contract address is `CREATE(sender, nonce)` in the group's private world state (`F domains/pente/src/main/java/io/kaleido/paladin/pente/evmrunner/EVMRunner.java:121`). The constructor's `msg.sender` is the `from` verifier, and Pente accepts any `from`, member or not (#29 E3; #31 E4).
- `externalCallsEnabled` is fixed at group creation (`F solidity/contracts/domains/pente/PentePrivacyGroup.sol:82-101`). If it is false, every external call reverts (`:291-299`). So step 1 must set it.

### E3. The hook is the only gate in hooks mode

- Every state-changing handler calls `wrapHookTransaction` in hooks mode: `handler_mint.go:255`, `handler_transfer_common.go:243`, `handler_burn_common.go:238`, `handler_lock.go:407`, `handler_create_transfer_lock.go:367`, `handler_create_mint_lock.go:308`, `handler_create_burn_lock.go:337`, `handler_prepare_unlock.go:345`, `handler_prepare_mint_unlock.go:288`, `handler_prepare_burn_unlock.go:315`, `handler_unlock.go:262`, `handler_delegate_lock.go:288` (all under `F domains/noto/internal/noto/`). `events.go:258` sends `handleDelegateUnlock` after a delegated unlock.
- In hooks mode the basic-mode constraints (`restrictMint`, `allowBurn`, `allowLock`) are not set at all (`noto.go:631-651`). Upstream docs: hooks must enforce policy (#29 E2).
- On the base ledger, `mint`, `transfer`, `createLock` and `updateLock` are `onlyNotary`, which here means the group contract (`F Noto.sol:85-88, 274-300, 408, 466`). `spendLock`, `cancelLock` and `delegateLock` are `onlySpender` (`:594, 633, 714`). A new lock's spender is the notary, until it is delegated (`:424-425`). Before activation no lock can exist, so no spender path exists (inference).
- A hook revert ends both the Pente and the Noto transaction with a non-retryable failure receipt. Nothing stays locked (#19, Answer).
- Precedent for a status gate inside a hook: the repo's `BondTracker` keeps a private `Status` enum. It gates `onMint` on it and advances it through `beginDistribution`, `closeDistribution` and `setActive`. Each step mirrors to a public tracker via `PenteExternalCall` in the same transition (`bp/noto-pente/contracts/src/BondTracker.sol:24-32, 122-184, 239-258`). That public tracker is `Ownable(owner = group address)` and uses `onlyOwner` for exactly those calls (`bp/noto-pente/contracts/src/BondTrackerPublic.sol:63-69, 89-136`). The deploy script creates the group (`bp/noto-pente/bond/src/index.ts:157`), then the public tracker (`:167`), then the private tracker (`:192`), then Noto (`:201-217`), then mints (`:228`) and only then opens distribution (`:234`). That is the same order as above, without the bind step.

### E4. The hook does not need the Noto address to exist, but should bind to it

- Every `INotoHooks` callback gets `PreparedTransaction {contractAddress, encodedCall}` (`F solidity/contracts/domains/interfaces/INotoHooks.sol:15-18`, for example `onMint` at `:25-31`). Noto fills `contractAddress` with its own address. So a hook can work without knowing Noto in advance. Upstream `NotoTrackerERC20` does exactly that: it emits `PenteExternalCall(prepared.contractAddress, …)` blindly (`F solidity/contracts/private/NotoTrackerERC20.sol:46, 58, …`).
- Why bind anyway (inference). `NotoFactory.deploy` is permissionless (E1). Anyone on a node can deploy another Noto with the same `notary` lookup, `publicAddress` and `privateAddress`. That Noto coordinates on node1 too. The notary would then submit its operations into our hook, and the hook would count them against our supply caps and limits. Once `prepared.contractAddress` must equal the bound Noto, such calls revert.
- Why not predict the address instead. The Noto proxy is a plain `CREATE` from the shared factory (`NotoFactory.sol:101-106`). Its address depends on the factory's nonce, which any other Noto deploy moves. The group proxy has the same problem (`F solidity/contracts/domains/pente/PenteFactory.sol:30-42`). So prediction is a race. A set-once `bindNoto`, allowed only before activation, has no race.
- A hook cannot check Noto's config on chain. A private Pente contract cannot read public state (the repo notes "a private Pente contract has no eth_call", `bp/noto-pente/contracts/src/BondTracker.sol:43`; not re-verified in Pente code here). The saga checks it off chain instead (step 4). `domain_getSmartContractByAddress` and `domain_querySmartContracts` return the parsed Noto config, including `notaryLookup` and `options.hooks` (`F core/go/internal/domainmgr/rpcmodule.go:37-38`; `F sdk/go/pkg/pldapi/domain.go:37-43`; config JSON built at `noto.go:739-786`).

### E5. Core hook and Contract Module

- The module must accept calls only from the core hook (#10 round 1). Two ways that avoid a cycle:
  - (a) The core hook creates the module with `new` in its constructor, the way `BondTracker` creates `InvestorList` (`BondTracker.sol:119`). There is no cycle, but the module's bytecode is then compiled into the hook.
  - (b) Deploy the module first, then the core hook with the module address. The hook records the module's `extcodehash`, and `module.bindHook(coreHook)` is set-once by the deployer. This keeps the module a separate, versioned artifact.
- Inference: (b) fits "module version and artifact hash are traceable" better. Both run before Noto, so neither changes the Noto order.
- Upstream tracker constructor: `_notary = msg.sender` (`NotoTrackerERC20.sol:34-35`), checked as `sender == _notary` (`:17`). The RD hook must instead take `notary` explicitly and check `msg.sender == notary` (#29, #31).

### E6. Idempotency and lookup APIs

- `ptx_sendTransaction` accepts `idempotencyKey`. A resubmit returns 409 / `PD012220 idempotencyKey already used by submitted transaction <id>` (`F sdk/go/pkg/pldapi/transaction.go:88`; `F core/go/internal/msgs/en_errors.go:413`; `F core/go/internal/txmgr/transaction_submission.go:569-594`; same at `V transaction_submission.go:592`).
- `pgroup_createGroup` (`transactionOptions.idempotencyKey`) and `pgroup_sendTransaction` (`idempotencyKey`) pass the key on to that same transaction insert (`F sdk/go/pkg/pldapi/privacy_group.go:43, 85`; `F manager.go:304, 524`).
- `ptx_getTransactionByIdempotencyKey` exists (`F core/go/internal/txmgr/rpcmodule.go:44`). So do `pgroup_queryGroups` and `pgroup_getGroupByAddress` (`F core/go/internal/groupmgr/groupmgr_rpc.go:38-41`).

## 3. Activation gating options

The baseline for all options is the same. The core hook keeps `status ∈ {DEPLOYED, ACTIVE, ABANDONED, …}`. Every `on*` callback requires `ACTIVE`, `msg.sender == notary` and `prepared.contractAddress == boundNoto`. `bindNoto` and the config setters require `DEPLOYED`. `activate` requires a bound Noto and complete config. `ABANDONED` is terminal. Registry status never activates anything by itself (#10).

| Option | How | Pros | Cons |
|---|---|---|---|
| **G1. Atomic hook-driven activation (recommended)** | `hook.activate()` sets `ACTIVE` and emits `PenteExternalCall(AssetRegistry.activate(id))`. The registry checks `msg.sender == registeredGroup[id]`, status `DEPLOYED`, and no other `ACTIVE` instance for the Series. | One Besu transaction: if the registry reverts, the private status change reverts too (#19). Registry and private state cannot diverge at activation. The no-two-active rule is checked on chain in the same step. Precedent: `BondTracker` → `BondTrackerPublic` (E3). | The registry write comes from the group contract, not from `bi.asset.registrar`. #10 says the registry is "written only by `bi.asset.registrar`", so that rule must be re-read as "registrar registers; the registered group may only flip its own status". Any contract in the group can make that call, so group admission matters (#31 path A). |
| G2. Two transactions, ordered by the saga | (1) `hook.activate()`, then (2) `bi.asset.registrar` sets `ACTIVE` in the registry. Reconciliation repairs any mismatch. | Keeps the registry registrar-only. Simple contracts. | A window where the hook is active but the registry still says `DEPLOYED`. Banks discover through the registry, so they ignore it, but a direct caller could act in it. The no-two-active rule is enforced only by saga discipline on the private side: two hooks can be `ACTIVE` at once if the saga misbehaves. |
| G3. Registry as the source, hook pulls | The hook reads the registry status. | Single source of truth. | **Not possible.** A private contract cannot read public state (E4), and a public contract cannot call into a private one. Listed only to rule it out. |
| G4. Deploy Noto as the activation step | Keep Noto undeployed until activation, so nothing is usable before. | No gate needed for Noto operations. | The bind and verify steps (4-5) then happen after "activation". The hook still needs a gate for the window between Noto deploy and bind. The address is unknown until the end, so the registry cannot list it at `DEPLOYED`. It adds no safety over G1. |

Stopping (pause or freeze) after activation is the reverse of G1. It is out of scope here.

## 4. How the saga detects a deployed-but-unregistered instance

1. **Deterministic idempotency keys per step**, for example `asset:<instanceId>:group`, `…:module`, `…:hook`, `…:noto`, `…:bind`, `…:activate`. On retry, resubmit with the same key. `PD012220` returns the existing transaction id. Then read its receipt for the contract address (E6). This covers a crash between submit and storing the result. Limit (inference): keys live in node1's Postgres, so they do not survive a node DB rebuild.
2. **Discovery by notary name.** Each Asset Instance has its own notary Signing Identity. Any Noto whose parsed config has `notaryLookup == "<instance>.notary@node1"` therefore belongs to that instance. `domain_querySmartContracts` on the `noto` domain lists them with config (E4). More than one result means an orphan Noto from an earlier attempt. Groups can carry the instance id in `name` or properties, for `pgroup_queryGroups`.
3. **On-chain uniqueness in `AssetRegistry`.** `register` reverts if the Series already has a non-`ABANDONED` instance. `activate` (G1) reverts if another instance for the Series is `ACTIVE`. This is the only layer that guarantees "never two active instances for one Series". Layers 1 and 2 only avoid waste and find orphans.
4. **Orphans stay unusable.** An unbound or inactive hook refuses every Noto operation (E3). So an orphan Noto or hook from a failed attempt can stay on chain harmlessly. The saga marks it abandoned in the app DB, and optionally calls `hook.abandon()` (terminal status) so it can never be activated later.

**Decision tree on resume (state = the last step recorded in the app DB):**
- No group: run step 1 with its key.
- Group, no hook: step 2.
- Hook, no Noto: query by notary name (layer 2). If a Noto exists and its config matches the hook, adopt it. If not, run step 3.
- Noto, not bound: verify, then bind.
- Bound, not registered: query the registry by Series. If another instance is registered, stop and escalate. If not, register.
- Registered, not active: activate after approval.

## 5. Open points (`?`)

- `?` Names and separation of the deployer and admin identities (`bi.asset.deployer`, `bi.asset.admin`). Can bind, config and activate share one identity, or must activation use a different one? The backend enforces maker-checker either way. Not defined in `GLOSSARY.md`.
- `?` G1 needs the registry to accept a status write from the instance's group address. Decide whether that fits the round-1 rule "written only by `bi.asset.registrar`".
- `?` **Noto is upgradeable by the group.** `Noto._authorizeUpgrade` is `onlyNotary` (`F Noto.sol:167`, same at `V`), and in hooks mode the notary is the group contract. So any contract in the group can emit `PenteExternalCall(noto, upgradeToAndCall(...))` and replace Noto's code. That includes a module, or a contract deployed later through #31 path A. This undercuts "modules cannot change after activation" and the immutable binding. The core hook must never forward arbitrary calls. Modules must not emit external calls to Noto. Group deploys after activation must be denied (#31). Whether to accept this or close it needs its own ticket.
- `?` Whether to set `fixedSigningIdentity` on the `noto` and `pente` domains of node1, so that base-ledger deploys are attributable instead of coming from random keys. It is a node-wide, per-domain setting (E2), so it changes every deploy on that node.
- `?` The exact receipt field that holds a private contract address after `pgroup_sendTransaction` deploys, and after a Noto deploy (`receipt.contractAddress` vs the domain receipt). Not traced here. The repo's helpers (`newERC20Tracker`, `newBondTracker`) already read it.
- `?` Whether `domain_querySmartContracts` can filter on `notaryLookup` server side, or only lets the caller filter the result list. Not verified.
- `?` Which `members` the BI-only group should have (the notary identity or a separate BI identity). #29 says either works when the group's state lives on node1. It does not change the order.
- `?` The no-`eth_call` limit for private contracts is taken from the repo's code comment. It was not re-traced in Pente's `EVMRunner`.
- Not run: nothing here was deployed or tested on the cluster or locally.
