# Per-identity RPC authorization on BI's Paladin node

Date: 2026-12-17. Track: `besu-noto-pente`. Ticket: #31. Follows #29 (`docs/research/2026-12-17-notary-identities.md` on branch `research/notary-identities`). Status: research input. Source reading, plus read-only `kubectl get` on the live cluster (§E7). Nothing was changed or run as a test.

Sources:
- `L` = upstream Paladin at the fork base `559567e38`: `https://github.com/LFDT-Paladin/paladin/blob/559567e38c386b8c89b1ae414fee6ce76dd3fe61/`.
- `V` = upstream `v1.0.0`: `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`.
  - The RPC authorizer code is the same at `v1.0.0` and at `559567e38`. The diff is 4 lines, all about passing the plugin a log level (`rpcauth.go`, `rpcauthmgr/manager.go`, `to_rpc_auth.proto`).
  - The fork `89e34e2c8` changes nothing under `toolkit/go/pkg/rpcserver`, `core/go/internal/rpcauthmgr`, `core/go/internal/plugins/rpcauth.go`, `toolkit/proto`, `config/pkg/pldconf` or `rpcauth/`. So what follows is what the cluster runs.
- `bp/` = `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/` at `ed4122ac4`.

Terms follow `GLOSSARY.md`. Identity names such as `bi.rd.minter` and `rd.notary` are the proposed names from #29.

## Answer

**Today: neither control binds a caller to its allowed Signing Identities.**
- A process that reaches BI's node RPC, directly or through the gateway, can submit as any `from` on node1.
- A Pente call into BI's hook groups is not checked on `from` at all.
- The three attack paths from #29 are open (table below).

**Possible: yes, with a Paladin RPC authorizer plugin. It is the only control that covers every path into the node. It has to be written: the plugin Paladin ships (`basicauth`) allows every authenticated caller to do everything.**
- Paladin calls the plugin on every JSON-RPC request with three things: the authenticated principal, the method, and the whole request payload. This holds for HTTP, WebSocket and each entry of a batch. Errors deny (fail closed).
- So the plugin can keep a list per principal: allowed methods, allowed `from` values, and allowed Pente `(group, to, function)` combinations.

**The Envoy + OPA gateway could enforce the same rules, but only on traffic that goes through it.**
- It sees the parsed body, `from` included.
- Today it tells callers apart only per Organization (one client certificate with CN `lensa`), and that check is switched off for the Paladin door.
- The operator, and anyone who can port-forward or exec into the cluster, reach node1's RPC without passing it.

**Contract gap (no RPC control closes it).** Both repo hook contracts authorize on the `sender` *argument* and never check `msg.sender`. Any submitter can call `onMint` directly with a forged `sender`. The RPC control can only limit who may submit such a call. The fix belongs in the hook: require `msg.sender == notary` (E5).

**What stays trusted.** The BI node administrator is a trusted boundary: whoever has access to the node's runtime and signing infrastructure. That covers the Kubernetes namespace (exec, port-forward, editing the `Paladin` CR or its config), the HD wallet seed secret, and Postgres. Such a person can change or remove the authorizer, or sign outside Paladin. None of the controls below protect against them.

### Answers to the scope questions on #31

| # | Question | Today | With controls |
|---|---|---|---|
| 1 | Is an authenticated caller bound to its allowed Signing Identities? | **No.** Node1 has no RPC authorizer, neither live nor in the repo (E1, E7). The gateway has no per-caller identity on the Paladin door: `caller_binding.paladin` is `false`, and when it is on there is one principal per Organization (E6). | **Yes, if a custom authorizer plugin is built and deployed** (E1, E2). The gateway can only do this for traffic that passes it, and only after per-service client certificates are added (inference). |
| 2 | Can a caller forge `from`? | **Yes.** Node1 derives a key for any name (`autoHDWallet`, `keySelector: .*`). Paladin only requires `from` to be on the local node. The gateway checks only the `@node1` part for Noto/Zeto, and does not check `from` at all for `pgroup_sendTransaction` (E3, E6). | Plugin: compare the normalized `from` against the principal's allowlist. It must handle `name`, `name@node1` and `eth_address:0x…` (E3). |
| 3 | Can a caller call a hook directly to forge `sender`? | **Yes.** The hooks check only the `sender` argument (E5). The gateway lets `pgroup_sendTransaction` into BI's two known groups with any `from` and any payload (E6). | The contract fix is required: `msg.sender == notary`. After it, a direct call must use `from = <notary identity>`. The plugin can deny notary identities to every external principal, because Noto submits hook calls internally, not over RPC (inference, E5). |
| 4 | Can Pente transaction APIs be restricted by role, contract and operation? | **Not by Pente.** Pente accepts any `from`, member or not, for invoke and deploy (E4). The gateway restricts only the group. | **Yes, at the plugin or gateway level.** Both see `group`, `from`, `to`, `bytecode`, `function` and `input`. Deploy means no `to` plus `bytecode`. The operation is the ABI `function`, or the selector at the start of hex `input`. Also cover `ptx_sendTransaction(s)` and `ptx_prepareTransaction(s)` aimed at a Pente contract address with `invoke`/`deploy`, which skips the `pgroup_` wrapper (E4). |
| 5 | Is there a direct path to node1's RPC that skips the gateway? | **Yes.** The `paladin-operator` pod reaches 8548 and 8549, and the `bank-gw-1` pod reaches 8548 (live NetworkPolicy). `kubectl port-forward` and exec bypass NetworkPolicy. The repo's `networkpolicy.yaml` also opens 8548 to DFABI `bank1-backend` and to the public ingress-nginx, but neither is live (E7). | A Paladin authorizer runs inside the node, so it covers every RPC path, including the operator and port-forward. The operator then needs its own principal (E2). It does not cover the trusted administrator (above). |

### Attack paths vs controls

| Attack path (from #29) | Pente / Noto on chain | Gateway today | Gateway, could be | Paladin authorizer (custom) | Hook contract fix |
|---|---|---|---|---|---|
| A. **Mint around the hook**: deploy a contract into a BI hook group that emits `PenteExternalCall` to `Noto.mint` | not blocked: the group forwards every external call, and `Noto.mint` checks only `msg.sender == group` (E4) | **not blocked**: the `pgroup_sendTransaction` rule checks the group only, so any `from` and a deploy are allowed (E6). `bi.notosetup` also lets a deploy through from any node1 `from` (E6) | blocks it if the Pente rule checks `from` per caller and denies deploys outside setup (inference) | blocks it: deny `deploy` into hook groups except to a setup principal, and allow `from` per principal. Covers every path (E1, E2; inference) | does not help |
| B. **Forged `sender`**: call `onMint(sender = minter address, …, prepared)` directly through Pente | not blocked: the hook trusts the argument (E5) | **not blocked**: same Pente rule (E6) | partial: can allow `invoke` only for listed `(to, selector)` per caller. Still allows `onMint` if any caller may invoke the hook (inference) | partial: same as the gateway, on every path | **blocks it** once the hook requires `msg.sender == notary address`. Then only `from = notary` works, and the plugin can deny that identity externally (inference) |
| C. **Non-member Pente invoke/deploy**: an identity outside the group submits to it | not blocked: no membership check at init, assembly or endorsement (E4) | not blocked on node1 (E6). From a bank node the attempt should fail, because that node holds no group state (inference, #29 E3) | blocks it with a `from` allowlist per group (inference) | blocks it with a `from` allowlist per principal (E2) | n/a |
| (all) **Signing as an arbitrary name** | n/a | partial: node part only (E6) | yes, after per-service client certificates (inference) | yes (E2, E3) | n/a |

## Evidence

### E1. Paladin's RPC authorizer: what it sees and when it runs

- **Plugin interface.**
  - `Authenticate` receives only the HTTP headers. It returns an opaque principal string (`toolkit/proto/protos/to_rpc_auth.proto:31-39`, `L`).
  - `Authorize` receives that string, the method, and `payload_json`, and returns a bool (`to_rpc_auth.proto:41-50`).
  - The Go interface is `Authenticate(ctx, headers)` and `Authorize(ctx, result, method, payload)` (`toolkit/go/pkg/rpcserver/rpcserver.go:115-118`).
- **Payload = the whole JSON-RPC request.** `payload, _ := json.Marshal(rpcReq)`, then every authorizer in the chain is called. The first `false` returns `RPCCodeUnauthorized` before the method is looked up (`toolkit/go/pkg/rpcserver/rpcprocessor.go:54-91`). So `params[0].from`, `group`, `to`, `function`, `bytecode` and `input` are all visible.
- **Every request.**
  - HTTP authenticates per request before the body is parsed (`rpcserver.go:159-167`).
  - WebSocket authenticates once at upgrade (`rpcserver.go:221-231`) and authorizes each message (`rpcprocessor.go:55-57`, `websockets.go:58-63`).
  - Each batch entry goes through `processRPC` separately (`rpchandler.go:108-120`).
  - Docs: `doc-site/docs/administration/auth.md:48-86` (`L`; same at `V`).
- **Fail closed.** A plugin error during authorization returns `false` (`core/go/internal/rpcauthmgr/manager.go:130-143`). A failed authentication returns HTTP 401 (`rpcserver.go:160-163`).
- **Headers only.** `authenticate` copies the first value of each header (`rpcserver.go:241-263`). The TLS peer certificate is not passed to the plugin.
  - Paladin's server can require client certificates (`clientAuth`, `requiredDNAttributes`, `config/pkg/pldconf/tlsconfig.go:21,29`). That check applies to the whole connection, and it cannot map a certificate to a principal for the plugin (inference).
  - So the principal must come from a credential in a header: basic, bearer or JWT. A header set by a proxy, such as Envoy's XFCC, is safe only if nothing can reach the node except that proxy. §E7 shows that is not the case (inference).
- **Configuration.**
  - `rpcAuthorizers: {name: {plugin: {type, library}, config}}` (`config/pkg/pldconf/rpcauthmgr.go:17-24`), plus the ordered list `rpcServer.authorizers` (`config/pkg/pldconf/rpcserver.go:39`).
  - Every configured authorizer must be listed. All of them must allow (`core/go/internal/componentmgr/manager.go:473-503`; `auth.md:30-46`).
  - A custom plugin is a `c-shared` library built from the `basicauth` template (`auth.md:236-493`).

### E2. What ships, and what has to be built

- The reference `basicauth` plugin authenticates with htpasswd. Its `Authorize` returns `true` for any authenticated user: "Basic auth: all authenticated users are authorized" (`rpcauth/basicauth/internal/basicauth/handler.go:95-126`, `L`). So it gives no per-method and no per-`from` control.
- The docs present `Authorize` as the place to decide on "RPC method (req.Method)" and "Request payload (req.PayloadJson)" (`auth.md:10, 333-354`). Per-principal `from` rules are therefore supported by design, but they are custom code.
- **Operator.**
  - `Paladin.spec.rpcAuth` supports only `basicauth` (`operator/api/v1alpha1/paladin_types.go:72-75, 268-274`).
  - When set, it overwrites `rpcServer.authorizers` with `["basicauth"]` (`operator/internal/controller/paladin_controller.go:1269-1310`).
  - A custom plugin must instead go into `spec.config`. That YAML is parsed first (`paladin_controller.go:829-834`), so `rpcAuth` has to stay unset (inference from the order at `:908`).
  - The `.so` must be in the node image, which means a fork image build (`?` 3).
- The operator calls the node's RPC itself: contract deploys, registrations. Upstream says these fail if auth is on from the start, and recommends deploying first, then enabling (`auth.md:141-161`). With a custom plugin the operator needs its own principal (`?` 4).
- **Scope of the authorizer.** It gates JSON-RPC only. Transactions that Paladin starts internally do not pass through it (inference from the call path in E1). Examples: Noto hook calls sent `From: NotaryLookup` (#29 E2), Pente endorsements, group-init deploys (`core/go/internal/groupmgr/manager.go:307-313`). So denying a notary identity to every external principal does not break the Noto hook path (inference).

### E3. `from` on node1: any name, three spellings

- Node1's signer is `autoHDWallet` with `keySelector: .*` (`bp/network/deploy/gen/paladin/templates/paladin.yaml:163-166`). Any identifier gets a derived key (#29 E4). So an allowlist must be positive: a denylist of known names misses fresh names.
- **Normalization in `txmgr`** (`core/go/internal/txmgr/transaction_submission.go:648-672`, `L`):
  - `eth_address:0x…` is reverse-looked-up to its identifier.
  - Then `name` or `name@node` is validated, and the node must be the local one.
  - The stored form is `name@node1`.
  - In **prepare** mode the `from` check is skipped (`:649`). What prepare then signs with is `?` 5.
  - `ptx_updateTransaction` keeps the old `From` (`:977`).
  - A plugin must canonicalize all three spellings, or reject everything that is not `name@node1`.
- `from` is a top-level field of `ptx_*` inputs (`sdk/go/pkg/pldapi/transaction.go:87-99`) and of `pgroup_sendTransaction`/`pgroup_call` (`sdk/go/pkg/pldapi/privacy_group.go:73-99`). The group manager passes it through unchanged (`groupmgr/manager.go:518-535`).
- Methods that sign, or run code as `from`, and that a plugin must cover:
  - `ptx_sendTransaction(s)` and `ptx_prepareTransaction(s)` (`core/go/internal/txmgr/rpcmodule.go:36-39`).
  - `pgroup_sendTransaction` and `pgroup_createGroup` (`core/go/internal/groupmgr/groupmgr_rpc.go:37, 42`).
  - `ptx_call` and `pgroup_call` run as any `from` and read private state. That is a confidentiality issue, not a mint path.
  - `keymgr_sign` exists unless `disableSignRPC` is set (`core/go/internal/keymanager/keymanager_rpc.go:41-43`). Node1 sets `disableSignRPC: true` (`paladin.yaml:186-187`).

### E4. Pente accepts non-members for invoke and deploy

- `initTransaction` only asks for the `from` verifier (`domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:223-237`, `L`).
- Assembly: "the signing address of the sender of this transaction (which can be any eth address)". The endorsers are the group members, and they are a separate list (`PenteDomain.java:312-325`).
- Endorsement re-runs the EVM and compares inputs and outputs. It never checks that the sender is a member (`PenteDomain.java:362-420`).
- `invoke` (with `data`) and `deploy` (with `bytecode` and `inputs`) are both general (`PenteTransaction.java:139-152`).
- On chain:
  - `transition` checks endorsements only (`solidity/contracts/domains/pente/PentePrivacyGroup.sol:120-129`).
  - `_transition` calls every `externalCalls[i]` without checking which contract emitted it (`PentePrivacyGroup.sol:158-204`).
  - `Noto.mint` is `onlyNotary` = `msg.sender` (`solidity/contracts/domains/noto/Noto.sol:85-88, 295-302`).
- **Conclusion (from code, not run live).** Any `from` on a node that holds the group's state can deploy or invoke inside a BI hook group. Whatever the deployed or invoked code emits as `PenteExternalCall`, the group executes on chain. Same result as #29 E3/E5.

### E5. Hooks trust the `sender` argument

- `NotoTrackerERC20`:
  - `onlyNotary(address sender)` is `require(sender == _notary)`, where `_notary` is set from `msg.sender` at deploy (`bp/noto-pente/contracts/vendor/paladin-v1.0.0/private/NotoTrackerERC20.sol:16-19, 34-36`).
  - `onMint` uses `onlyNotary(sender)` (`:110-117`). `_onMint` then mints the private ERC20 and emits `PenteExternalCall(prepared.contractAddress, prepared.encodedCall)` (`:38-47`).
  - `prepared` is a caller-supplied argument.
- `BondTracker`: `onlyIssuer(address sender)` is `require(sender == _issuer)` (`bp/noto-pente/contracts/src/BondTracker.sol:99-102`), and `onMint` uses it on the argument (`:239-245`).
- Neither contract checks `msg.sender` in `onMint`. When Noto calls the hook, `msg.sender` is the notary identity's address (#29 E2). A direct call has `msg.sender = from`.
- **Inference.** With `msg.sender == notary address` added, a forged call needs `from = <notary identity>`. That narrows the attack to "who may submit as the notary", which the plugin can deny to all external principals (E2).
- Whether forged mint outputs can be spent without matching state data in the notary's state store is `?` 1. The issuance is recorded on chain either way.

### E6. The Envoy + OPA gateway in front of node1

- **Entry rule.** A Paladin request needs `bi.caller.ok`, `bi.paladin.allow`, `bank.paladin.allow` and `bi.balance.allow` (`bp/network/opa/bundles/bi/gw/gw.rego:17-24`). `target` and `node` come from the Envoy listener, not from the request (`gw.rego:1-3`; `bp/network/opa/envoy/node1.yaml:41`).
- **Caller identity.**
  - `bi.caller` accepts one leaf per Organization: CN `lensa`, signed by that party's CA (`bp/network/opa/bundles/bi/bi/caller/caller.rego:27-39`).
  - It is on only when `caller_binding.paladin == true`. The repo data has `"caller_binding": {"paladin": false, "stealth": false}` (`bp/network/opa/bundles/bi/bi/config/data.json:65`; README: "shipped OFF for both doors (R32 staging)", `bp/network/opa/README.md:110`).
  - The node1 Envoy file sets `forward_client_cert_details: SANITIZE_SET` (`envoy/node1.yaml:17`). The grep found no `transport_socket` in that file, so whether the listener terminates mTLS is `?` 7.
  - **So the gateway tells callers apart per Organization at best, and today not at all.** It cannot tell a backend service, a User session and an operator tool apart.
- **`from` checks.**
  - Identities are compared by node part only: `node_of` splits on `@` (`bundles/bi/bi/ident/ident.rego:7-11`).
  - Noto and Zeto private writes require `node_of(tx.from) == <this node>` (`bundles/bi/bi/paladin/paladin.rego:54-60, 79-85`). On node1, any `*@node1` name passes, including fresh ones (E3).
  - Noto mint is limited by token, cap, hours and recipients (`bundles/bi/bi/noto/noto.rego:24-32`), not by Signing Identity.
- **Pente.**
  - `allow if pgroup_sendTransaction ∧ domain == "pente" ∧ group ∈ data.bi.config.pente.groups` checks no `from`, no `to`, and does not tell invoke from deploy. The comment above it says "Group membership itself is enforced by Paladin" (`paladin.rego:87-93`). E4 shows that is not true for the submitter.
  - `bi.notosetup` also allows a constructor deploy into any Pente group from any `*@node1` `from` (`bundles/bi/bi/notosetup/notosetup.rego:33-42`).
  - A `ptx_sendTransaction` aimed directly at a Pente contract address is denied, because private writes must be Zeto or Noto (`paladin.rego:54-60, 79-85`; `noto.rego:16`).
- **What the gateway could enforce.** It parses the body (`paladin.rego:7-9`), so OPA could hold the same per-caller `from` and `(group, to, selector)` lists as a plugin. That needs a principal finer than one per Organization, for example one client certificate CN per service. And it only binds traffic routed through Envoy (E7) (inference).

### E7. Paths to node1's RPC that skip the gateway (live, read-only `kubectl get`, 2026-12-17)

- Node1 is `paladin-node1-0` in namespace `rd-zeto-bi`. Its service exposes `6100, 8548, 8549, 9000`.
- The `Paladin` CR `node1` has no `spec.rpcAuth`, and its `spec.config` does not mention authorizers. So **no RPC authorizer is active**.
- Live NetworkPolicy `rd-zeto-bi/paladin-ingress` (with `default-deny-ingress`):
  - 8548 from `app: bank-gw` and `app.kubernetes.io/name: paladin-operator` pods in the same namespace.
  - 8549 from the operator only.
  - 6100 from any pod in the namespace.
  - `allow-same-namespace` excludes `app: paladin`.
  - No Ingress object points at Paladin.
- So the direct paths are:
  1. the `paladin-operator` pod and its service account (HTTP and WS);
  2. the `bank-gw-1` pod itself, outside Envoy's route (OPA's own calls to node1, `bp/network/opa/k8s/networkpolicy.yaml:7`);
  3. `kubectl port-forward` or `exec`: NetworkPolicy does not apply (`networkpolicy.yaml:4`).
- `bank-gw-1-ext` is a NodePort (`8548:32358`) to the **gateway**, not to the node. With caller binding off, any client that reaches the NodePort gets only the gateway's method rules.
- **The repo differs from live.** `bp/network/opa/k8s/networkpolicy.yaml:7-26` would also open node1's 8548 and 8549 to DFABI `bank1-backend` and to every `bank-gw`. `:107-124` would open 8548 to the public ingress-nginx (basic auth) for every Paladin pod. None of these objects exist in `rd-zeto-bi` today.

## Open items (`?`)

1. Whether `Noto.mint` outputs forged through path A/B can be spent: the notary checks inputs against its state store, and the attacker would also need to inject state data. The on-chain issuance happens either way.
2. The live gateway bundle's `caller_binding.paladin` value. The repo says `false`. The live bundle content was not read.
3. Whether the fork image contains `/app/rpcauth/libbasicauth.so`. A custom plugin needs an image build either way.
4. How the `v1.0.0` operator authenticates to a node that has an authorizer. Upstream docs say it cannot, and recommend deploying first, then enabling.
5. What `ptx_prepareTransaction` signs with, given that `txmgr` skips the local-`from` check in prepare mode.
6. Nothing above was run live. Attack paths A to C are inferred from code (#29 and this note).
7. Whether the node1 Envoy listener terminates TLS. The grep found no `transport_socket` in `envoy/node1.yaml`.

## Implications (inference)

- **The node-level control is a custom Paladin authorizer plugin.**
  - Principal from a header credential.
  - Per principal: allowed methods, allowed canonical `from` set, and allowed Pente `(group, to|deploy, selector)` combinations.
  - Explicit principals for the operator and for setup.
  - Notary identities denied to every external principal.
  - It covers every RPC path to the node except the trusted administrator.
- **The gateway stays useful for business rules** (caps, hours, recipients, freeze). Its Pente rule should be tightened anyway: check `from`, and deny deploys outside setup. Keep the gateway as a second layer.
- **Hook contracts must check `msg.sender == notary`.** Without that, any principal allowed to invoke the hook group can forge `sender`, whatever the RPC rules are.
