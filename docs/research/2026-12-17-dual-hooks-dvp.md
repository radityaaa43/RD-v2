# Atomic DvP with two Noto hooks-mode legs (RD × DFABI Series)

Date: 2026-12-17. Ticket: #6. Builds on `docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md` (cited below as "prior research"); it does not repeat it. Nothing here was run against the cluster.

## Answer

**Yes.** An atomic DvP works when both legs are Noto tokens in hooks mode with separate hook groups. The protocol does not tie the two legs together until `execute()`. Each leg runs `lock`, `prepareUnlock` and `delegateLock` through its own notary and its own Pente hook group. Only the public atom joins the legs. `execute()` is one base-ledger transaction that calls `spendLock` on both Noto contracts. **No hook runs inside `execute()`.** Once both legs are delegated to the same atom, neither notary, neither hook group and neither owner can change or spend a lock (source-backed, see Evidence). So a hook cannot make one leg fail at execute time. Hooks can reject a leg only earlier, at lock, prepare or delegate. They see the result only after the commit, through `handleDelegateUnlock`.

**The repo already exercises it, with a caveat.** Upstream examples do **not** pair two Noto hooks-mode legs. At `v1.0.0`, `559567e38` and `main`, the upstream `examples/bond` cash token is `notaryMode: "basic"`, which refutes the ticket's premise. Upstream `examples/swap` pairs a Zeto cash leg with a Noto hooks asset. The repo changed both examples. Its `bond` issuance, its `bond` outright trade and its `swap-noto` all run two hooks-mode legs, each with its own Pente group. The live e2e report records them passing, including the cancel of a pending atom with both legs delegated. **But both hook groups have only BI members, and both sit on node1.** Not exercised:

- a hook group with a bank member;
- a hook group or notary on a node other than BI's;
- the RD group and a DFABI Series group on different nodes.

**Lock recovery** depends on how far the flow got:

- **Not yet delegated:** the owner recovers with a "cancel atom". The repo's `rollback()` does this: prepare to self if needed, build an atom of the cancel calls, delegate, execute.
- **Delegated to the trade atom:** only that atom can release the lock. Upstream `Atom.cancel()` would strand it forever. The repo's `RestrictedAtom.cancel()` releases it, and `retryRelease()` covers a failed release.
- **After execute:** settlement is final on the base ledger. A `handleDelegateUnlock` revert only desyncs the hook's private mirror; it never undoes the settlement.

**D21 matters once a hook group has more than one member.** Any group member can call these hooks and helpers inside the group:

- upstream `NotoTrackerERC20.handleDelegateUnlock`. The repo's RD tracker uses it **without a gate**.
- the unguarded public `NotoLocks` helper. This is newly found here; it is inference and was not tested.

Either call can corrupt the private mirror. The repo's `BondTracker` gate (`issuer || custodian` + recipient cross-check) closes the first hole for the DFABI leg, but not the `NotoLocks` one.

## Which flows already run two hooks-mode legs

| Flow | Leg A (hook group → members, notary) | Leg B (hook group → members, notary) | Atom | Source |
|---|---|---|---|---|
| Upstream `examples/bond` (v1.0.0, fork base, main) | cash: **basic mode**, no hook group, notary `cashIssuer` | bond: hooks, `[bondIssuer, bondCustodian]`, notary `bondCustodian` | upstream `Atom` via `BondSubscription` | `examples/bond/src/index.ts:67-68,95-96,145-146` |
| Upstream `examples/swap` | cash: **Zeto** | asset: hooks, `[assetIssuer]`, notary `assetIssuer` | upstream `Atom` | `examples/swap/src/index.ts:100-102,112-113,135-136` |
| Repo `bond` issuance (`index.ts`) | RD/cash: hooks, `[cashIssuer]`, notary `cashIssuer`, `NotoTrackerERC20` | DFABI/bond: hooks, `[bondIssuer, bondCustodian]`, notary `bondCustodian`, `BondTracker` | `RestrictedAtom` through `RestrictedBondSubscription` in an `[investor, bondCustodian]` group | `noto-pente/bond/src/index.ts:113-146,157-217,256-408` |
| Repo `bond` outright (secondary) | same RD group | same DFABI group | `RestrictedAtom` from the public factory, executor `bondCustodian` | `noto-pente/bond/src/lib/outright.ts:234-269` |
| Repo `swap-noto` | asset: hooks, `[assetIssuer]` | cash: hooks, `[cashIssuer]` | `RestrictedAtom`, executor `investor2` | `noto-pente/swap-noto/src/index.ts:72-142,236-273` |

All hook-group members and both notaries in the repo flows are identities on node1 (`bond/src/index.ts:96-101`, `swap-noto/src/index.ts:47,51-54`). Live results: e2e report 2026-10-17 (`noto-pente/docs/e2e-report-2026-10-17.md:5,27-28,32,58,68,80,86`) and R3 in `noto-pente/findings/2026-11-24-r1-r2-r3-live.md:82-89`.

## Step ordering

Legend: **L** = RD leg (owner: buyer), **D** = DFABI leg (owner: seller), **N_x** = leg x's notary node, **G_x** = leg x's hook group. In hooks mode, each private Noto op works like this:

1. The owner's node asks N_x to endorse.
2. N_x wraps the base-ledger call in a Pente `invoke` on G_x, sent from the notary identity.
3. Every member of G_x endorses (100%).
4. The hook emits `PenteExternalCall`, and the Pente transition calls Noto in the same base-ledger transaction (prior research §1; `pente.md:65,75-76,219`).

| # | Step | Signer / runs on | Needs | Can run in parallel with |
|---|---|---|---|---|
| 1 | `lock` on L and on D → `lockId` | each owner → N_x → G_x (`onLock`) | owner's unlocked balance | the other leg's 1-2 |
| 2 | `prepareUnlock(lockId, recipients=[counterparty])` on each leg → `unlockCall`, `cancelCall` | each owner → N_x → G_x (`onPrepareUnlock`); on-chain `updateLock` sets `spendCommitment`, `cancelCommitment` and a fresh random `spendTxId` | step 1 of the same leg | the other leg's 1-2 |
| 3 | Create the atom with both `unlockCall`s (and, for `RestrictedAtom`, both `cancelCall`s + lockIds, parties, executor) | any base-ledger account, or a Pente external call (issuance: `RestrictedBondSubscription.distribute()`) | step 2 of **both** legs, because the atom's address must exist before delegation | — |
| 4 | `delegateLock(lockId, delegate=atom)` on each leg | **the lock owner only** (the notary checks the lock owners) → N_x → G_x (`onDelegateLock`) | step 3; the lock must be prepared (both commitments non-zero) | the other leg's 4 |
| 5 | `atom.execute()`, which calls `spendLock` on both Noto contracts in one transaction | `RestrictedAtom`: executor only. Upstream `Atom`: anyone | step 4 of **both** legs confirmed on chain. **Needs no notary node and no hook group** | — |
| 6 | `handleDelegateUnlock` on each G_x | each N_x, triggered by its own `NotoLockSpent` event, as a new private transaction from the notary identity | step 5 confirmed; N_x up; every member of G_x up (inference) | the other leg's 6 |

Ordering constraints:

- **Within a leg**, steps 1 → 2 → 4 must run in order. After step 4, `updateLock` reverts with `LockImmutable`, so the prepared unlock can no longer change.
- **Across legs**, the only sync points are step 3 (needs both `unlockCall`s) and step 5 (needs both delegations). The two notaries and the two hook groups never coordinate with each other. Upstream docs say the approvals can run in parallel (`atomic_interop.md:90-103`).
- **Step 6 is asynchronous and independent per leg.** The repo saw the tracker lag the base ledger by a few seconds (`e2e-report-2026-10-17.md:97`, F4).
- **Primary Award only:** a third Pente group (`[investor, bondCustodian]`) records both prepared calls and creates the atom. Its members must also be up for step 3 (`bond/src/index.ts:256-383`). Outright and swap create the atom through the public factory instead.

## Failure cases

"Lock state" uses the Noto V1 model (`noto.md:586-629`): `LOCK` (spender = notary, the Pente group), `PREPARED` (`LOCK` + commitments), `DELEGATED` (spender = atom), spent or cancelled (lock deleted).

| Case | Lock state left | Recovery | Basis |
|---|---|---|---|
| A hook reverts at `onLock` / `onPrepareUnlock` / `onDelegateLock`, e.g. a whitelist miss | That leg stays at its previous stage (no lock / `LOCK` / `PREPARED`). The other leg is unaffected. | The leg is not delegated, so use the cancel-atom rollback. If the leg is unprepared, `prepareUnlock` to self first. Then build an atom of the `cancelCall`s, the owners delegate to it, and the executor executes. A **private `unlock` does not work** once prepared: the repo saw `NotoInvalidUnlockInputs`. **Inference** from source: a `spendTxId` mismatch would also revert it. | `outright.ts:322-372`, `Noto.sol:664-670`, `handler_prepare_unlock.go:54,143` |
| "One leg's hook reverts at execute" | **Cannot happen as stated.** `execute()` runs no hook. After delegation, only the atom can spend, and the prepared hash is immutable. So `execute()` reverts only for atom reasons (`AtomNotPending`, `NotExecutor`, gas). In that case both legs stay `DELEGATED`. | Retry `execute()`, or `cancel()` the `RestrictedAtom` (see "atom cancelled") | `Noto.sol:71-76,90-93,466-480,594-620,659-698`; `RestrictedAtom.sol:150-171` |
| A hook reverts at `handleDelegateUnlock` (after execute or after cancel) | Base ledger is **final**: both legs spent (or cancelled). Only that leg's private hook mirror (ERC-20 mirror, `NotoLocks`) is stale. | Nothing on chain to recover. Reconcile the private mirror (repo `reconcile.ts`). Hooks must be written so this never reverts. Upstream says it "should never revert" because it runs after confirmation. `BondTracker` accepts the cancel-outcome shape for this reason. | `INotoHooks.sol:126-137`; `events.go:199-271`; `BondTracker.sol:485-548` |
| One party never delegates | The leg that was delegated is `DELEGATED` to the atom. The other is `PREPARED` and owned by its owner. | **Upstream `Atom`:** the delegated leg is **stuck for good**. `cancel()` only flips the status, and only the atom can call `spendLock` or `cancelLock` on it. **`RestrictedAtom`:** a party or the executor calls `cancel()`, which calls `cancelLock` on every leg the atom holds (`LegReleased`); `retryRelease(i)` covers a failed leg. Then the undelegated leg goes through the cancel-atom rollback. Live-tested: cancel of a pending atom with both legs delegated. One-leg-delegated cancel: `?` (the code skips undelegated legs; not run live). | `Atom.sol:102-108`; `RestrictedAtom.sol:219-276`; `e2e-report-2026-10-17.md:49-86` |
| Atom cancelled | Upstream: delegated legs are stranded as above. `RestrictedAtom`: delegated legs are cancelled on chain back to their owners, and each notary then runs `handleDelegateUnlock` with the cancel outcome. | No further action unless a `LegReleaseFailed` was emitted; then call `retryRelease(i)`. | `RestrictedAtom.sol:229-276`; `events.go:130-157` (cancel and spend share one path); `live-restricted-atom.ts:9-18` |
| Notary node (N_x) down **before** both delegations | Steps on leg x wait in the sender node's queue. Lock state does not change. The other leg can still go up to `DELEGATED`. | Wait for N_x. Live R2 probe: a queued transfer settled when node1 returned, with no fund loss. If the trade is abandoned: `RestrictedAtom.cancel()` for any delegated leg, then the cancel-atom rollback once N_x is back (rollback needs N_x and G_x). | `findings/2026-11-24-r1-r2-r3-live.md:69-80` |
| A G_x member node down (multi-member hook group) | Same as N_x down for leg x. All members must endorse every hook transaction. | Wait for the member. **Inference** (100% endorsement, prior research §1); not tested live. | `PenteDomain.java:102-108` (prior research) |
| Notary node down **after** both delegations, before `execute()` | Both legs `DELEGATED`. | `execute()` needs no notary, but its signer must be up. In the repo, the executor `bondCustodian` key is on node1 (BI). With BI down, no one can execute; a party can still `cancel()` from its own node. | `Noto.sol:594-620`; `outright.ts:246-269` |
| Notary node down **after** `execute()` | Both legs spent on the base ledger, so settlement is final. That leg's `handleDelegateUnlock` has not run yet. | Wait. **Inference:** when the notary node is back, it processes the missed `NotoLockSpent` event and sends the hook transaction (`IsNotary` branch, `events.go:149-152`). Whether the indexer replays missed events: `?`, not verified. Recipient nodes already hold the prepared output states, because prepare sends them to the notary, owner and recipient (`handler_unlock_common.go:175-212`). Whether recipients see their balance with N_x still down: `?`. | `events.go:130-157,199-271` |
| `handleNotaryPrivateUnlock` errors on N_x (e.g. missing state data) | Base ledger final. **Inference:** the error goes back to the domain's event-batch handler, which could stall that Noto contract's event processing on N_x. | `?`, not verified in core. | `events.go:149-156,218-228` |

## D21 with a multi-member hook group

Facts:

- Noto sends **every** hook transaction from the notary identity, so `msg.sender` in the hook is always the notary. This includes `handleDelegateUnlock`, which `events.go:260-269` sends with `From: domainConfig.NotaryLookup` (`noto.md:544-545`; `events.go:264`). The repo verified this for D21 (`noto-pente/BACKLOG.md:1-36`).
- `handleDelegateUnlock` runs only on the notary's node (`domainConfig.IsNotary`). It runs only when the spender is not the hook group itself, i.e. when a delegate spent or cancelled the lock (`events.go:149-152`).
- Upstream `NotoTrackerERC20.handleDelegateUnlock` has **no access control**. It moves mirror balance from `_locks.ownerOf(lockId)` to the given recipients (`NotoTrackerERC20.sol:239-250`).
- The repo's RD/cash tracker is that upstream contract, unmodified (`bond/src/helpers/erc20tracker.ts:20,34`). Today its group is `[cashIssuer]` only, so the gap cannot be reached.
- The repo's `BondTracker` (DFABI) gates `msg.sender == _issuer || msg.sender == _custodian`. It also cross-checks recipients against the prepared unlock and accepts only the exact cancel-outcome shape (`contracts/src/BondTracker.sol:500-548`). The compiled `bond/src/abis/BondTracker.json` contains the gate's revert string. Which tracker build the live series run: `?`.
- Pente endorsement checks that the exact transition re-executes the same way (`pente.md:65,75-76`). It applies no business policy. **Inference:** a member's direct call to a hook passes the 100% endorsement whenever the EVM call itself succeeds.

Consequences when a bank joins a hook group (inference):

1. **RD leg:** any member can call `handleDelegateUnlock` directly with any `lockId` and recipients, and move RD mirror balances. The real Noto coins do not move: they are hash-bound on the base ledger. But hooks that read the mirror then decide on wrong data: `_transfer` reverts on a short mirror balance, so a victim's real transfers get blocked. Fix: the same gate as `BondTracker` (`msg.sender == notary`) plus the recipient cross-check.
2. **Both legs (new, inference, untested):** `NotoLocks` is a separate contract that the tracker creates (`NotoTrackerERC20.sol:13`). It has **public, unguarded** `onLock`, `onUnlock`, `onPrepareUnlock` and `handleDelegateUnlock` (`NotoLocks.sol:33-80`). Its address can be derived: the repo derives it as the tracker's first CREATE (`bond/src/tests/rollback.ts:10-11`). So any member could rewrite `lock.from` for a live `lockId` through `onLock`. The tracker's next `handleDelegateUnlock` would then debit the **wrong owner's** mirror (`ownerOf` → `_transfer`). The `BondTracker` gate does not cover this, because the call bypasses `BondTracker`. Fix: make `NotoLocks` owner-only (only its creating tracker can call it), or inline it.
3. With a BI-only group (today), neither gap can be reached. The BACKLOG note "accepted while only BI is in the group" (`BACKLOG.md:365-373`) is stale: the code already has the `BondTracker` gate.

## Not verified (`?`) and inference to test

- How the event indexer recovers a missed `NotoLockSpent` (notary node down at execute time), and whether a failed `handleNotaryPrivateUnlock` stalls the contract's event stream.
- Whether a recipient's balance shows on its own node while the leg's notary node is down after execute.
- Whether `RestrictedAtom.cancel()` works with exactly one leg delegated (code says yes; no live run recorded).
- Live results of `bond/src/tests/rollback.ts` (injected failures). No result is recorded in `docs/` or `findings/`.
- Hook groups with bank members, hook groups or notaries off node1, and the 100%-endorsement liveness cost. None has run live.
- The `NotoLocks` attack in D21 point 2 is inference from source only.
- `noto.md:255` says "re-delegate to the zero address" cancels a delegation. In the V1 contract, `delegateLock` sets `spender = newSpender` with no zero check, and every later call needs `msg.sender == spender` (`Noto.sol:71-76,714-732`). **Inference:** a zero re-delegation in V1 would brick the lock. The V1 diagram uses `delegateLock(owner)` instead (`noto.md:617-625`). The doc text looks stale from V0. `RestrictedAtom` never re-delegates, so this does not affect the repo.

## Evidence

Upstream `LFDT-Paladin/paladin` at tag `v1.0.0` (commit `6d4b91343`). I compared the fork base `559567e38` and `main` (`67b3c0cf3`, 2026-12-17) with `git diff`:

- Byte-identical in all three: `Noto.sol`, `Atom.sol`, `NotoTrackerERC20.sol`, `NotoLocks.sol` and `noto.md`.
- `events.go` adds only nullifier-variant Merkle updates; `handleNotaryPrivateUnlock` is unchanged.
- `handler_delegate_lock.go` and `handler_prepare_unlock.go` change only error typing.
- `receipts.go` on `main` only drops receipt data when states are missing.
- `atomic_interop.md` changes only markup.
- `examples/bond` keeps cash in `basic` mode in all three; `examples/swap` keeps Zeto cash.

Base URL `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`:
- `solidity/contracts/domains/noto/Noto.sol`: owner = spender = notary at `createLock` (424-425); `onlySpender` (71-76, 90-93); `updateLock` `LockImmutable` after delegation (466-480); `spendLock` (594-620); `cancelLock` (633-657); `_spendLock` txId, hash and delete (659-698); `delegateLock` requires both commitments (714-732).
- `solidity/contracts/shared/Atom.sol`: `execute` (60-71); `cancel` has no access control and no lock release (102-108). `AtomFactory.sol` (7-21).
- `domains/noto/internal/noto/events.go`: spend/cancel event branch and notary-only hook trigger (130-157); `handleNotaryPrivateUnlock`, `From: NotaryLookup` (199-271, 264).
- `domains/noto/internal/noto/handler_delegate_lock.go`: lock-owner check at endorse (147-172); `onDelegateLock` hook (262-300).
- `domains/noto/internal/noto/handler_prepare_unlock.go`: random `spendTxId` (54, 143). `handler_unlock_common.go`: prepared-output distribution (175-212), commitments (215-300). `receipts.go`: `unlockCall`/`cancelCall` (270-320). `handler_unlock.go`: private unlock = `spendLock` with its own txId (175-215).
- `solidity/contracts/private/NotoTrackerERC20.sol`: `new NotoLocks()` (13); `onDelegateLock` (230-237); `handleDelegateUnlock` (239-250). `private/NotoLocks.sol`: public mutators (33-80). `domains/interfaces/INotoHooks.sol` (126-137).
- `examples/bond/src/index.ts` (67-68, 95-96, 145-146); `examples/swap/src/index.ts` (100-102, 112-113, 135-136).
- Docs (`doc-site/docs/architecture/`; site https://lfdt-paladin.github.io/paladin/head/architecture/noto/ and `.../atomic_interop/`): `noto.md` (220-256, 538-545, 586-629), `atomic_interop.md` (46-115), `pente.md` (65, 75-76, 219).

Repo `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/` at `ed4122a` (read only):
- `bond/src/index.ts` (96-101, 113-146, 157-217, 256-408); `bond/src/lib/outright.ts` (234-269 trade, 286-319 failure handling, 322-372 `rollback`, 378+ `recoverTrade`); `bond/src/helpers/erc20tracker.ts` (20, 34).
- `swap-noto/src/index.ts` (47-54, 72-142, 236-273); `swap-noto/src/tests/live-cancel-swap.ts`.
- `contracts/src/RestrictedAtom.sol` (150-171, 219-276); `contracts/src/BondTracker.sol` (485-548).
- `bond/src/tests/live-restricted-atom.ts` (9-18), `live-cancel-issuance.ts` (11-19), `rollback.ts` (1-12), `live-bi-offline.ts` (6-16).
- `BACKLOG.md` (1-36, 365-373); `docs/e2e-report-2026-10-17.md` (3-5, 27-32, 49-97); `findings/2026-11-24-r1-r2-r3-live.md` (25-40, 69-96).
