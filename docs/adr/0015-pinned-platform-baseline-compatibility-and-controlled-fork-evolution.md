# Pinned Platform Baseline, Compatibility and Controlled Fork Evolution

v2 is built and validated on the official Paladin release **v1.0.1-rc.2, unmodified**: the release image by digest, operator chart and CRDs `1.0.1-rc.2`, SDK `1.0.1-rc.2`, the release as the API reference, Noto variant 2 in hooks mode, Pente and Besu QBFT. v1.0.1-rc.2 is a pre-release (2026-12-16). The driving developer chose it on 2026-12-18 over the latest stable release, v1.0.0. There is no fork, no patch and no custom build. v2 does not rebase Paladin during v2 except by a new decision recorded here. Everything v2 adds is its own Solidity code: the core policy hook, Contract Modules, `RestrictedAtom` and its factory, `AssetRegistry`, the deadline guard and the Entitlement contracts. None of it modifies the runtime. v2 flows never send prepare-only transactions; Noto's own prepare-unlock and delegate-lock steps are allowed, and RPC traces prove it.

Deployment and domain use follow Paladin's documented practice: the operator and its chart deploy the nodes and the baseline contracts, domain calls go through the SDK (raw `ptx_*` only in deliberate adversarial tests), and Noto hooks mode and Pente privacy groups are used as the documentation describes. Every deviation from the documentation is listed in the provenance record with its reason.

The runtime is never patched by v2. A defect that needs a runtime change is reported upstream (privately when it is a security defect) and adopted only from an official release. Known upstream fixes are reproduced on the baseline first. The shared cluster's image is never replaced without explicit approval and an impact and rollback assessment for the other tracks. Every artifact is pinned and its provenance recorded, and the deployed Noto implementation must match its source before v2 deploys against it.

## Considered Options

- **Keep the fork `89e34e2c8`** (`ghcr.io/radityaaa43/paladin:main-zeto-v1-rsfix-1d600fc6f-prepfix2-smt1`): rejected on 2026-12-18. It was upstream `main` (`ad0c206b2`) plus Zeto V1 support, a vendored rapidsnark prover and a Zeto SMT fix (Zeto is outside v2), a prepare-only dispatch fix (v2 sends no prepare-only transactions, T32-A), and a sequencer change that gives a private transaction a failure receipt after 20 assembly errors. No v2 test depends on any of them. Every upstream commit it carried is in v1.0.1-rc.2.
- **Official v1.0.0 (latest stable)**: superseded by the driving developer's choice of v1.0.1-rc.2. v1.0.1-rc.2 also contains the upstream fixes for #1423 (Noto unlock input handling) and #1394 (Pente event attribution), which v1.0.0 lacks.
- **Official release plus a minimal patch**: rejected; no custom build. Remediation comes from upstream.
- **Use upstream `Atom` as-is**: rejected; v2 needs its restricted, deadline-guarded atom.

## Consequences

- Each backend reaches Paladin through an adapter, so an SDK model change (such as `IState.locks`, gone in SDK 1.0.1-rc.2) stays inside it.
- v1.0.1-rc.2 is a pre-release: moving to the v1.0.1 final release is a separate decision, recorded here, with the full S3 and S4 suite rerun.
- The Paladin image is public, so the devnet needs no registry login.
