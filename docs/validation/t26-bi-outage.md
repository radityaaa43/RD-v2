# T26-A, T17-A, T26-B: fail-closed around a BI outage (RR-15)

Spec §9.6, ADR-0013, RR-15. Recorded under the result rules of spec §11.7. Run on the local devnet (ADR-0022) by
`apps/backend/s3/bi-outage.test.ts`. Each party uses its own node: BI, Bank BRI, Bank Mandiri, and Bank BCA as the non-party.
The *node stop* stops BI's Paladin node (`paladin-bi` scaled to zero). BI's Besu node and every bank keep running. The test
then starts the node again.

| Test | Result | Where |
|---|---|---|
| T17-A: a lease guard revert, reached by `PenteExternalCall` before the Noto transfer, reverts the whole transition on Besu | `PASSED` (S3, local) | `bi-outage.test.ts`, first test; `contracts/test/*HookLease.t.sol` (S2) |
| T26-A: the behaviour of transactions queued before a BI outage, with a node stop | `PASSED` (S3, local), behaviour recorded below | `bi-outage.test.ts`, second test |
| T26-B (S3 path): RECONCILIATION_PENDING → event catch-up → state reconciliation → READY; the Recovery Engine enforces the barrier; the backlog applies without lost or doubled balance changes | `PASSED` (S3 walk and balances; the held new operation at S1) | `bi-outage.test.ts`; `test/startup-barrier.test.ts`, `test/recovery.test.ts` (S1) |

## The barrier mechanism

The barrier is set on Besu while BI is down. It is not a flag that BI's backend raises after the restart.

1. Every core hook keeps the list of its delegated locks. It updates the list in `onDelegateLock` and in `handleDelegateUnlock`
   (spend or cancel).
2. Every new operation emits `PenteExternalCall(leaseGuard, check(noto, delegatedLocks))` before its Noto call. This covers
   mint, transfer, lock, RD Redemption burn-lock, and prepare or delegate to another party.
3. `LeaseGuard.check` reverts `LeaseLapsed` once the lease has lapsed. It reverts `UnprocessedUnlock(lockId)` if Noto no longer
   holds a lock that the mirror still holds as delegated.
4. The only change Noto takes without BI's notary is a delegated atom leg settling or being released. So, while BI is down:
   - an atom that executes closes the barrier on Besu by itself, even with a valid lease;
   - the barrier stays closed until the hook applies that callback.

Neither control applies to these operations:

- `handleDelegateUnlock`;
- cancellation;
- the owner's recovery (prepare or delegate back to itself, then `cancelCall`).

Contract tests cover this.

BI's backend adds its own barrier (`src/startup-barrier.ts`, `GET /v1/startup-barrier`). It walks RECONCILIATION_PENDING,
then EVENT_CATCH_UP, then STATE_RECONCILIATION, then READY:

- **EVENT_CATCH_UP** ends when no delegated lock is left unapplied.
- **STATE_RECONCILIATION** ends when every mirror equals canonical Noto and an RD reconciliation run is clean.

BI's backend renews the lease only at READY with reconciliation clean, under the Signing Identity `bi.lease.keeper`. The
Recovery Engine holds new operations until READY and does not send them. The RD mint is the new operation at S1.

## What the run showed (2026-12-18, block heights from one run)

1. Before the outage:
   - BI minted Rp1,000,000 to Bank BRI.
   - Bank BRI paid Bank Mandiri Rp100,000. That payment was T17-A's control.
   - Bank BRI locked Rp200,000 to Bank Mandiri, prepared it, and delegated it to an atom that only Bank BRI executes. The
     hook's list of delegated locks then held this lock.
2. BI's node stopped. Within one poll, the backend barrier went to RECONCILIATION_PENDING (`socket hang up`).
3. Bank BRI executed the atom without BI's node (ADR-0002), at block 5045.
   - Calling `LeaseGuard.check(noto, [lockId])` on Besu then reverted `UnprocessedUnlock(lockId)`.
   - The lease was still valid at that point: it ran to Besu time 1797583138, and Besu time was 1797581357.
4. Bank BRI queued a new RD transfer to Bank Mandiri. It stayed `pending` on Bank BRI's node, because the notary was down.
5. BI's node started again, still inside the lease. The hook-group transition that applied `handleDelegateUnlock` landed at
   block 5048. Paladin v1.0.0 applied this callback backlog during its own start, before its RPC answered.
6. The backend barrier saw the node at block 5048, then walked to READY in about 0.6 s. Only after READY did it renew the
   lease (valid until 1797584990).
7. The queued transfer ran at block 5049, after the callback, so it ran on the corrected mirror. Had it run first, the guard
   would have reverted it with `UnprocessedUnlock`. The ordering is enforced on the ledger, not by timing. In another run
   the two shared one block (block 5731): the callback was at index 0 and the transfer at index 1. The test checks the
   order by block and transaction index.
8. End state:
   - Bank BRI held Rp600,000 and Bank Mandiri Rp400,000.
   - Supply was Rp1,000,000.
   - Canonical Noto equalled the hook mirror for both owners.
   - Bank BCA held none of it.

For T17-A, the lease was renewed for 2 s and allowed to lapse, then Bank BRI tried a transfer. The node reported
`reverted: … 0x9f201845`, the `LeaseLapsed()` selector, and the transition failed on Besu with status 0. Canonical Noto and the
mirror were unchanged. With the lease renewed, the same transfer settled.

The raw evidence is in `apps/backend/s3/evidence/104-bi-outage.json`. That file is ignored by git and regenerated on each run.

## Limits

- **Window between the two barriers.** The ledger barrier opens once the callbacks have landed. The backend barrier waits
  longer, for state reconciliation as well. In the window between the two, only the lease and BI's backend gate hold new
  operations. Banks submit straight to the notary and have no backend gate.
- **Failed callback.** A failed `handleDelegateUnlock` callback is final in Noto. It keeps the barrier closed for that instance
  until mirror correction (§9.7). So the instance halts, and it fails closed.
- **Self-delegated lock.** An owner who re-delegates a self-delegated lock directly on Noto makes its callback fail. The same
  halt follows.
- **New Signing Identity.** `bi.lease.keeper` is not in spec §2.3.
