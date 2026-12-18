# T24: per-atom Signing Identities and Besu account permissioning

T24 (spec §11.3): "per-atom executor and canceller identities submit atom execution and cancellation under the cluster's Besu
account permissioning and key manager; no Wallet address appears in the atom". Recorded under the result rules of spec §11.7.

**Decision (driving developer, 2026-12-18).** Per-atom Signing Identities stay, and T24 is validated locally. If runtime account
permissioning cannot work on the existing devnet without a disproportionate infrastructure change, T24 is split: the per-atom
identity part is tested locally, the account permissioning sub-test is `NOT_TESTED`, deferred to #124, and full T24
acceptance is not claimed. That is the case, so T24 is split.

| Sub-test | Result | Where |
|---|---|---|
| per-atom identities: each Organization executes or cancels an atom through a Signing Identity of that atom only (`<org>.atom.<atomRef>`), resolved in its own Paladin key manager; a new identity per atom; an identity is never reused (the factory refuses it); no Wallet address appears in the atom | `PASSED` (S3, local) | `apps/backend/s3/lock-lifecycle.test.ts` (S3, BI and Bank BRI) |
| the same submissions under Besu account permissioning | `NOT_TESTED`, deferred to #124 | none: the devnet validators run without an account allowlist |

## What Besu 25.8.0 supports

The pinned Besu (`hyperledger/besu:25.8.0`, by digest, spec §3.6) supports local account permissioning with a runtime-updatable
allowlist:

- Source: Besu documentation, [Use local permissioning](https://docs.besu-eth.org/private-networks/how-to/use-local-permissioning)
  and the [PERM API](https://docs.besu-eth.org/private-networks/reference/api/perm) (current docs, read through Context7). The
  node starts with `--permissions-accounts-config-file-enabled` and a `permissions_config.toml`; `perm_addAccountsToAllowlist`,
  `perm_removeAccountsFromAllowlist`, `perm_getAccountsAllowlist` and `perm_reloadPermissionsFromFile` change and read the list
  on a running node, once `PERM` is in `--rpc-http-api`. The list is checked when a transaction is submitted, when it arrives
  by propagation, and when a validator puts it in a block; it is not checked for blocks imported from other nodes.
- Checked on the pinned image itself (a throwaway dev-mode node on the host, not the devnet, 2026-12-18): a transaction from an
  account outside the list was refused (`-32007 Sender account not authorized to send transactions`); after
  `perm_addAccountsToAllowlist` the same account's transaction was accepted and mined; after `perm_removeAccountsFromAllowlist`
  it was refused again. No restart in between.

So no restart per atom is needed. Turning it on is a one-time change per validator: both options in the validators'
configuration (the `Besu` custom resources) and a permissions file on each validator's volume.

## Why the devnet cannot take it now

Every validator proposes blocks, and a validator refuses to include a transaction whose sender is not on its own list, so all
four validators must admit every account that submits to the base ledger. Under the decision, only explicitly authorized
submitters may be admitted: the atom executor and canceller identities the application resolves for an atom, and fixed platform
submitters. The base ledger has no small fixed set of submitters:

- Pente submits each privacy group's transitions from the coordinator's group-scoped identity, derived from that group's
  genesis salt (Paladin v1.0.0 `PenteDomain.initContract`: `SUBMITTER_COORDINATOR`, coordinator candidates from
  `buildGroupScopeIdentityLookups`). Every Asset Instance has its own hook group, and the Noto notary's transactions in
  `notaryMode: hooks` go through it, so every deployment adds new submitters.
- On the devnet at block 3247 (2026-12-18), 3,239 transactions came from 933 distinct senders; 620 of them sent exactly one.

Admitting them explicitly would mean every path that creates a privacy group, in the backend and in every S3 test, adds its
group-scoped submitters to all four validators before the first transition, plus a rolling restart of the shared validators to
turn the option on. Until every such path does, S3 runs on the shared devnet fail. Admitting every Paladin identity
automatically is excluded by the decision. That is the disproportionate change, so the sub-test waits for #124.

## Run

S3 run `s3-mxsmlcy0`, 2026-12-18 (`pnpm devnet:smoke`), evidence `evidence/108/t24-lock-lifecycle.json`:

| Atom | Outcome | Submitted by (Besu `from`) | Per-atom identities (BI, Bank BRI) |
|---|---|---|---|
| `0x495e…2170` | executed by Bank BRI | `0x3992…5a3f`, Bank BRI's identity of this atom | `0x4c82…b723`, `0x3992…5a3f` |
| `0x4afa…1cf2` | cancelled by Bank BRI | `0x2570…cc7c`, Bank BRI's identity of this atom | `0xc2e1…b319`, `0x2570…cc7c` |

Both atoms name only their own per-atom identities as executors and cancellers; neither names a Wallet address; the identities
differ between the atoms; creating a further atom with an identity already used is refused (`IdentityReused`). The keys stay in
each Organization's Paladin key manager: the backend passes only the identity name.
