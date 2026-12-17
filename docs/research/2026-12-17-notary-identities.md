# Dedicated notary identities with BI-only hook groups

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #29. Verifies the identity model in the #7 decision (ADR `docs/adr/0002-bi-notary-and-limited-operational-continuity.md`). Status: research input. Source reading only. Nothing was run on the cluster.

Sources: upstream Paladin at the fork base `559567e38` (`L` = `https://github.com/LFDT-Paladin/paladin/blob/559567e38c386b8c89b1ae414fee6ce76dd3fe61/`), checked against `v1.0.0` where noted. The fork `89e34e2c8` changes nothing in `domains/noto`, `domains/pente` or the Noto Solidity contracts (version-baseline research §3), so `559567e38` is what the fork runs. Repo code: `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/` (below: `bp/`). Terms follow `GLOSSARY.md`.

## Answer

**Overall: the model works on the fork baseline without Paladin changes, with one hook-contract change and one `RestrictedAtom` change.** The separation is logical only, and it is weaker than "the notary has no issuer rights" suggests (see the caveat after the table).

| # | Sub-question | Verdict | Reason |
|---|---|---|---|
| 0 | Per-Asset-Instance notary identity (`rd.notary`, `srbi-001.notary`, ...) separate from `bi.rd.minter`, `bi.custodian`, `bi.settlement.executor`, all on BI's node, with BI-only hook groups | **supported** | Each Noto deploy takes its own `notary` lookup and its own `hooks.privateGroup/publicAddress/privateAddress`. Noto does not check that the notary relates to the group (E1). Each name gets its own derived key (E4). In hooks mode Noto applies no mint restriction of its own, so the hook decides who may mint (E2). |
| 1 | Must the hook group contain the notary identity? | **not required** (inference from code, not tested live) | The node that runs the notary must hold the group's private state, because assembly runs on the originator's node and signs with the `from` key there. Any member identity on that node is enough. Pente accepts any `from` address; it does not have to be a member (E3). In a BI-only group the condition holds anyway. |
| 2 | `msg.sender` vs `sender` in the hook, so `bi.rd.minter` can mint without giving the notary identity issuer rights | **supported, needs a hook-contract change** | `msg.sender` is always the notary identity's address. `sender` is the requester, and the notary node verifies the requester's signature before passing it on (E2). The repo's `BondTracker` already runs this split live: notary `bondCustodian`, minter `bondIssuer`. Upstream `NotoTrackerERC20` (the RD tracker today) authorizes mint as `sender == deployer`, and it never checks `msg.sender`. RD needs a tracker that stores the minter and the notary explicitly and checks both. |
| 3a | Identity resolution and key derivation for several identities on one node (`autoHDWallet`, `keySelector: .*`) | **supported** | All names match the one wallet. The key manager splits a name on `.` and gives each segment its own HD index. So every name gets a distinct key, and each Pente group gets distinct endorser keys (`<member>.<salt>`). Hyphens and dots are allowed in names (E4). |
| 3b | One hook group serving several Asset Instances with different notary identities | **supported, with a coupling cost** | The group's public address can be the on-chain notary of several Noto contracts. Each Asset Instance then needs its own hook contract, or one hook keyed on `prepared.contractAddress`, that knows its own notary address. Cost: one Pente sequencer and one 100%-endorsement path for all of them. Any contract in the group can call any of those Noto contracts (E5, inference). |
| 4 | `RestrictedAtom` with several executors (every settlement party plus `bi.settlement.executor`), cancel only by parties before finality, releasing both locks | **needs a contract change** | `execute()` allows exactly one `executor`. `cancel()` already allows the executor or any party, only while `Pending`. Execute and cancel are mutually exclusive. Cancel releases every delegated leg through `cancelLock`, isolated per leg, and `retryRelease` retries a failed leg. Missing: execution by parties, and a decision on whether `bi.settlement.executor` may cancel (it can today) (E6). |

**Caveat on "a notary identity has no issuer rights".** At the hook-policy level this holds once the hook checks `sender == minter`: a mint *requested* by `rd.notary` reverts. At the platform level it does not. Base-ledger `Noto.mint` checks only that `msg.sender` is the Pente group contract, and it does not verify the requester signature on chain. The group contract runs every `PenteExternalCall` that any contract in the group emits. Pente accepts a `from` that is not a member. Together these mean any identity that can submit a Pente transaction on a node holding the group's state can call the hook with a forged `sender`, or deploy a contract that calls `Noto.mint` directly (E3, E5; inference from code). Paladin enforces no per-identity authorization in the repo's configuration. So the real boundary is RPC access to BI's node, not the identity name. The #7 decision already says "logical separation only". This sharpens it: separation of duties between BI identities is a BI operational control (API access, the backend's choice of `from`), not a ledger guarantee.

## Evidence

### E1. Notary and hook group are independent per-instance deploy parameters

- `InitDeploy` requires `options.hooks.publicAddress`, `privateAddress` and `privateGroup` in hooks mode. It resolves only `params.Notary` as a verifier. It never checks that the notary belongs to the group (`domains/noto/internal/noto/noto.go:569-606`, `L`).
- `PrepareDeploy` stores `NotaryLookup` as the fully qualified notary name. In hooks mode it sets the on-chain notary to `hooks.publicAddress`, the Pente group contract (`noto.go:617-628, 647-651`).
- `InitContract` decodes the stored lookup on every node. It sets `IsNotary` when the lookup's node is the local node, and pins the coordinator to `NotaryLookup` (`COORDINATOR_STATIC`) (`noto.go:734-747, 768-771`; `v1.0.0` `noto.go:712`).
- So `rd.notary@node1`, `srbi-001.notary@node1` and so on are just different `notary` values per Noto deploy. All of them coordinate on node1.
- Upstream docs: the hooks contract "may be deployed into a privacy group only visible to the notary, or into a group that includes other parties for observability" (`doc-site/docs/architecture/noto.md:527-530`, `v1.0.0`, https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/doc-site/docs/architecture/noto.md).
- Repo precedent: the bond Noto is deployed with `notary: bondCustodian`, while `bondIssuer` deploys the tracker and is the minter (`bp/noto-pente/bond/src/index.ts:158-233`).

### E2. `msg.sender` and `sender` in the hook

- The docs: "The `msg.sender` for each hook transaction will always be the resolved notary address, but each hook will also receive a `sender` parameter representing the resolved and verified party that sent the request to the notary." Basic-mode constraints are off in hooks mode, and "it is the responsibility of the hooks to enforce policies, such as which senders are allowed to mint" (`noto.md:544-549`, `v1.0.0`; same text at `559567e38` line 544).
- Code path for `msg.sender`:
  - Noto's mint endorsement returns `ENDORSER_SUBMIT` (`handler_mint.go:169`).
  - The coordinator turns that into `ENDORSER_MUST_SUBMIT` (`core/go/internal/sequencer/coordinator/endorsing.go:311-312`) and sets the signer to the endorser's lookup, which is the notary (`core/go/internal/sequencer/coordinator/transaction/ready_for_dispatch.go:39-50`).
  - The chained private transaction gets `From: prep.Signer` (`core/go/internal/domainmgr/private_smart_contract.go:442-463`; dispatched at `coordinator/transaction/dispatch.go:183-192`).
  - Pente runs the EVM call with the `from` verifier as sender (`PenteDomain.java:296`).
  - Result: `msg.sender` = the notary identity's own address (not group-scoped).
- The `handleDelegateUnlock` hook is a fresh transaction `From: domainConfig.NotaryLookup`, sent only on the notary node (`events.go:165-172, 270-284`).
- Code path for `sender`:
  - `hookInvoke` sets `Sender: senderID.address`, resolved from `tx.Transaction.From` (`handler_mint.go:227-253`).
  - The notary checks the requester's signature before it endorses (`handler_mint.go:165`).
  - In hooks mode `checkAllowed` returns nil at once, so Noto itself puts no limit on who may mint (`handler_mint.go:48-59`).
- Hook signature: `onMint(address sender, address to, uint256 amount, bytes data, PreparedTransaction prepared)` (`solidity/contracts/domains/interfaces/INotoHooks.sol:25-30`).
- Upstream sample `NotoTrackerERC20`:
  - `_notary = msg.sender` is set in the constructor, i.e. to whoever deploys the tracker.
  - `onlyNotary(sender)` checks the **`sender` parameter** against it, on `onMint`, `onPrepareMintUnlock` and `onCreateMintLock` (`solidity/contracts/private/NotoTrackerERC20.sol:14-36, 110-117, 152-159, 207-213`).
  - No function checks `msg.sender`.
  - So with this tracker, "notary" really means "minter = tracker deployer". Deployed by `rd.notary`, the notary could mint. Deployed by `bi.rd.minter`, only the minter could mint, under a misleading name, and with nothing binding `msg.sender`.
  - The repo uses this contract unmodified for cash/RD (`bp/noto-pente/bond/src/index.ts:123-127`; dual-hooks research, D21 section).
- Repo `BondTracker`:
  - `_issuer = msg.sender` (the deployer, `bondIssuer`) and `_custodian` are set in the constructor.
  - `onMint` is `onlyIssuer(sender)` (`bp/noto-pente/contracts/src/BondTracker.sol:99-118, 239-245`).
  - The notary is `bondCustodian`, so in every bond mint `msg.sender` = custodian and `sender` = issuer. This is the separation #7 asks for, already deployed.
  - `handleDelegateUnlock` gates on `msg.sender == _issuer || msg.sender == _custodian` (`BondTracker.sol:500-520`).
- What an RD hook needs (inference, not built): store `notary` and `minter` explicitly. Require `msg.sender == notary` on every hook, including `handleDelegateUnlock`. Require `sender == minter` on the mint-type hooks.

### E3. Hook-group membership and the notary node

- Pente does not require `from` to be a member. `initTransaction` asks only for the `from` verifier (`PenteDomain.java:223-237`). Assembly comments: "the signing address of the sender of this transaction (which can be any eth address)". The endorsement plan lists all group members (`PenteDomain.java:312-325`).
- Assembly runs on the originator's node. The coordinator sends `AssembleRequest` to `t.originatorNode` (`core/go/internal/sequencer/coordinator/transaction/assembling.go:135-151`).
- Pente assembly loads private account state through the local state query context and signs the EVM transaction with the key of `from` (`PenteDomain.java:295-305`; `PenteTransaction.java:247-257`). The base-ledger transition's required signer is `from` (`PenteDomain.java:495`).
- Private states are distributed to the group-scoped member lookups, i.e. to member nodes (`PenteTransaction.java:321, 343, 368`).
- The notary node originates every hook transaction (E2).
- **Inference:** the notary node must host at least one member, so that it holds the group state to assemble against. The member can be any identity on that node. The notary identity does not need to be one. The live repo always has the notary as a member (`cashIssuer` in `[cashIssuer]`, `bondCustodian` in `[bondIssuer, bondCustodian]`), so a non-member notary is untested (`?` 1).
- Membership is set at group genesis. The threshold is 100% (`PenteDomain.java:102-104, 112-114`, and the `resolvedVerifiers.size()` threshold noted in the notary-availability research, E3). Each extra BI member adds one endorsement signature on node1 and no availability cost.

### E4. Several identities on one node

- Repo config: one signer `signer-1`, `type: autoHDWallet`, `derivationType: bip32`, `keySelector: .*` (`bp/network/deploy/gen/paladin/templates/paladin.yaml:160-166`). The operator maps this to an embedded BIP32 wallet with that key selector (`operator/internal/controller/paladin_controller.go:1125-1150`, `L`).
- The wallet is chosen by regex match on the identifier (`core/go/internal/keymanager/wallets.go:57, 86-95`). With `.*`, every identity uses `signer-1`.
- Key path: "We split it into segments by "." and create-or-update the index at each level" (`core/go/internal/keymanager/key_resolver.go:81-97`), under base path `m/44'/60'` (`toolkit/go/pkg/signer/hd_key_derivation.go:36`).
  - `rd.notary`, `srbi-001.notary`, `bi.rd.minter`, `bi.custodian` and `bi.settlement.executor` therefore get distinct leaf indexes, so distinct keys and addresses. `bi.*` names share the `bi` parent segment with different leaves.
  - **Inference:** sharing a parent does not let one key derive another without the seed.
- Name rules: identity and node are letters or digits, with `.`, `_`, `-` allowed except at the start or end, max 128 characters (`sdk/go/pkg/pldtypes/private_identity_lookup.go:37-63`; `sdk/go/pkg/pldtypes/string_validation.go:29-45`). `srbi-001.notary` is valid. Pente's group-scoped endorser name `<member>.<salt hex>@node` (`PenteTransaction.java:392-415`) adds about 67 characters. **Inference:** this stays under 128 for the proposed names.
- Resolution: other nodes resolve `rd.notary@node1` by asking node1 over the transport, with an LRU cache (notary-availability research, E5).

### E5. One group for several Asset Instances

- Nothing in Noto stops several Noto contracts from using the same `privateGroup`/`publicAddress` (E1).
- `PentePrivacyGroup._transition` runs every external call in the transition with no check on which private contract emitted it (`solidity/contracts/domains/pente/PentePrivacyGroup.sol:158-204`).
- `Noto.mint` is `onlyNotary`, which compares `msg.sender` with the stored notary (the group address). `Noto.mint` emits the requester signature but does not verify it (`solidity/contracts/domains/noto/Noto.sol:85-88, 295-312`).
- **Inference:**
  - In a shared group, a hook contract (or any contract in the group) for one Asset Instance can mint or move another instance's token.
  - Isolation between instances then rests on every contract in the group being correct, plus the BI-only rule.
  - All instances' hook traffic goes through one Pente contract, so one sequencer and one endorsement path.
  - A separate group per Asset Instance avoids both, at the cost of one group deploy per Series. This is the trade-off left to #10.

### E6. `RestrictedAtom` authority

- Upstream `Atom`: `execute()` and `cancel()` have no access control. `cancel()` only sets `Cancelled` and does not release delegated locks (`solidity/contracts/shared/Atom.sol:60-108`, `L`).
- Repo `RestrictedAtom` (`bp/noto-pente/contracts/src/RestrictedAtom.sol`):
  - Stores one `executor` and `_parties` (`:96-136`).
  - `execute()` requires `msg.sender == executor` and status `Pending`, and flips to `Executed` before the calls (`:150-171`).
  - `cancel()` allows `executor` or any party, only while `Pending`. It flips to `Cancelled`, then `_attemptRelease` runs each `CancelOperation` (`:219-232`).
  - `_attemptRelease` skips a leg whose lock spender is not the atom. Otherwise it calls that leg's `cancelLock` with a non-reverting call (`:250-276`).
  - `retryRelease(index)` retries a failed leg while `Cancelled` (`:240-248`).
- Noto's `cancelLock` is `onlySpender`, so only the atom can release a delegated lock (`Noto.sol:633-637`).
- The factory takes a single `executor` (`RestrictedAtomFactory.sol:33-43`). `outright.ts` passes `bondCustodian` as executor and the two traders as parties (`bp/noto-pente/bond/src/lib/outright.ts:243-253`).
- Against #7:
  - "Executor = every settlement party + BI executor": **not met.** The minimal change is `execute()` accepting `msg.sender == executor || _isParty(msg.sender)`. Pass `bi.settlement.executor` as `executor` instead of `bondCustodian`.
  - "Cancel only by settlement parties with cancellation authority, before finality": partly met. "Before finality" = `Pending` (met). Execute/cancel exclusion (met). Today the executor can also cancel. If #7 means BI's executor must not cancel, drop `executor` from the `cancel()`/`retryRelease()` gates. If it means only some parties may cancel, add a separate canceller set.
  - "Release or recover both locks": met for every **delegated** leg, isolated per leg, with retry.
  - A leg that was prepared but never delegated to the atom is skipped. The owner keeps it, but a private `unlock` of a prepared lock fails (dual-hooks research, failure cases). Recovery goes through a fresh cancel atom, which needs BI's notary online. Nothing stays locked permanently, but this path is not notary-free.

## Unverified (`?`)

1. **Non-member notary, live.** A Noto instance whose notary identity is not a member of the hook group, with another identity on the same node as the member (E3). Not run. Cheap to test: deploy a group `[bi.hooks@node1]` and a Noto with `notary: rd.notary@node1`.
2. **Non-member `from` into a Pente group.** That a non-member identity on a member node can invoke or deploy in the group (the basis of the caveat). Inferred from `PenteDomain.java:223-237, 312`. Not run.
3. **Restricting who may submit as which identity.** Paladin has an RPC authorizer plugin hook (`config/pkg/pldconf/rpcauthmgr.go:17-24`). The repo config sets none. Whether a plugin can restrict `from` per caller: not checked.
4. **Which tracker build the live DFABI Series run** (carried over from the dual-hooks research).
5. **Noto UUPS upgrade changing the notary** (#7 low-priority item). Not examined here.
6. **Name length with real salts.** Not computed for the longest proposed Series name.
