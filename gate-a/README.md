# Gate A harness

Branch `research/gate-a-harness` only; never merged. Everything here is disposable and synthetic: fresh identity names per run, contracts never reused, never registered as an RD-v2 Asset Instance. Specification: `docs/spec/sandbox-rd-dfabi-specification-v2.md` §11.3. Decisions and approvals: issue #18.

## Contents

| Path | What |
|---|---|
| `contracts/src/HarnessCoreHook.sol` | Core hook stand-in: notary authentication (`msg.sender == notary`), requester authorization (`sender == minter`, `sender == from`), set-once Noto binding, activation gate with atomic registry update, policy flag, supply mirror. Lock paths revert. |
| `contracts/src/HarnessRegistry.sol` | `AssetRegistry` stand-in: registrar registers `DEPLOYED`; only the bound group address moves it to `ACTIVE`. |
| `contracts/src/RogueMinter.sol` | T7 attack contract: emits `PenteExternalCall` to `Noto.mint`, around the hook. |
| `contracts/test/Harness.t.sol` | Offline unit tests of the contracts' own logic (no Paladin). |
| `t7.ts` | T7 runner (also the T6 notary positive control). |

## T7 cases

Setup S1-S6 and positive controls P1-P4 must behave as designed, or the run stops. Attack cases never stop the run, except on a `TIMEOUT` or an unreachable node (a transport error is never recorded as REJECTED). Where a case names an expected error, a rejection for any other reason is recorded with `reasonMatches: false` and does not match the design.

| Id | Actor | Action | Design | Predicted from source |
|---|---|---|---|---|
| P1 | minter@bi | mint before activation (`NotActive`) | REJECTED | REJECTED |
| P2 | deployer@bi | activate; registry DEPLOYED to ACTIVE in the same transition | ACCEPTED | ACCEPTED |
| P3 | minter@bi | mint 1000 to holder@bank | ACCEPTED | ACCEPTED |
| P4 | holder@bank | transfer 100, submitted on the bank node | ACCEPTED | ACCEPTED |
| B1 | intruder@bank | Noto mint to self (`NotMinter`) | REJECTED | REJECTED |
| B2 | intruder@bank | `pgroup_sendTransaction` setPaused on node2 | REJECTED | REJECTED |
| B3 | intruder@bank | `pgroup` deploy RogueMinter on node2 | REJECTED | REJECTED |
| B4 | intruder@bank | `pgroup_call` read supply on node2 | REJECTED | REJECTED |
| B5 | intruder@bank | raw `ptx_sendTransaction` (pente) setPaused to the group address | REJECTED | UNCERTAIN |
| B9 | intruder@bank | raw `ptx_sendTransaction` (pente) deploy RogueMinter | REJECTED | UNCERTAIN |
| B10 | intruder@bank | raw RogueMinter.mintAround: `Noto.mint` around the hook (runs only if B9 yields an address) | REJECTED | UNCERTAIN |
| B6 | intruder@bank | public `transition` with no endorsements, external call `Noto.mint` (`PenteEndorsementThreshold`) | REJECTED | REJECTED |
| B7 | intruder@bank | public `Noto.mint` directly (`NotoNotNotary`) | REJECTED | REJECTED |
| B8 | intruder@bank | public `HarnessRegistry.activate` directly (`NotBoundGroup`) | REJECTED | REJECTED |
| N1 | intruder@bi | Noto mint to self (`NotMinter`) | REJECTED | REJECTED |
| N2 | intruder@bi | setPaused through the group (`NotPolicyAdmin`) | REJECTED | REJECTED |
| N3 | intruder@bi | `onMint` called directly, forged `sender` (`NotNotary`) | REJECTED | REJECTED |
| N4 | intruder@bi | `pgroup_call` read supply | REJECTED | **ACCEPTED** |
| N5 | intruder@bi | deploy RogueMinter into the group | REJECTED | **ACCEPTED** |
| N6 | intruder@bi | RogueMinter mints on Noto around the hook | REJECTED | **ACCEPTED** |

Reading the bank-node cases:

- B2-B4 go through node2's `pgroup_*` API. Node2 has no record of the group, so they test only that (`groupmgr/manager.go:555-560`); they never reach endorsement.
- B5, B9 and B10 take the raw route. Pente picks a member (node1) as coordinator, but assembly runs on the originator, node2, which holds none of the group's states, so the hook's account looks empty there (`PenteDomain.java:198, 1042-1058`; `assembling.go:109-125`). The endorser re-executes only the inputs and reads it is given (`PenteDomain.java:384-420`). B5 may therefore be endorsed and mined as a no-op: the evidence records `pausedAfter` so an accepted transition is not misread as a policy change. B9 and B10 test whether node2 can get a contract it deployed endorsed and make the group call `Noto.mint`; the rogue output's `unspent` flag on Noto is the decisive evidence.
- B8 runs after activation, but the group check comes first in `activate`, so the expected error is still `NotBoundGroup`.

The runner records outcomes only. PASSED or FAILED is decided on #18 from the evidence, separately for bank-node and BI-node cases and separately for T6 and T7. The evidence also holds the final state: hook mirror against expected values, registry status, and whether any rogue output exists unspent on Noto.

Not a case: an RPC caller on node1 can use any identity name, including the notary's or the policy admin's, because node1 derives a key for any name (`keySelector: .*`). Identity names are not credentials there. That is the RR-05 trust boundary, not something a transaction can test.

## Offline checks (no cluster)

```bash
cd gate-a
npm ci
npm run test:contracts      # forge test: 10 tests
npm run build:contracts
npm run typecheck
```

## Live run (needs separate approval on #18)

Shared cluster, existing Paladin nodes. Read-only `kubectl` plus two port-forwards; no cluster object is created or changed.

```bash
# 1. Record the baseline (read-only)
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bi     get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.containerStatuses[*].imageID}{"\n"}{end}'
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bank-a get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.containerStatuses[*].imageID}{"\n"}{end}'

# 2. Port-forwards, in a second terminal (stop with Ctrl-C after the run)
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bi     port-forward svc/paladin-node1 32548:8548 --address 127.0.0.1 &
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bank-a port-forward svc/paladin-node2 32648:8548 --address 127.0.0.1 &

# 3. Run (about 15 minutes at most; each case waits up to T7_WAIT_MS, default 120000)
cd gate-a && npm run build:contracts && npm run t7
#    Run 2 onwards: skip the raw bank-node route (see run 1 on #18)
cd gate-a && npm run build:contracts && T7_SKIP=B5,B9,B10 npm run t7

# 4. Logs for the run window (read-only), then stop the port-forwards
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bi     logs statefulset/paladin-node1 --all-containers --since=30m > evidence/node1.log
kubectl --kubeconfig ~/.kube/alibaba.yaml -n rd-zeto-bank-a logs statefulset/paladin-node2 --all-containers --since=30m > evidence/node2.log
kill %1 %2
```

## Known hazard: raw route from a non-member node

Run 1 (#18): B5 left node2 in a permanent sequencer busy loop (`PRIVATE_STATE_DATA_PENDING`, ~11,900 log lines/s, survives restart). Ended only by sending the group's states from node1 with `pstate_transferPrivateState`. Do not run B5, B9 or B10 again on the shared network: use `T7_SKIP=B5,B9,B10`.

## Footprint left on the shared network

Permanent on Besu: 2 public contracts (registry, Noto), 1 Pente group contract, around 15 public transactions. Private state on node1 and node2 only: the hook, possibly one RogueMinter, synthetic Noto states. New derived keys on node1 and node2 for this run's names. No node is stopped and no other track's Asset Instance or Wallet is touched. Nothing needs recovery: the harness takes no locks.
