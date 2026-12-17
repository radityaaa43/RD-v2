# RD and DFABI sandbox v2 on Paladin Noto + Pente: research notes

Date: 2026-12-17. Track: `besu-noto-pente`. Status: research input for a v2 spec. Nothing here was run against the cluster.

**Summary.** Everything v2 needs at the protocol level exists in the Paladin version the cluster runs. Noto `hooks` mode sends every Noto operation to a Pente private contract that implements `INotoHooks`. The contract allows the operation by emitting `PenteExternalCall(prepared)` or blocks it by reverting. This is the documented place for issuer-only mint, whitelists and limits. Atomic DvP of two Noto tokens uses `lock`, then `prepareUnlock`, then `delegateLock` to a public `Atom`, then `Atom.execute()`. The repo's `bond/` app already runs that flow with the TypeScript SDK at runtime: it deploys Noto tokens, Pente groups, private contracts, public contracts and the atom. Upstream ships no coupon, maturity or redemption logic: the bond example ends at status `ACTIVE`. Those parts are v2 design work, described below as inference. The network already gives each organization its own Besu validator, Paladin node, Postgres and gateway. The gaps are a per-bank app (frontend, backend and app DB), gateway policy for runtime deploys, and the decision of who sits in the hook privacy groups. BI hosting every notary and hook is why requirement R2 is not met today.

## 0. Version baseline

| Item | Value | Source |
|---|---|---|
| Paladin image on all four nodes | fork `radityaaa43/paladin` at `89e34e2c8`, image `ghcr.io/radityaaa43/paladin@sha256:3c868114…`. It is based on upstream `main` merge base `559567e38` (2026-10-06) plus Zeto, failure-receipt, prepare-flush and SMT patches. | `platforms/besu-paladin/zeto/docs/fork-commits.md:3-15`, `platforms/besu-paladin/network/README.md:25` |
| Operator | `paladin-operator:v1.0.0` | `platforms/besu-paladin/network/deploy/gen/paladin/templates/paladin.yaml:73` |
| SDK used by the apps | `@lfdecentralizedtrust/paladin-sdk` `1.0.0` (npm) | `noto-pente/common/package.json`, `bond/package.json`, `swap-noto/package.json` |
| Upstream contracts vendored | `contracts/vendor/paladin-v1.0.0/` | repo tree |
| Noto factory | `factoryVersion: 2` | `paladin.yaml:215` |
| Latest upstream | `main` is 696 commits ahead of `v1.0.0`. The latest tag is `v1.0.1-rc.2` (pre-release, 2026-12-16). | `gh api repos/LF-Decentralized-Trust-labs/paladin/compare/v1.0.0...main`, releases API |

I compared files at `v1.0.0`, at the fork base `559567e38` and at `main` (2026-12-17). `INotoHooks.sol`, `shared/Atom.sol`, `domains/noto/Noto.sol` and `sdk/typescript/src/domains/noto.ts` are byte-identical in all three. Between `v1.0.0` and `559567e38`, `handler_prepare_unlock.go` and `handler_delegate_lock.go` differ only in error typing and an import path. `main` changes only formatting and a lazy getter in `pente.ts`. The citations below therefore use `v1.0.0`. Upstream base URL: `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`, shortened below to `paladin@v1.0.0:`.

## 1. Noto notary-mode hooks

**Config.** Noto is constructed with `notaryMode: "hooks"` and `options.hooks`:

| Field | Meaning | Source |
|---|---|---|
| `notary` | Lookup of the notary identity. It must resolve to an ECDSA eth-address verifier. | `paladin@v1.0.0:domains/noto/pkg/types/abi.go:39-45`; `domains/noto/internal/noto/noto.go:592-600` |
| `options.hooks.publicAddress` | Base-ledger address of the Pente privacy group. Required. | `domains/noto/pkg/types/config.go:107-112`; `noto.go:579-581` |
| `options.hooks.privateGroup` | `{salt, members[]}` of that group. Required unless `devUsePublicHooks` is set. | `config.go:109,114-117`; `noto.go:582-589` |
| `options.hooks.privateAddress` | Address of the hook contract inside the group. Required unless `devUsePublicHooks` is set. | `config.go:110` |
| `options.hooks.devUsePublicHooks` | Uses a public hook contract. Insecure, for development only. | `config.go:111`; `noto.go:1197-1200` |

At deploy, the on-chain notary address of the Noto contract becomes `hooks.publicAddress`, which is the Pente group contract (`noto.go:641-645`). For each operation, the domain wraps the hook call as a Pente private `invoke(group, to, inputs)` (`noto.go:1196-1210`, `hooks.go:143-174`). The mint path is an example: `handler_mint.go:235-290`. The documented semantics (`doc-site/docs/architecture/noto.md:525-550`; site: https://lfdt-paladin.github.io/paladin/head/architecture/noto/):

- An allowed operation emits `PenteExternalCall(prepared.contractAddress, prepared.encodedCall)`. A blocked operation reverts. Any other outcome is "undefined behavior".
- `msg.sender` in the hook is always the resolved notary. The parameter `sender` is the verified requester.
- None of the `basic` mode constraints (`restrictMint`, `allowBurn`, `allowLock`, owner-only unlock) apply in hooks mode: the hook must enforce them. `burnFrom` and `transferFrom` are only available in hooks mode (`noto.md:98-125,147-170,509-523`).
- The hook group can be private to the notary, or it can include other parties for observability (`noto.md:528-530`).

**Interface** (`paladin@v1.0.0:solidity/contracts/domains/interfaces/INotoHooks.sol:14-138`, `is IPenteExternalCall`). Each hook gets `prepared = {contractAddress, encodedCall}` (`:15-18`):

| Hook | Arguments besides `sender`, `data`, `prepared` | Lines |
|---|---|---|
| `onMint` | `to, amount` | 25-31 |
| `onTransfer` | `from, to, amount` | 33-40 |
| `onBurn` | `from, amount` | 42-48 |
| `onLock` | `lockId, from, amount` | 50-57 |
| `onUnlock` | `lockId, recipients[]` | 76-82 |
| `onPrepareUnlock` | `lockId, recipients[]` | 111-117 |
| `onDelegateLock` | `lockId, delegate` (no `data`) | 119-124 |
| `onCreateTransferLock` | `lockId, from, amount, recipients[]` | 84-92 |
| `onCreateMintLock` / `onPrepareMintUnlock` | `lockId, recipients[]` | 94-100 / 59-65 |
| `onCreateBurnLock` / `onPrepareBurnUnlock` | `lockId, from, amount` | 102-109 / 67-74 |
| `handleDelegateUnlock` | `lockId, recipients[]`. Called after the delegate's unlock is confirmed. It must never revert. | 126-137 |

`PenteExternalCall` is declared in `solidity/contracts/domains/interfaces/IPenteExternalCall.sol:4-17`.

**Pente group requirements.** The hook group must be created with `externalCallsEnabled: true`, because the default is `"false"` (`domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:697`). The only endorsement type is `group_scoped_identities`, with a threshold of 100% of the members (`PenteDomain.java:102-108`; checked on-chain in `solidity/contracts/domains/pente/PentePrivacyGroup.sol:248-289`). The repo bond app does this (`bond/src/index.ts:113-121`).

**Policy patterns available upstream.**
- Notary-only mint and owner-only transfer and burn: `NotoTrackerERC20` (`onlyNotary` on mint, `onlySelf` on transfer and burn). The repo's analysis is in `noto-pente/docs/architecture-brief.md` §5.0.1-5.0.2.
- Mint only to the custodian, with a status gate: `solidity/contracts/private/BondTracker.sol:109-120`.
- Whitelist: `InvestorList.checkTransfer` reverts when the recipient is not registered (`solidity/contracts/private/InvestorList.sol:54-60`).

The repo's RD cash tracker has **no** whitelist (`architecture-brief.md` §3.2).

**Inference (v2 policy mapping).**
- Issuer-only mint: `require(sender == issuer)` in `onMint` and `onCreateMintLock`.
- KYC whitelist: a registry contract in the hook group, checked on `to` and `recipients` in `onTransfer`, `onUnlock`, `onPrepareUnlock` and `onCreateTransferLock`.
- Per-transaction limits: plain `require`s in the hook.

Not verified: what `block.timestamp` means inside Pente's ephemeral EVM. Daily or time-window limits inside a hook stay `?` until tested. The live OPA gateways already enforce caps, hours, holidays, freezes, daily limits and balances on Noto at the RPC layer (`network/opa/README.md:38-40`). Two policy layers now exist, and v2 must decide which one owns each rule.

**Inference (privacy and liveness).**
- The hook contract sees `from`, `to` and `amount` of every operation, so every member of the hook group sees every movement of that token.
- At 100% endorsement, every member's node must be up to endorse every operation.

## 2. Atomic DvP Noto(RD) × Noto(DFABI)

**Flow** (tutorial `doc-site/docs/tutorials/bond-issuance.md` §"Bond subscription"; repo `bond/src/index.ts:254-404`):

1. Each leg owner calls `lock(amount)`. The domain receipt gives `lockInfo.lockId`.
2. Each owner calls `prepareUnlock(lockId, from, recipients, unlockData, data)`. The notary validates the unlock and records its hash. The receipt gives `lockInfo.unlockCall` and `lockInfo.cancelCall` (`noto.md:220-250`).
3. A Pente private contract shared by the two parties records both prepared calls (`BondSubscription.preparePayment` and `prepareBond`). Its `distribute()` emits `PenteExternalCall` to `AtomFactory.create(operations)`, which emits `AtomDeployed(addr)` (`solidity/contracts/private/BondSubscription.sol:56-75`, `shared/AtomFactory.sol:7-16`).
4. Each owner calls `delegateLock(lockId, delegate=atom)` (`noto.md:251-282`). After delegation, the notary and the owner cannot touch the lock until the delegate acts.
5. Anyone calls the public `Atom.execute()`. It runs every operation or reverts all of them (`shared/Atom.sol:60-71`). `simulate()` is for `eth_call` (`:79-96`). Upstream `cancel()` has **no access control** (`:102-108`).

**Pente's role.** Pente holds the private agreement (who, what, how much) that only the counterparties and the custodian see. It creates the atom through an external call that is atomic with its own state transition. The on-chain verification model is in `doc-site/docs/architecture/atomic_interop.md:46-117` and `pente.md:61-100`. Pente also provides `approveTransition` and `transitionWithApproval`, so a Pente transition can itself be a leg delegated to an atom (`pente.md:222-256`).

**Versions** (handler files under `domains/noto/internal/noto/` and `Noto.sol` functions, per tag via the GitHub contents API):

| API | First tag that has it | Note |
|---|---|---|
| Private `lock`, `unlock`, `prepareUnlock`, `delegateLock` | `v0.1.0` (`v0.0.5` had only mint, transfer, approve) | present in all later tags |
| `shared/Atom.sol`, `AtomFactory.sol` | `v0.0.5` or earlier (earliest tag checked) | unchanged through `main` |
| Noto V1 on-chain lock model (`createLock`, `updateLock`, `spendLock`, `cancelLock`, `delegateLock`; `Noto_V0.sol` kept) | `v1.0.0` (`v0.16.0-rc.0` `Noto.sol` has only `unlock`, `prepareUnlock`, `delegateLock`) | `Noto.sol:408-757` |
| `createTransferLock`, `createMintLock`, `createBurnLock`, `prepareMintUnlock`, `prepareBurnUnlock` and their hooks | `v1.0.0` | absent in `v0.16.0-rc.0`. The private-ABI section of `noto.md` (12-282) does not document them yet; the SDK has them (`sdk/typescript/src/domains/noto.ts:389-570`). |

The cluster's fork contains all of the above (§0).

**Known limits recorded in the repo.**
- Upstream sample hooks have a mint-lock bug: `onCreateMintLock` and `onPrepareMintUnlock` never call `_locks.onLock`, so a delegated unlock reverts after the mint is confirmed. The repo does not use the mint-lock path (`noto-pente/upstream-tickets.md:28-37`, `BACKLOG.md` §2). A "mint-on-payment" award through `createMintLock` therefore needs a fixed hook.
- `handleDelegateUnlock` has an access-control gap (D21): any group member can move the private mirror balance. Accepted while only BI is in the group (`BACKLOG.md:365-373`).
- The repo replaced the upstream atom with `RestrictedAtom`, which adds a party and executor gate and a cancel that releases delegated legs (`contracts/src/RestrictedAtom.sol:69-219`, `architecture-brief.md` §5.1).
- A prepare-only transaction wedged the coordinator. Fork patch E fixed it (`fork-commits.md:15`). **Conflict to check:** `ui/UX-REVIEW.md:131` says node1 still runs `rsfix` and that a BI→bank award DvP needs node1 patched. `docs/NOTES-rd-besu.md:14` and `fork-commits.md:3` say all four nodes run the patched image. Which image node1 runs today: `?` (a read-only `kubectl get` would answer it).

## 3. Bond lifecycle: what upstream covers and what v2 must add

**Upstream bond example** (`examples/bond`, tutorial https://lfdt-paladin.github.io/paladin/head/tutorials/bond-issuance/). It covers:
- Cash Noto with an ERC-20 tracker hook.
- An issuer+custodian Pente group.
- A public `BondTrackerPublic` with `issueDate`, `maturityDate`, `faceValue` and `currencyToken` (`shared/BondTrackerPublic.sol:40-64`).
- A private `BondTracker` that is both the hook and an ERC-20 mirror.
- Mint to the custodian only.
- `beginDistribution(discountPrice, minimumDenomination)`, an `InvestorList` whitelist, and a per-investor group with `BondSubscription`.
- A DvP through the atom.

The status enum stops at `ACTIVE` (`BondTrackerPublic.sol:13-20`). A case-insensitive search for `coupon|redemption|redeem` in `*.sol`, `*.ts`, `*.go` and `*.md` at `v1.0.0` matched **0 files**. Maturity is only a public date.

**Repo additions** (`noto-pente/contracts/src/BondTracker.sol`, `BondTrackerPublic.sol`): tranches and reopening, force-complete, burn of unsold units through an overridden `onBurn` (`BondTracker.sol:270-311`), and `RestrictedBondSubscription` and `RestrictedAtom`. `architecture-brief.md` §5.0.11 states there is no coupon, no redemption flow, no amendment of terms and no script for RD transfer or burn. `BACKLOG.md:186-188` mentions an "E9 redemption+burn" flow that passed in the predecessor backend. That backend is out of scope and not in this repo.

**Gaps and possible designs.** All rows below are inference unless they cite a source.

| Need | SRBI (zero-coupon, discount) | SBN (coupon) | Possible Noto + Pente implementation |
|---|---|---|---|
| Primary award | price below face: `discountPrice` already exists (`BondTracker.beginDistribution`) | price per auction result | Reuse the existing flow: mint to BI's custodian, then the DvP atom per bank. |
| Coupon | none | periodic RD to holders | BI reads holder balances from the private `BondTracker` ERC-20 mirror. BI is in the issuer+custodian group, so it sees all holders. BI then `transfer`s or `mint`s RD per holder. A record-date freeze is a status flag that makes `onTransfer`, `onPrepareUnlock` and `onCreateTransferLock` revert during the window. No atom is needed: there is only an RD leg. |
| Maturity | status `MATURED` | same | A BI-only function in `BondTracker` sets the private status and emits `PenteExternalCall` to `BondTrackerPublic` (the same pattern as `setActive`). Transfer hooks revert after that. |
| Redemption | face × units in RD vs DFABI | the same plus the last coupon | Atomic: the holder locks DFABI with `prepareUnlock` to BI (or BI uses `createBurnLock` and `prepareBurnUnlock`, available since `v1.0.0`); BI locks RD with `prepareUnlock` to the holder; one atom runs both. Simpler but not atomic: `burnFrom` (hooks mode only) plus an RD transfer. The repo has not exercised the burn-lock path with the vendored trackers: `?`. |
| Early redemption or buyback | n/a | optional | the same as redemption, before maturity, if the hook allows it |

## 4. Runtime deployment from an app (TypeScript SDK)

| Action | SDK call | JSON-RPC | Source |
|---|---|---|---|
| New Pente group | `new PenteFactory(client, "pente").newPrivacyGroup({members, evmVersion, endorsementType, externalCallsEnabled})`, then `.waitForDeploy()` | `pgroup_createGroup` | `paladin@v1.0.0:sdk/typescript/src/domains/pente.ts:37-47,93-113`; `pente.md:107-126` |
| Private contract in the group | `group.deploy({abi, bytecode, from, inputs})` | `pgroup_sendTransaction` without `to` | `pente.ts:148-170` |
| New Noto token | `new NotoFactory(client, "noto").newNoto(fromVerifier, {name, symbol, notary, notaryMode, options})` | `ptx_sendTransaction` type `private`, domain `noto`, constructor ABI | `sdk/typescript/src/domains/noto.ts:62-84,230-258` |
| Public Besu contract (tracker, factory) | `client.ptx.sendTransaction({type: TransactionType.PUBLIC, abi, bytecode, function: "", from, data})` | `ptx_sendTransaction` type `public` | `doc-site/docs/tutorials/public-storage.md:54-57`; repo `bond/src/index.ts:167-184` |
| Public call (`Atom.execute`) | the same with `to` and `function` | the same | repo `bond/src/index.ts:398-405` |

The repo already does all five at runtime: `bond/src/index.ts:113-232`, `bond/src/helpers/*.ts`, and Lensa's `ui/server/src/cli/bootstrap-noto.ts`, which runs the bond script.

**Identities and signers.**
- `from` is a key lookup (`name` or `name@node`) that the node's key manager resolves. Each node has `secretBackedSigners` `autoHDWallet` with `keySelector: .*`, so any name derives a key (`network/deploy/gen/paladin/templates/paladin.yaml:160-166`). `keymgr` signing over RPC is disabled (`:187`).
- The notary must resolve to an eth address (`noto.go:592-600`).
- Unless a fixed signing identity is configured, the Noto deploy transaction is signed by a random `noto.deploy.<uuid>` key (`noto.go:652-655`).
- Pente group members are identity locators. Every member's node receives the group off-chain (`pente.md:111-112`), so every member node must be reachable.

**Gateway constraint (repo).**
- OPA allows Noto and Pente deploy shapes **only on the issuer node (node1)**: `network/opa/bundles/bi/bi/notosetup/notosetup.rego:1-3`.
- A new contract or group stays denied for normal operations until `bundles/bi/bi/config/data.json` lists it and BI republishes the bundle. `bootstrap-noto.ts` prints exactly this (`ui/server/src/cli/bootstrap-noto.ts`, last lines).
- Banks cannot deploy, `burnFrom` or `transferFrom` through their gateways (`network/opa/README.md:38`).

An "asset factory" in v2 therefore needs either a policy-sync step after each deploy or a policy that recognizes contracts created by a known factory.

## 5. Decentralized topology: what exists and what is missing

**Exists** (`network/README.md:50-59`, `paladin.yaml`, `opa/README.md:3-20`):

| Per organization (BI, Bank A, Bank B on c1-jakarta; Bank C on c2-singapore) | Shared |
|---|---|
| Own QBFT Besu validator (chain id 1337), own Paladin node `node<N>`, own Postgres for Paladin, own Paladin operator | One genesis. One on-chain `evm-registry` (`paladin.yaml:250-253`). Domain registry addresses in static node config (`:213-220`). |
| gRPC transport on its own LoadBalancer `:9000`, mTLS, ACL-restricted (`paladin.yaml:173-183`) | OPA bundles: BI bundle plus a per-bank bundle, signed, pulled from `bundle-server` |
| `bank-gw-N` (Envoy + OPA) in front of its Paladin RPC `:8548` and Besu RPC `:8545`; keys in `node<N>.keys` | |

**Missing for "each bank: own frontend, own app DB, own Paladin node".**
1. **Per-bank application.** Lensa is one server that drives all four parties through their gateways (`ui/README.md:1-20`). There is no per-bank backend or frontend, no deployment for it in the bank namespaces, and no end-user authentication in front of a bank's node.
2. **App DB.** Only Paladin's own Postgres exists. Off-chain data (instrument terms, auction bids, KYC records, coupon schedules) has no store.
3. **Event intake.** Each bank app needs a receipt listener (`TransactionReceiptListener` over WebSocket, `pente.md:118-120`). Lensa scans history instead (`ui/server/src/adapters/noto.ts:137-206`).
4. **Notary and hook placement.** RD and DFABI notaries, the hook groups and the custodian all sit on node1 (BI) (`noto-pente/README.md:48`, `bond/src/index.ts:96-101`). With BI's node down, banks cannot settle: R2 is not met and the exemption is accepted (`findings/2026-11-24-r1-r2-r3-live.md`). A third bank being down does not block a transfer between two others (`findings/2026-12-16-lensa-node-off-demo.md`).
5. **Throughput.** Every RD transfer runs a chained Pente hook on node1. RD reached about 23 TPS at concurrency 96 to 288 before tuning (`paladin.yaml:191-197`). The ladder finding reports 16 TPS within the budget and at most 25.8 TPS with a growing queue (`docs/findings/2026-11-24-besu-tps-ladder.md:95`). v2's extra hooks would add work on that same path. Their cost is `?` until measured.
6. **Paladin CRs are manual** (`network/README.md:101`). A v2 that adds domain config needs a manual, approved CR change.

## 6. Reusable repo code

| Path | What it does | Reuse in v2 | Known issues |
|---|---|---|---|
| `noto-pente/bond/src/index.ts` | End-to-end issuance: cash Noto plus hooks, bond Noto plus `BondTracker`, public tracker, `RestrictedAtomFactory`, per-investor DvP | Skeleton of the asset factory and award DvP | Single-run script; identities fixed to node1 plus investors 1-3 |
| `noto-pente/bond/src/lib/{issue,transfer,outright,receipts,platform,reconcile}.ts` | Library split of issuance, transfer, secondary trade, receipt handling, reconcile (vendored into Lensa) | Service layer of a bank backend | — |
| `noto-pente/bond/src/helpers/{atom,bondtracker,bondsubscription,erc20tracker,investorlist}.ts` | Typed wrappers to deploy and call the private and public contracts | Direct | — |
| `noto-pente/bond/src/tests/live-*.ts`, `stress-noto.ts` | Live tests (issue, transfer, atom, cancel, privacy, BI offline) and the RD stress ladder | v2 regression and TPS | Not in CI |
| `noto-pente/contracts/src/BondTracker.sol` | Hook + ERC-20 mirror, distribution states, tranches and reopen, burn of unsold units, sale checks | Base for DFABI hooks; add maturity, coupon freeze and redemption | `BACKLOG.md` §1, 3-6 (status gates, reopen sizing, transfer-lock sale check, stale locks across tranches); D21 |
| `noto-pente/contracts/src/BondTrackerPublic.sol` | Public terms and status | Extend the status enum | Status-only for new series (`BACKLOG.md:381+`) |
| `noto-pente/contracts/src/RestrictedAtom.sol`, `RestrictedAtomFactory.sol`, `RestrictedBondSubscription.sol` | Gated atom (parties + executor, safe cancel), clone factory, subscription that emits the atom | Award, trade and redemption DvP | Two Pashov AI audit reports in `contracts/` |
| `noto-pente/contracts/vendor/paladin-v1.0.0/` | Upstream `NotoTrackerERC20`, `NotoLocks`, interfaces | Base classes | Mint-lock bug (`upstream-tickets.md` #2) |
| `noto-pente/swap-noto/src/index.ts` | Noto × Noto swap with two hook tokens | Bank-to-bank DFABI trade | Its `README.md` is upstream text about Zeto and does not match the code |
| `noto-pente/common/` | Upstream example `common` (node config loader) | Config pattern | — |
| `noto-pente/upstream-tickets.md` | SDK `pollForReceipt` without a deadline and axios without a timeout (#7, #8) | Wrap SDK calls with a deadline and an HTTP timeout | The `paladin-client` package named there as the mitigation is not in this repo |
| `ui/server/src/adapters/noto.ts`, `noto-connections.ts`, `policy/noto-config.ts`, `cli/bootstrap-noto.ts` | Lensa adapter: balances, history, award and transfer flows, gateway connections, `data.json` sync after deploy | Reference for a bank backend and the policy-sync step | Central server, not per bank |
| `ui/server/vendor/paladin-sdk/` | Vendored SDK build | — | Zeto depends on a local SDK checkout (`platforms/besu-paladin/README.md`, After adoption) |
| `network/opa/bundles/bi/bi/{noto,notosetup,check}/`, `seeds/` | Gateway rules for Noto and Pente: limits, hours, freeze, balances, deploy shapes | Keep as the RPC-layer policy, or move rules into hooks | 485/485 OPA tests in CI (`network/README.md:39`) |
| `benchmarks/requirements/tracks.json` (`besu-noto-pente`, line 82) | R1, R2, R3 and the TPS commands for this track | v2 acceptance runs | — |

## Gaps and open decisions

1. **Where policy lives.** Hooks (on-ledger, notary-enforced), OPA (gateway, per bank) or both. Which rule goes where (issuer-only mint, KYC whitelist, per-transaction cap, daily limit, trading hours, freeze)? Time-based rules inside hooks depend on Pente's `block.timestamp` (`?`).
2. **Hook group membership.** BI only (more privacy, single point of failure) or BI plus banks (observability, but every member must endorse every operation, and every member sees every amount).
3. **Notary placement.** Keep BI as notary of RD and DFABI (R2 stays unmet), or split the DFABI custodian or notary onto another node.
4. **Award DvP shape.** Mint to custodian, then lock and atom (works today). Or `createMintLock` (needs a fixed hook, upstream-tickets #2).
5. **Coupon model.** Coupon schedule source (app DB or on-chain terms), record-date freeze, RD source (BI mints new RD or transfers from a BI account), rounding rule.
6. **Redemption model.** Atomic burn-lock plus RD lock in one atom, or `burnFrom` plus a separate RD transfer. Whether early redemption or buyback is allowed.
7. **Asset-factory scope.** Which asset types (RD only once; SRBI and SBN per series?). Whether each series gets its own Noto + group + trackers (today's model) or one factory contract. How the gateway policy learns new addresses (manual republish today).
8. **App DB.** Per bank, owned by the bank: engine, what it stores, and whether it lives in `rd-zeto-<org>` (track namespaces) or a new namespace (needs an issue).
9. **Frontend and backend per bank.** Separate deployments per namespace versus one multi-tenant Lensa. End-user authentication in front of each node.
10. **Paladin version.** Stay on the fork (`89e34e2c8`) or move to `v1.0.1` when it is final. Node1 image to confirm (§2 conflict).

## Sources

Upstream (tag `v1.0.0` unless noted; also compared at `559567e38` and `main` on 2026-12-17):
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/domains/interfaces/INotoHooks.sol
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/domains/interfaces/IPenteExternalCall.sol
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/domains/noto/pkg/types/config.go, `abi.go`
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/domains/noto/internal/noto/noto.go, `hooks.go`, `handler_mint.go`
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/domains/pente/PentePrivacyGroup.sol
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/domains/noto/Noto.sol
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/shared/Atom.sol, `AtomFactory.sol`, `BondTrackerPublic.sol`
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/private/BondTracker.sol, `BondSubscription.sol`, `InvestorList.sol`, `NotoTrackerERC20.sol`
- https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/sdk/typescript/src/domains/noto.ts, `pente.ts`
- https://github.com/LFDT-Paladin/paladin/tree/v1.0.0/examples/bond
- Docs (`doc-site/docs/` at `v1.0.0`; site https://lfdt-paladin.github.io/paladin/head/): `architecture/noto.md`, `architecture/pente.md`, `architecture/atomic_interop.md`, `tutorials/bond-issuance.md`, `tutorials/public-storage.md`
- Per-tag file lists: `gh api repos/LF-Decentralized-Trust-labs/paladin/contents/domains/noto/internal/noto?ref=<tag>` and `.../solidity/contracts/domains/noto/Noto.sol?ref=<tag>` for `v0.0.5` … `v1.0.0`, `main`

Repo:
- `platforms/besu-paladin/README.md`, `network/README.md`, `network/deploy/gen/paladin/templates/paladin.yaml`, `network/opa/README.md`, `network/opa/bundles/bi/bi/notosetup/notosetup.rego`
- `platforms/besu-paladin/zeto/docs/fork-commits.md`, `platforms/besu-paladin/docs/NOTES-rd-besu.md`
- `platforms/besu-paladin/noto-pente/README.md`, `BACKLOG.md`, `upstream-tickets.md`, `docs/architecture-brief.md`, `findings/2026-11-24-r1-r2-r3-live.md`, `findings/2026-12-16-lensa-node-off-demo.md`
- `platforms/besu-paladin/noto-pente/bond/src/index.ts`, `bond/src/helpers/`, `bond/src/lib/`, `contracts/src/`, `swap-noto/`
- `ui/README.md`, `ui/UX-REVIEW.md`, `ui/server/src/adapters/noto.ts`, `ui/server/src/cli/bootstrap-noto.ts`, `ui/server/vendor/MANIFEST`
- `docs/findings/2026-11-24-besu-tps-ladder.md`, `benchmarks/requirements/tracks.json`
