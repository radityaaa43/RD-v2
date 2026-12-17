# Pinned Platform Baseline, Compatibility and Controlled Fork Evolution

v2 is built and validated on the Paladin platform already deployed: fork `89e34e2c8` pinned by image digest, operator and SDK `1.0.0`, upstream `v1.0.0` as the API reference, Noto variant 2 in hooks mode, Pente and the existing Besu QBFT network. It does not rebase Paladin during v2. Everything v2 adds is its own Solidity code: the core policy hook, Contract Modules, `RestrictedAtom` and its factory, `AssetRegistry`, the deadline guard and the Entitlement contracts. None of it modifies the runtime. v2 flows never send prepare-only transactions; Noto's own prepare-unlock and delegate-lock steps are allowed. So the fork's prepare-only patch stays in the image for other tracks but is never something v2 depends on, and RPC traces prove it.

The fork changes only on evidence: a critical security failure that contracts or the application cannot mitigate, a reproduced platform defect that breaks a v2 flow or invariant, or a missing capability nothing above the runtime can supply. Known upstream fixes are reproduced first and cherry-picked only if v2 is affected. Any change is minimal, upstream-first and tested in isolation, and the shared cluster's image is never replaced without explicit approval and an impact and rollback assessment for the other tracks. Every artifact is pinned and its provenance recorded, and the deployed Noto implementation must match its source before v2 deploys against it.

## Considered Options

- **Rebase onto `v1.0.1` now**: rejected; 69 fork commits to carry, patches other tracks rely on, and no API change v2 needs.
- **Backport every newer upstream fix**: rejected; untested backports add risk without a v2 failure to justify them.
- **Use upstream `Atom` as-is**: rejected; v2 needs its restricted, deadline-guarded atom.

## Consequences

- Each backend reaches Paladin through an adapter, so a later SDK model change (such as `IState.locks` going away) stays inside it.
- Rebasing onto `v1.0.1` final is a separate decision after v2 is validated.
