# Noto notary availability and Operational Decentralization

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #3. Status: research input for the v2 spec. Nothing here was run against the cluster. The cluster API was unreachable from the research host (`kubectl`: `dial tcp 127.0.0.1:6443: connect: connection refused`), so no live state was read.

Builds on `docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md` (below: "v2 research"). Terms follow `GLOSSARY.md`.

## Answer

**With Noto in `notaryMode: "hooks"`, every Noto operation needs the notary's node and every node in the hook group to be online at that moment.** Two layers enforce this:

- Noto pins the coordinator to the notary's node (`COORDINATOR_STATIC`).
- The hook runs as a Pente transaction that needs endorsements from 100% of the group.

The sender's node must also be online, because it originates the transaction and signs it. The recipient's node does not have to be online for settlement. States reach it later by reliable delivery. It may still be needed when the transaction is submitted, to resolve its address (see `?` 1).

**What still settles while BI's node is down, with today's placement** (BI is notary of RD and DFABI, and the hook groups sit on BI's node): no Noto operation at all. The only exception is a lock that was already locked, prepared and delegated to an atom while BI was up. The atom can then `execute` or `cancel` it on the base ledger with no notary. In this repo, `RestrictedAtom` lets only BI execute, so with BI down a party can only **cancel**. Besu keeps producing blocks, as the R2 live run showed.

**What widens that set**, from cheapest to costliest:

1. **Pre-delegated DvP with a non-BI executor.** BI's hooks still approve each leg at lock, prepare and delegate time. Only the execution moves to a time when BI may be down. Cost: liquidity is locked in advance, received tokens can't be spent until the notary returns, and the private mirror catches up later.
2. **A DFABI notary off BI's node, with a hook group that excludes BI.** DFABI FoP between banks settles without BI. Cost: BI loses its veto over that Series and its view of it, which conflicts with R1 for DFABI. Whoever hosts the notary sees every movement of the Series.
3. Nothing else helps without forking Paladin:
   - A hook group that *includes* BI brings back the dependency on BI's node.
   - RD notaries hosted by banks would split RD into one token per bank.
   - The notary's node is fixed in the contract's on-chain config, so failover means only restarting BI's own node.
   - Pente has no k-of-n endorsement.

### Operation × parties that must be online

"Hook group" means every node that hosts a member of the Noto token's hook Pente group. The notary's node is always one of them (inference, see E5). "Now" means needed for the operation to settle. "Later" means needed only for something after settlement.

| Operation | Sender (originator) node | Notary node | Every hook-group node | Recipient / delegate node | Other |
|---|---|---|---|---|---|
| `mint` | now (sender = issuer) | now | now | resolve `to` address unless cached (`?` 1); states delivered later | base ledger |
| `transfer`, `transferFrom` | now | now | now | resolve `to` address unless cached (`?` 1); states delivered later | base ledger |
| `burn`, `burnFrom` | now | now | now | n/a | base ledger |
| `lock` (and `createTransferLock`) | now (owner) | now | now | n/a | base ledger |
| `prepareUnlock` | now (owner) | now | now | resolve recipients' addresses unless cached (`?` 1); unlock output states delivered later | base ledger |
| `delegateLock` | now (owner) | now | now | not needed (the delegate is an address) | base ledger |
| `unlock` of an undelegated lock | now | now | now | resolve unless cached; states later | base ledger |
| Atom creation | the caller only (public `AtomFactory.create`) | no | no | no | If the atom comes from a Pente DvP contract (upstream `BondSubscription` pattern), every member of *that* group must be online. |
| `Atom.execute()` (spends delegated locks) | the caller only: anyone for upstream `Atom`; only `executor` (= BI) for the repo's `RestrictedAtom` | **no** | **no** | no (states already delivered at `prepareUnlock`) | base ledger |
| `Atom.cancel()` | the caller only: anyone for upstream; executor or a party for `RestrictedAtom` | **no** | **no** | no | base ledger |
| `handleDelegateUnlock` hook (after a delegated spend or cancel) | n/a | later (runs when the notary node indexes the event) | later | n/a | It does not block settlement. It updates the private hook state, for example the ERC-20 mirror. |
| Spending tokens received through an atom | now (new owner) | now | now | n/a | a normal `transfer` |

The Besu base ledger needs a QBFT quorum. With four validators it survives one being down: the R2 run saw 46 blocks with BI's Paladin node down, and the node-off demo committed a Noto transfer with validator 3 off.

### What each placement option buys and costs

| Option | What settles with BI's node down | Privacy cost | Control cost | Verdict |
|---|---|---|---|---|
| **Today**: RD notary `cashIssuer@node1` with hook group `[cashIssuer]`; DFABI notary `bondCustodian@node1` with hook group `[bondIssuer, bondCustodian]` | No Noto operation. Cancel of an already-delegated `RestrictedAtom`. | none: BI sees everything (R1 met) | BI vetoes everything | R2 not met (matches the live run) |
| **Pre-delegated DvP, executor is not BI** (upstream `Atom`, or `RestrictedAtom` with a party as `executor`) | `execute` or `cancel` of DvPs prepared and delegated while BI was up, for both RD and DFABI legs | none beyond today. BI approved every leg through its hooks. | BI keeps its veto at the prepare stage but can't stop execution once it has delegated. Recipients can't spend until the notary returns. The mirror (`handleDelegateUnlock`) lags. D21 still applies. | Cheapest way to widen. Only works for trades decided before the outage. |
| **DFABI notary per Series on a non-BI node, hook group excludes BI** | DFABI `transfer` (FoP) and DFABI lock, prepare and delegate between banks. Not RD, so a new DvP still needs BI for the RD leg (or option 2). | The notary host sees every DFABI movement of the Series in cleartext. If it is a bank, it sees its competitors' holdings. BI no longer sees DFABI transfers, which breaks R1 for DFABI. | BI loses ledger-level policy (whitelist, Maturity freeze) for that Series. Policy would sit only in OPA, which is BI-signed but enforced at the gateways, or with the host. | Possible. It costs R1 and BI control. A neutral host would be a 5th Organization, which the glossary does not have. |
| **Same, but the hook group includes BI** | nothing: BI's node must endorse every hook again (100%) | BI sees everything | BI vetoes | No R2 gain. Avoid if the point is R2. |
| **RD notaries hosted by banks** | inference: transfers inside one bank's RD token | Each bank notary sees its token's flows | BI loses RD issuance control. RD splits into one Noto contract per notary, so interbank payment becomes a swap. | Rejected: it changes the Settlement Asset. |
| **Notary key or node failover** | nothing new: the same BI node identity comes back sooner | none | none | Not Operational Decentralization: BI's node is still the one that must be up. Map #1 also excludes HA. |
| **Pente k-of-n endorsement** | inference: hooks would settle with a minority of members down | n/a | n/a | Not available. The Pente domain hard-codes threshold = member count. Needs a fork. |
| **`basic` mode or `devUsePublicHooks`** | removes the hook-group dependency, not the notary dependency | public hooks expose `from`, `to` and `amount` on chain | `basic` drops custom policy | No R2 gain while BI is notary. Public hooks are development only. |

## Evidence

Versions: upstream `v1.0.0` (2026-06-25), fork base `559567e38` (upstream `main`, 2026-10-06), upstream `main` `67b3c0cf3` (2026-12-15), fork `radityaaa43/paladin` `89e34e2c8`. The fork has **no** diff from `559567e38` under `domains/noto`, `domains/pente`, `core/go/internal/sequencer/common`, `solidity/contracts/domains/noto` or `core/go/internal/transportmgr` (`git diff --stat 559567e38 89e34e2c8 -- …` is empty). I checked every claim below at `559567e38`. Where a `v1.0.0` line is cited, the same logic is present at `559567e38` and `main`. `Noto.sol` is byte-identical between `v1.0.0` and `559567e38`. URL base: `https://github.com/LFDT-Paladin/paladin/blob/<ref>/`.

### E1. The notary's node coordinates every Noto transaction (no failover)

- `domains/noto/internal/noto/noto.go` (`v1.0.0`: 758-763; `559567e38` and `main`: 769-770): `CoordinatorSelection: COORDINATOR_STATIC`, `StaticCoordinator: &decodedData.NotaryLookup`, `SubmitterSelection: SUBMITTER_COORDINATOR`.
- `core/go/internal/sequencer/common/selection.go:51-61` (`v1.0.0`): the static coordinator is the node part of that lookup. Only `COORDINATOR_ENDORSER` has a candidate list (`:66-84`).
- `NotaryLookup` is written into the deploy data at deploy time (`noto.go:611-623`, `v1.0.0`) and decoded from the contract config on every node (`noto.go:717-737`). `Noto.sol` has no function that changes the notary (`git grep -i "setNotary|changeNotary|newNotary"` matched nothing). The notary node is fixed per contract.
- Live run: node2 sent a `DelegationRequest` to node1, then hit `PD011206 … dial tcp …:9000: i/o timeout`. The transfer waited 90 s and settled after BI returned (`Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/findings/2026-11-24-r1-r2-r3-live.md:69-80`).

### E2. Sender signs, notary endorses

- `domains/noto/internal/noto/handlers.go:269-289` (`v1.0.0`; `559567e38`: 365): `buildEndorsePlan` makes the attestation plan a `SIGN` by the sender plus an `ENDORSE` by the notary. Lock, prepareUnlock and delegateLock use it (`handler_prepare_unlock.go:186`, `handler_delegate_lock.go:143`, `v1.0.0`).
- The coordinator asks the originator's node to assemble: `core/go/internal/sequencer/coordinator/transaction/assembling.go:109-126` (`SendAssembleRequest(ctx, t.originatorNode, …)`). The sender's node must therefore be up after delegation as well as at submit.

### E3. In hooks mode every operation becomes a Pente transaction in the hook group

- `noto.go:1196-1210` (`v1.0.0`): `wrapHookTransaction` turns the hook call into a private Pente `invoke(group, to, inputs)`. Only `devUsePublicHooks` makes it a public transaction.
- `noto.go:641-645`: in hooks mode, the on-chain notary of the Noto contract is `hooks.publicAddress`, the Pente privacy group contract. Base-ledger `transfer`, `mint` and `createLock` are `onlyNotary` (`Noto.sol:85-88, 274-300, 408-413`). So they run only as an external call from a Pente transition that passed endorsement.
- Pente on-chain check: `PentePrivacyGroup.sol:248-289` (`559567e38`) counts valid member signatures against `_endorsementConfig.threshold`.
- The threshold is the full member count. `PenteDomain.java:166` (`559567e38`) passes `resolvedVerifiers.size()` as the threshold at group deploy. `:102-108` says "the threshold is 100% right now". `:317-325` asks every member for an `ENDORSE`. The same holds at `main`.
- The docs say the same: "pente already depends on all nodes being available (because of the 100% endorsement model)" (`doc-site/docs/architecture/distributed_sequencer_protocol.md:351`, `v1.0.0`).
- Pente's *coordinator* fails over among members (`COORDINATOR_ENDORSER`, `PenteDomain.java:198-206`; failover rules `distributed_sequencer_protocol.md:357-375`). This does not help, because the endorsement still needs every member.
- Group membership is fixed at genesis. The `pgroup_*` RPCs have no add or remove member call (`core/go/internal/groupmgr/groupmgr_rpc.go:37-46`, `559567e38`).

### E4. A delegated lock settles without the notary

- `Noto.sol:408-425`: `createLock` is `onlyNotary` and sets `lock.spender = msg.sender`, the notary.
- `delegateLock` (`:714-732`) is `onlySpender`, so it goes through the notary and its hook. It replaces `spender` with the delegate, and only after both the spend and cancel commitments are set (`:725-727`).
- `spendLock` (`:594-598`) and `cancelLock` (`:633-637`) are `onlySpender`. They check the prepared hash (`:672-683`), with no notary signature. A delegated atom therefore spends or cancels with a plain base-ledger call.
- Docs: "Once the lock has been delegated, the notary and the lock creator can no longer interact with the locked states, until the delegate invokes the public ABI" (`doc-site/docs/architecture/noto.md:251-255`; site https://lfdt-paladin.github.io/paladin/head/architecture/noto/).
- Upstream `Atom.execute()` and `cancel()` have no caller check (`solidity/contracts/shared/Atom.sol:60-71, 102-108`).
- Repo `RestrictedAtom`: `execute()` reverts `NotExecutor` unless the caller is `executor` (`noto-pente/contracts/src/RestrictedAtom.sol:150-155`). `cancel()` allows the executor or a party (`:219-224`). The repo sets the executor to `bondCustodian` (BI): `bond/src/lib/outright.ts:246-254, 268-270`, `bond/src/index.ts:402`.
- The unlock output states go to the recipients at `prepareUnlock` time. `handler_prepare_unlock.go:170` (`559567e38`) adds them as info states, and each is distributed to `{notary, from, to}` (`handler_unlock_common.go:462`). So the recipient already holds the state data when the atom executes.
- Afterwards: when the notary node indexes a `NotoLockSpent` or `NotoLockCancelled` event whose spender is not the hook group, it sends `handleDelegateUnlock` into the hook group (`domains/noto/internal/noto/events.go:130-157, 199-271`, `v1.0.0`; `559567e38`: 165-168). Only the notary node does this (`domainConfig.IsNotary`). It is asynchronous to settlement.
- The block indexer restores its checkpoint on restart (`core/go/pkg/blockindexer/block_indexer.go:184-187, 312-316`, `559567e38`). Inference: a notary node that was down replays the event and runs the hook when it returns.

### E5. Recipient and delegate nodes

- State delivery is reliable. `TransferState` sends `RMTState` through `SendReliable` (`core/go/internal/statemgr/state_transfer.go:59-64`, `v1.0.0`). `SendReliable` "is persisted to the DB … then sent on the wire with indefinite retry including over node restart, until an ack is returned" (`core/go/internal/components/transportmgr.go:107-115`). The recipient's node is therefore not needed for settlement.
- Address resolution is the catch. Noto `Init` lists `to` and the unlock recipients as required verifiers (`handler_transfer_common.go:45-51`, `handler_unlock_common.go:424-437`, `handler_mint.go:69`, `559567e38`). `lock` and `delegateLock` list only notary and sender (`handler_lock.go:66`, `handler_delegate_lock.go:56`).
- A remote lookup goes to the owning node over the transport unless it is in an in-memory LRU cache (`core/go/internal/identityresolver/identityresolver.go:120-195`; capacity 1000, `config/pkg/pldconf/identityresolver.go:23-27`; LRU, `toolkit/go/pkg/cache/cache.go:23,66-67`). Whether a transfer to an offline recipient fails at that step: `?` 1.
- Inference: the notary node must itself host a hook-group member. Assembly runs on the originator's node (E2), and the notary node originates the chained Pente invoke `from: NotaryLookup` (`events.go:260-268` shows the same pattern for the delegate-unlock hook). Only member nodes hold the group's private state. The upstream docs only say the group may be "visible only to the notary" or include others (`noto.md:527-530`).

### E6. The repo's placement today

- `bond/src/index.ts:97-100`: `cashIssuer`, `bondIssuer` and `bondCustodian` are all on node 0 (BI).
- RD: hook group `members: [cashIssuer]` (`:115-116`), Noto `notary: cashIssuer`, `notaryMode: "hooks"` (`:132-136`).
- DFABI: hook group `[bondIssuer, bondCustodian]` (`:159-160`), `notary: bondCustodian` (`:203-207`).
- Per-investor DvP group `[investor, bondCustodian]` (`:259-260`).
- Each owner delegates its own lock (`:388, 394`). The custodian executes the atom (`:402`).

### E7. Live findings compared

- `findings/2026-11-24-r1-r2-r3-live.md:69-80`: with BI's Paladin node deleted, an RD transfer submitted on node2 got no receipt in 90.3 s. The base ledger kept producing blocks (46). The queued transfer settled after BI returned, with no fund loss. This matches E1 and E3: notary node and hook group both on node1. Its follow-up (`:101-102`) asks for "a notary that is not BI (or a notary with failover)". Options B and E above answer it: a non-BI notary works only for non-RD Series and costs R1. Failover is not decentralization.
- `findings/2026-12-16-lensa-node-off-demo.md:37-44, 50, 55`: with Bank B's validator off, an A→C RD transfer committed. That fits the table: Bank B is not sender, notary, hook member or recipient, and QBFT keeps quorum at 3 of 4. With Bank B's *Paladin* node off, Lensa refused before submit because its health check needs all four nodes. The ledger's behavior was not observed. The table predicts A→C or A→B settles if Bank B is not the recipient. For A→B, it depends on `?` 1.
- Neither run tested option 1. No live run has executed or cancelled a pre-delegated atom with node1 down.

## Unverified (`?`)

1. **Recipient offline at submit.** Does a `transfer` or `prepareUnlock` to an identity on a down node fail or hang at verifier resolution? Or does it go through when the sender's node has the address cached, or when `to` is given in a form that needs no remote lookup? Not tested. The code path is E5.
2. **Pre-delegated atom with BI down.** `Atom.execute()` (upstream, or `RestrictedAtom` with a party executor) while node1 is down. Then: do recipients see confirmed states, and does `handleDelegateUnlock` run once node1 returns (inference from E4)? Not tested live.
3. **Noto transfer with an uninvolved bank's Paladin node off.** Bypassing Lensa. Predicted to settle. Not observed (node-off demo follow-up).
4. **Upgrading Noto to change the notary.** `Noto.sol:167` allows a UUPS upgrade by the notary, which is the hook group in hooks mode. Whether an upgrade could change the `NotaryLookup` that every node decodes from the contract config: not checked. Treated as "no notary change" above.
5. **Two live instances of one node name** (active and standby node1) for notary failover. Not supported by anything found. Not checked further, because map #1 excludes HA.
6. **Node1 image.** v2 research §2 conflict. Still open, because the cluster was unreachable.

## Sources

Upstream (`https://github.com/LFDT-Paladin/paladin/blob/<ref>/…`, refs `v1.0.0`, `559567e38`, `main`@`67b3c0cf3`):
- `domains/noto/internal/noto/noto.go`, `handlers.go`, `events.go`, `hooks.go`, `handler_transfer_common.go`, `handler_unlock_common.go`, `handler_prepare_unlock.go`, `handler_delegate_lock.go`, `handler_lock.go`, `handler_mint.go`
- `domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java`
- `solidity/contracts/domains/noto/Noto.sol`, `solidity/contracts/domains/pente/PentePrivacyGroup.sol`, `solidity/contracts/shared/Atom.sol`
- `core/go/internal/sequencer/common/selection.go`, `core/go/internal/sequencer/coordinator/transaction/assembling.go`
- `core/go/internal/components/transportmgr.go`, `core/go/internal/statemgr/state_transfer.go`, `core/go/internal/identityresolver/identityresolver.go`, `core/go/internal/groupmgr/groupmgr_rpc.go`, `core/go/pkg/blockindexer/block_indexer.go`
- `config/pkg/pldconf/identityresolver.go`, `toolkit/go/pkg/cache/cache.go`
- Docs: `doc-site/docs/architecture/noto.md`, `distributed_sequencer_protocol.md`; site https://lfdt-paladin.github.io/paladin/head/architecture/noto/ and https://lfdt-paladin.github.io/paladin/head/architecture/pente/
- Fork: `https://github.com/radityaaa43/paladin/tree/89e34e2c8` (no diff in the paths above from `559567e38`)

Repo `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/`:
- `bond/src/index.ts`, `bond/src/lib/outright.ts`, `contracts/src/RestrictedAtom.sol`
- `findings/2026-11-24-r1-r2-r3-live.md`, `findings/2026-12-16-lensa-node-off-demo.md`
