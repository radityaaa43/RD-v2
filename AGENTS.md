## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `radityaaa43/RD-v2`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Specification

`docs/spec/sandbox-rd-dfabi-specification-v2.md` (~180 KB) is the specification; tickets cite it by section (`§6.5`). Read one section by its heading: `grep -n '^#.*6\.5' docs/spec/sandbox-rd-dfabi-specification-v2.md`.

### Architecture

`ARCHITECTURE.md` at the repo root maps how the parts fit together, which ledger and node each operation uses, and where to look for a task: read it before a first change, or one that crosses modules.

### Paladin and Besu

Paladin and Besu work runs against the local devnet (`infra/devnet/README.md`). The default kube context is the shared cluster: RD-v2 stays off it.

### Coding standards

`CODING_STANDARDS.md` holds the judgement rules a review enforces.

### Frontend design

`DESIGN.md` at the repo root is the design standard for every frontend screen: read it before building or changing UI.
