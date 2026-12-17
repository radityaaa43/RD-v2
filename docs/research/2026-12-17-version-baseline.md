# Existing infrastructure and Paladin version baseline

Date: 2026-12-17. Ticket: radityaaa43/RD-v2#5. Builds on `2026-12-17-rd-dfabi-sandbox-v2-research.md` (cited below as "research note"). Cluster reads were read-only (`kubectl get`, plus `eth_call` / `eth_getStorageAt` over a temporary `kubectl port-forward` to Besu RPC). Nothing was changed on the cluster.

## Answer: recommended baseline

Every later compatibility claim and test plan should target this baseline:

| Item | Baseline | Status |
|---|---|---|
| Paladin runtime | Fork `radityaaa43/paladin` at `89e34e2c8`. Image `ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa37eb6d4e9312e61a704dbd2c179901f01d2b3ae17713c2711c77` (tag `main-zeto-v1-rsfix-1d600fc6f-prepfix2-smt1`). | verified on all four nodes; build provenance names `89e34e2c8` |
| Upstream reference for Noto, Pente, `INotoHooks`, `Noto.sol`, SDK `noto.ts` | Upstream `v1.0.0`. These paths are identical at `v1.0.0`, at the fork base `559567e38` and in the fork. | verified (diff) |
| Exception: `shared/Atom.sol` | The fork's `Atom.sol` differs from `v1.0.0` and `v1.0.1-rc.2`: `ReentrancyGuard` instead of `ReentrancyGuardUpgradeable`, from upstream PR #1189. | verified (diff) |
| Paladin operator | `docker.io/lfdecentralizedtrust/paladin-operator:v1.0.0@sha256:e778ee8123e0…` on all four namespaces | verified |
| TypeScript SDK | npm `@lfdecentralizedtrust/paladin-sdk` `1.0.0` (`latest`). The Zeto app is the exception: it builds the SDK from the local fork checkout. | verified (package.json and node_modules) |
| Noto factory and contract | Domain config `factoryVersion: 2`; registry `0x1419f612…` is an ERC1967 proxy. Its `"default"` implementation `0xca6abe53…` is `Noto.sol` with `NotoVariant() = 2`, the new lock model (`createLock` / `updateLock` / `spendLock` / `cancelLock` / `delegateLock`). The deployed RD and DFABI tokens are variant 2 too. | verified on-chain |
| Pente | Domain `config: {}` (all defaults), registry `0x19980494…`. Group-level settings such as `externalCallsEnabled` are chosen per group at creation (research note §1). | verified |

**Do not move the spec to `v1.0.1-rc.2` now.** rc.2 is cut from upstream `main`, not from a `v1.0.0` release branch. It contains none of the fork patches:

- Patch E: prepare-only flush.
- Patch C: failure receipts.
- Patch F: SMT root per batch.
- The vendored rapidsnark.
- PR #1189: Zeto V1, still OPEN.

Moving would mean rebasing 69 fork commits. For the Noto and Pente scope of v2, rc.2 brings bug fixes but no API change: `INotoHooks.sol`, `Noto.sol`, `Atom.sol`, `AtomFactory.sol` and SDK `noto.ts` are identical between `v1.0.0` and rc.2. The operator CRDs are unchanged. A v2 spec written against `v1.0.0` APIs will therefore still hold on `v1.0.1` (inference from the diff). One SDK caveat: rc.2 removes `IState.locks` and the `"available"` state status, so the spec should not depend on them.

The `rsfix` conflict is settled. `rsfix` names a family of fork image tags, not an old image. The tag node1 runs today, `…-rsfix-1d600fc6f-prepfix2-smt1`, also contains `rsfix`. `ui/UX-REVIEW.md:130-131` is stale: it predates the 2026-11-03 node1 move and the 2026-11-16 rollout.

## Evidence

### 1. What runs on the cluster

Contexts: `~/.kube/alibaba.yaml` (c1-jakarta: BI, Bank A, Bank B) and `~/.kube/alibaba-sg.yaml` (c2-singapore: Bank C). Per `network/README.md:48` the default context is not used.

Pod images. Command: `kubectl get pods -A -o json`, filtered to `rd-zeto-*` Paladin and operator containers. Output excerpt:

```
rd-zeto-bi     paladin-node1-0  ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa…c77  start 2026-11-27T02:08:38Z restarts=0
rd-zeto-bank-a paladin-node2-0  ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa…c77  start 2026-11-18T17:24:26Z restarts=1
rd-zeto-bank-b paladin-node3-0  ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa…c77  start 2026-12-16T15:44:47Z restarts=0
rd-zeto-bank-c paladin-node4-0  ghcr.io/radityaaa43/paladin@sha256:3c8681149cfa…c77  start 2026-11-25T06:12:38Z restarts=0
<each ns>      paladin-operator docker.io/lfdecentralizedtrust/paladin-operator:v1.0.0@sha256:e778ee8123e0…c9c3  restarts=0
```

In every namespace, three sources agree. The running `imageID` matches the StatefulSet `spec.template` image. Each StatefulSet is at `currentRevision == updateRevision`. The operator ConfigMap `paladin-operator` key `config.json` → `paladin.image` holds the same digest string (checked for `rd-zeto-bi` and `rd-zeto-bank-c`). Each `paladin-operator` Deployment runs `1/1` replicas. All four `Paladin` CRs are `Ready`. The CRs carry no image field: the operator copies the image from its ConfigMap (`docs/NOTES-rd-besu.md:9-12`).

Image to commit. `gh api /users/radityaaa43/packages/container/paladin/versions` lists the ghcr versions:

```
sha256:3c8681149cfa  main-zeto-v1-rsfix-1d600fc6f-prepfix2-smt1   2026-11-16T12:29:27Z   <- running
sha256:6f113f3829fe  main-zeto-v1-rsfix-1d600fc6f-prepfix2         2026-11-03T02:46:47Z   (rollback)
sha256:269645b2f6ee  main-zeto-v1-rsfix-1d600fc6f                  2026-10-21T10:53:37Z
sha256:8c9aa271231d  main-zeto-v1-rsfix, main-zeto-v1-rsfix-dc5a8241d  2026-10-20T12:31:47Z
```

The running index's SLSA v1 provenance attestation (manifest `sha256:9340f4a7d0ab…`) records `vcs:revision = 89e34e2c80f76f2001bab6d71e7f84c34c67f0fb`. Its `vcs:source` is `https://github.com/LFDT-Paladin/paladin.git`, the checkout's upstream remote. This upgrades `network/README.md:25` ("most likely `89e34e2`… not proven by a build log") to proven, as far as provenance goes. The image config has no `org.opencontainers.image.revision` label. Whether the build tree was clean: `?`. `fork-commits.md:3` says so, and the provenance cannot show it.

The `rsfix` conflict:

- `ui/UX-REVIEW.md:127-131` says `prepfix2` runs on node2/3/4 at digest `6f113f38…`, that the operator must stay at 0 replicas, and that "node1 (BI) runs `rsfix`". `git blame` dates those lines to commit `df24fc7` (2026-11-09, the import of the frontend source); the text itself was written earlier.
- `docs/NOTES-rd-besu.md` records three later steps. Node1 moved to `prepfix2` on 2026-11-03 (item 2). The operator was restored to 1 replica with the ConfigMap pinned (item 1). All four nodes rolled to `smt1` on 2026-11-16 (item 1).
- The live state above matches NOTES, not UX-REVIEW. A BI→bank award DvP on node1 is no longer blocked by the image.

Domain and registry config. Command: `kubectl get paladin <node> -o jsonpath='{.spec.config}'`, parsed. The values are identical on node1-4:

```
noto:  plugin c-shared /app/domains/libnoto.so, config {factoryVersion: 2}, registryAddress 0x1419f612c603466f254ca71e78a324c0d922daf3
pente: plugin jar /app/domains/pente.jar,      config {},                  registryAddress 0x199804944e574c6f726f5aa13b343c6cd2c73254
zeto:  (fork-only V1 implementations Zeto_Anon_V1, Zeto_AnonNullifier), registryAddress 0x753a64eac771adff2ff9d879585fa3bdde76cf91
evm-registry: contractAddress 0x99f3326e056b418e40c62bbbd2ffdafd48bd7874
sequencerManager: {stateTimeout: 60s, maxInflightTransactions: 2000, blockRange: 100000, maxDispatchAhead: 200}
```

These match the repo template `network/deploy/gen/paladin/templates/paladin.yaml:213-220` and the fixture `network/deploy/gen/paladin/test/fixtures/live-domains-registries.json`. No `PaladinDomain`, `PaladinRegistry` or `SmartContractDeployment` CRs exist on c1 today (`kubectl get … -A`: "No resources found"). The domains are static node config.

### 2. Which Noto contract new deployments get

How the code chooses (upstream `v1.0.0`; rc.2 is the same):

- `factoryVersion` only picks the ABI used to call the factory: `1` → `NotoFactory_V1`, `2` → `NotoFactory.sol`, otherwise `NotoFactory_V0`. Sources: https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/domains/noto/internal/noto/noto.go#L660-L667 and, at rc.2, https://github.com/LFDT-Paladin/paladin/blob/v1.0.1-rc.2/domains/noto/internal/noto/noto.go#L666-L673. The config key is defined at `domains/noto/pkg/types/config.go#L25`.
- `NotoFactory.sol` deploys an `ERC1967Proxy` to `implementations["default"]`, which `initialize(address)` sets: https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/solidity/contracts/domains/noto/NotoFactory.sol#L31-L55. `registerImplementation` / `deployImplementation(name)` allow named alternatives (`#L60-L91`).
- The variant is read from the contract's emitted config, not from an interface check (`noto.go#L799-L832`). The Go constants are `NotoVariantV0 = 0x0000` (legacy `Noto_V0.sol`), `V1 = 0x0001` (`INoto_V1`-shaped), `V2 = 0x0002` (`Noto.sol`) and `V2Nullifiers = 0x0102`, with `NotoVariantDefault = V2`: https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/domains/noto/pkg/types/config.go#L136-L175.
- **Naming caveat for the spec:** the "V1 lock model" in `Noto.sol` is variant **`0x0002`** in code. No `Noto_V1.sol` exists.
- Upstream's operator sample wires `noto-factory-proxy` = `ERC1967Proxy(noto-factory, initialize(noto))` with `factoryVersion: 2`: https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/operator/contractpkg/contract_map.json#L8-L21 and https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/operator/config/samples/core_v1alpha1_paladindomain_noto.yaml#L10-L17.

Live chain, read-only. Commands: `cast call` / `eth_getStorageAt` against `rd-zeto-bi` `svc/besu-rpc`, block `0x3b5ba1`:

```
EIP-1967 impl slot of 0x1419f612… (noto-factory-proxy)  -> 0x5aeb650e1b91473add657ef1015b5f7c2d0ba68c (noto-factory)
getImplementation("default")                            -> 0xca6AbE532ABA748117F9E3E7E487C048A323a953
getImplementation("V0"|"V1"|"Noto_V0"|"noto_v0"|"v0")   -> 0x0 (no named alternatives under these names)
0xca6abe53… NotoVariant()                               -> 2      NotoVariantDefault() -> revert (not Noto_V0)
RD    0xf4571ab3… (proxy -> 0xca6abe53…) NotoVariant()  -> 2      name() -> "CASH"
DFABI 0xf0735bed… (proxy -> 0xca6abe53…) NotoVariant()  -> 2      name() -> "BOND"
factory owner()                                         -> 0x3A4C07fc90001fbBE93fE3679b1E24d4e1aA78Bf (matches NOTES-rd-besu.md:52)
```

The RD and DFABI addresses come from `network/opa/bundles/bi/bi/config/data.json` (`noto.contracts`). **So new Noto deployments on the cluster get `Noto.sol`, variant 2, through the factory's `"default"` implementation.** The existing RD and DFABI tokens are the same variant. The on-chain token names are the upstream bond-example names `CASH` and `BOND`, not RD and DFABI.

Unverified: whether the runtime bytecode at `0xca6abe53…` (11,284 bytes) is byte-identical to upstream `v1.0.0` `Noto.sol` compiled with upstream settings: `?`.

### 3. Fork `89e34e2c8` against upstream tags

Positions (`gh api repos/LFDT-Paladin/paladin/compare/A...B`, cross-checked with `git rev-list --left-right --count`):

| Compare | status | ahead | behind | merge base |
|---|---|---|---|---|
| `v1.0.0...v1.0.1-rc.2` | diverged | 697 | 2 | `ad0c206b2` |
| `559567e38...v1.0.1-rc.2` | ahead | 238 | 0 | `559567e38` |
| `main...v1.0.1-rc.2` | ahead | 1 | 0 | `67b3c0cf3` |
| fork `559567e38...89e34e2c8` | ahead | 69 | 0 | `559567e38` |

What these numbers show:

- rc.2 (`979a6692c`, branch `release-v1.0.1-rc.2`) is `main` at `67b3c0cf3` (2026-12-15) plus one "Update SDK version in examples" commit.
- The fork base `559567e38` is an ancestor of rc.2.
- `v1.0.0` is not an ancestor: its 2 extra commits are release-branch chores.
- `v1.0.1-rc.1` was different: `v1.0.0` plus 4 CI commits. rc.2 does not contain it.

The fork's 69 commits:

- The merge of upstream PR #1189 "Zeto V1 support with multi-version support" (OPEN): 63 commits, merge commit `82fbd49ce`. This snapshot is 117 commits behind the live `zeto-v1` branch.
- Six fork-only patches: `dc5a8241d` (rapidsnark), `1d600fc6f` (failure receipts, Zeto batch circuit), `1953f5dff` + `ca2418e94` + `0da5af7b6` (patch E, prepare-only flush), and `89e34e2c8` (SMT root per batch).

None of the 69 commits touches `domains/noto`, `domains/pente`, the Noto Solidity contracts or the operator. Full table: `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/zeto/docs/fork-commits.md`.

Scoped diff fork → rc.2, i.e. what moving to rc.2 would gain or lose:

| Path | rc.2 has, fork lacks (gain) | Fork has, rc.2 lacks (loss) |
|---|---|---|
| `domains/noto/**` | [#1423](https://github.com/LFDT-Paladin/paladin/pull/1423) "noto: pass only locked coins to spendLock when unlocking" (2026-11-19). [#1399](https://github.com/LFDT-Paladin/paladin/pull/1399) "Persist order of info states from events". go.mod bumps. | nothing |
| `domains/pente/**` | [#1394](https://github.com/LFDT-Paladin/paladin/pull/1394) "Record Pente events against the correct contract" (2026-11-10). Guava 33.8.0 (CVE). | nothing |
| `INotoHooks.sol`, `domains/noto/*.sol`, `AtomFactory.sol` | identical. rc.2 adds new `AtomicLockSettler*.sol` (#1180, #1390). | nothing |
| `shared/Atom.sol` | same as `v1.0.0` | #1189's `ReentrancyGuard` switch. Moving would revert it. Effect on bytecode or storage of atoms the apps deploy: `?` |
| `sdk/typescript/**` | [#1419](https://github.com/LFDT-Paladin/paladin/pull/1419) lazy `tx` getter in `pente.ts`. Zeto NFT API. `transport.queryPeers` / `getPeer`. **Breaking:** `IState.locks`, `IStateLock` and the `"available"` status removed. | `domains/zeto.ts` V1 / multi-version (+102). A conflict with rc.2's NFT changes is likely (inference). |
| core sequencer (patch E area) | [#1472](https://github.com/LFDT-Paladin/paladin/pull/1472), [#1476](https://github.com/LFDT-Paladin/paladin/pull/1476) rework `dispatch_loop.go` and the coordinator transaction state machine. | Patch E. rc.2 still counts every `State_Dispatched` tx in `guard_HasUnconfirmedDispatchedTransactions`: https://github.com/LFDT-Paladin/paladin/blob/v1.0.1-rc.2/core/go/internal/sequencer/coordinator/state_transition_guards.go#L27-L33. Patch C: `originator/**` unchanged since `559567e38`; related upstream issue #820 is open. Patch F, rapidsnark, #1189: all absent. |

Inference: patch E would conflict textually with #1472 and #1476 in `dispatch_loop.go` and `transaction/state_machine.go`. The flush semantics patch E fixes are unchanged upstream.

### 4. SDK and operator versions

npm (`npm view @lfdecentralizedtrust/paladin-sdk versions dist-tags time --json`):

- dist-tags: `latest: 1.0.0` (2026-06-25) and `rc: 1.0.1-rc.2` (2026-12-16T18:39Z). `1.0.1-rc.1` (2026-09-28) also exists.
- The repo apps pin `1.0.0`: `noto-pente/{common,bond,swap-noto}/package.json` and `ui/server/package.json:20`.
- Installed `node_modules` in `noto-pente/{bond,common}` resolve to `1.0.0`.
- The Zeto app is the exception: it uses `file:/home/ecs-user/eksplorasi-paladin/build-v1/paladin/sdk/typescript` (`zeto/package.json:27`). That checkout is at `89e34e2c8`.

Operator:

- The published chart `paladin-operator` 1.0.0 has appVersion `v1.0.0`; 1.0.1-rc.2 has appVersion `v1.0.1-rc.2`. Source `Chart.yaml` files carry `0.0.0` and are stamped at release.
- `diff -rq` of `operator/api`, `operator/config/crd` and `charts/paladin-operator-crd` between `v1.0.0` and rc.2 finds no differences.
- `contract_map.json` only gains Zeto NFT entries.

Inference: an operator upgrade to v1.0.1 needs no CRD migration.

## Unverified (`?`) and inference

- `?` Whether the `89e34e2c8` build tree was clean. The provenance gives the revision only.
- `?` Whether `0xca6abe53…` bytecode equals upstream `v1.0.0` `Noto.sol`. The variant constant and the function set match; the bytes were not compared.
- `?` Whether the fork's `Atom.sol` change (#1189) affects the atoms the apps deploy. The apps use `RestrictedAtom` and vendored `Atom.json` ABIs; where that bytecode was compiled from was not checked.
- `?` Whether v2's Noto + Pente flows issue prepare-only transactions (`ptx_prepareTransaction` / external submit mode). If they do, patch E is load-bearing for v2 and must survive any upgrade. Inference: Noto `prepareUnlock` is a normal notary transaction, not a prepare-only one; the prepare-only cases recorded so far are Zeto (`NOTES-rd-besu.md` item 3).
- `?` Whether #1423 (unlock passing non-locked coins to `spendLock`) or #1394 (Pente events recorded against the wrong contract) can be hit by v2 flows on the fork. Both are fixed in rc.2, not in the fork.
- Inference: v2 specs written against `v1.0.0` Noto, Pente, hook and atom APIs remain valid on `v1.0.1`, because those files are identical between the tags. Behavior fixes (#1423, #1394) can still change test outcomes.

## Sources

Cluster (read-only, 2026-12-17):

- `kubectl get pods -A -o json`
- `kubectl get sts -n rd-zeto-*`
- `kubectl get deploy paladin-operator`
- `kubectl get cm paladin-operator -o jsonpath='{.data.config\.json}'`
- `kubectl get paladin <node> -o jsonpath='{.spec.config}'`
- `kubectl get paladindomains,paladinregistries,smartcontractdeployments -A`
- `cast call` / `eth_getStorageAt` via `kubectl port-forward -n rd-zeto-bi svc/besu-rpc`

Registry:

- `gh api /users/radityaaa43/packages/container/paladin/versions`
- ghcr manifest, config and SLSA attestation for `sha256:3c8681149cfa…`

Upstream (https://github.com/LFDT-Paladin/paladin):

- Tags `v1.0.0`, `v1.0.1-rc.1`, `v1.0.1-rc.2`; `559567e38`; `main` `67b3c0cf3`.
- Files: `domains/noto/internal/noto/noto.go`, `domains/noto/pkg/types/config.go`, `solidity/contracts/domains/noto/{Noto,Noto_V0,NotoFactory,NotoFactory_V1}.sol`, `core/go/internal/sequencer/coordinator/state_transition_guards.go`, `operator/contractpkg/contract_map.json`, `operator/config/samples/core_v1alpha1_paladindomain_noto.yaml`.
- PRs #1189, #1394, #1399, #1419, #1423, #1472, #1476.

Fork: https://github.com/radityaaa43/paladin, commits `82fbd49ce`, `dc5a8241d`, `1d600fc6f`, `1953f5dff`, `ca2418e94`, `0da5af7b6`, `89e34e2c8`.

npm: `@lfdecentralizedtrust/paladin-sdk`.

Local repo `Rupiah-Digital-Eksplorasi` (read only):

- `platforms/besu-paladin/network/README.md:25,48`
- `network/deploy/gen/paladin/templates/paladin.yaml:213-220`
- `network/opa/bundles/bi/bi/config/data.json`
- `zeto/docs/fork-commits.md:3-15`
- `docs/NOTES-rd-besu.md:1-30,48-55`
- `ui/UX-REVIEW.md:127-131`
- `noto-pente/*/package.json`, `zeto/package.json:27`, `ui/server/package.json:20`
