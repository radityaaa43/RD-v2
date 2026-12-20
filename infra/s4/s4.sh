#!/usr/bin/env bash
# Local four-Organization deployment (S4, spec §11.2, ADR-0022) in the kind cluster of the devnet.
#
#   s4.sh up      deploy or update every Organization's stack and the NetworkPolicy of every Organization namespace
#   s4.sh reset   empty every application database, drop the ledger contracts, then deploy as `up` does: after a contract change
#   s4.sh smoke [file]  run the S4 tests against it: all of them, or the files named
#
# Each Organization runs its frontend, backend and application PostgreSQL in its own namespace (rd-v2-bi, rd-v2-bri,
# rd-v2-mandiri, rd-v2-bca), next to its Besu, Paladin and IPFS node (pnpm devnet:up); BI's also runs Mock RTGS and Mock
# D-ETP, each with its own PostgreSQL. Each backend is the sole in-cluster client of its Organization's nodes, and the
# NetworkPolicy here admits only what each namespace needs (spec §3.3). The S3 harness on the host keeps its access to every node.
# Needs a running devnet with all four Organizations (pnpm devnet:up), Docker, kind, openssl and Foundry (forge).
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=infra/devnet/devnet.sh
source infra/devnet/devnet.sh
[[ ${#ORGS[@]} -eq 4 ]] || die "S4 runs all four Organizations: unset BANKS"

# Organization i serves its frontend at NodePort 31580+100i on the kind node (BI 31580, Bank BRI 31680, ...).
frontend_port() { echo $((31580 + 100 * $1)); }
# Every application container's sizing. The namespace's LimitRange (node-sizing, infra/devnet) is sized for the nodes.
APP_RESOURCES='{requests: {cpu: 50m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}'
# The port of each backend's Business Message listener (spec §7.2).
PEER_PORT=8443

# One image each for every Organization, tagged by content so a changed build rolls the Deployments, loaded into kind.
# No provenance attestation: it carries the build time, so the same source would get a new tag on every build.
image() {
  local name=$1 dockerfile=$2 id
  id=$(docker build -q --provenance=false -f "$dockerfile" .)
  docker tag "$id" "$name:${id:7:12}"
  kind load docker-image "$name:${id:7:12}" --name "$CLUSTER" >/dev/null
  echo "$name:${id:7:12}"
}

# A Secret made once and kept: a new password would lock the backend out of its own database.
secret_once() {
  local org=$1 name=$2; shift 2
  k "$org" get secret "$name" >/dev/null 2>&1 || k "$org" create secret generic "$name" "$@" >/dev/null
}
random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
besu_call() {
  curl -sf -H 'content-type: application/json' "http://127.0.0.1:$(host_port "$(besu_port 0)")" \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" | jq -r .result
}

# The approved local Noto baseline (spec §3.6, ADR-0022): the implementation the devnet's chart deployed, which T35 matches to
# upstream v1.0.1-rc.2. Pinned once by address and runtime bytecode hash; a later run that finds another one refuses.
noto_baseline() {
  local address code hash
  address=$(k bi get smartcontractdeployment noto -o jsonpath='{.status.contractAddress}' | tr 'A-F' 'a-f')
  [[ $address =~ ^0x[0-9a-f]{40}$ ]] || die "the devnet has no deployed Noto implementation"
  code=$(besu_call eth_getCode "[\"$address\",\"latest\"]")
  hash=$(js "import { keccak256 } from 'ethers'; console.log(keccak256(process.argv[1]))" "$code")
  echo "$address $hash"
}

pin_baseline() {
  local org=$1 address=$2 hash=$3 pinned
  pinned=$(k "$org" get configmap noto-baseline -o jsonpath='{.data.NOTO_IMPLEMENTATION} {.data.NOTO_IMPLEMENTATION_CODEHASH}' 2>/dev/null || true)
  if [[ -z $pinned ]]; then
    k "$org" create configmap noto-baseline --from-literal=NOTO_IMPLEMENTATION="$address" \
      --from-literal=NOTO_IMPLEMENTATION_CODEHASH="$hash" >/dev/null
  elif [[ $pinned != "$address $hash" ]]; then
    die "$(ns "$org") pins Noto baseline $pinned, the devnet now runs $address $hash"
  fi
}

# A hash of the contracts an S4 deployment keeps across runs: the public ones, the RD hook and the modules no test replaces
# (ensureRd brings RdPolicy up to this checkout). Each run deploys its own Series, so the DFABI hook and the Cashflow Module are not in it. solc's metadata hash, which changes with a comment, is left out.
contracts_sum() {
  forge build --root contracts >/dev/null
  jq -r '.bytecode | if type == "object" then .object else . end' \
    apps/backend/contracts/{AssetRegistry,RestrictedAtomFactory,LeaseGuard,MandateGuard,AwardPayments,RdCoreHook}.json "$@" \
    apps/backend/contracts/{RdServicing,RdObligation}.json \
    contracts/out/SettlementDeadlineGuard.sol/SettlementDeadlineGuard.json |
    sed -E 's/a2646970667358221220[0-9a-f]{64}64736f6c6343[0-9a-f]{6}0033//g' | md5sum | cut -d' ' -f1
}

# The public contracts every backend is configured with, deployed once per chain from BI's node (apps/backend/s4/ledger-contracts.ts)
# and kept in ConfigMap ledger-contracts in BI's namespace: NAME=address lines. Refuses contracts built from other sources than
# `sum`: deployed code never changes, so the tests would pass against the old code.
ledger_contracts() {
  local sum=$1 contracts registry recorded
  contracts=$(k bi get configmap ledger-contracts -o json 2>/dev/null | jq -r '.data | to_entries[] | "\(.key)=\(.value)"' || true)
  if [[ -n $contracts ]]; then
    registry=$(sed -n 's/^ASSET_REGISTRY_ADDRESS=//p' <<<"$contracts")
    [[ $(besu_call eth_getCode "[\"$registry\",\"latest\"]") != 0x ]] \
      || die "the ledger contracts of ConfigMap ledger-contracts are not on this chain: delete ConfigMaps ledger-contracts and noto-baseline in every Organization namespace"
    recorded=$(k bi get configmap ledger-contracts -o jsonpath='{.metadata.annotations.rd-v2/contracts-sum}')
    # An S4 from before RdPolicy was replaced in place recorded it in the hash too. The same hash with its first version proves
    # that nothing else changed, so the record goes on without it.
    # ponytail: for that one S4; drop it, with contracts_sum's arguments, once it was brought up to date.
    if [[ $recorded != "$sum" && $recorded == $(contracts_sum contracts/test/deployed/RdPolicy.json) ]]; then
      k bi annotate --overwrite configmap ledger-contracts "rd-v2/contracts-sum=$sum" >/dev/null
      echo "the recorded hash of the ledger contracts matches this checkout but for RdPolicy, which the tests replace: $recorded is now $sum" >&2
      recorded=$sum
    fi
    [[ $recorded == "$sum" ]] \
      || die "the deployed contracts are not recorded as built from this checkout: run pnpm s4:reset (it empties the S4 application databases)"
    echo "$contracts"
    return
  fi
  node apps/backend/s4/ledger-contracts.ts "http://127.0.0.1:$(host_port "$(paladin_port 0)")"
}

# Each backend's Business Message identity (spec §7.2, §8.8, ADR-0019), made once and kept in Secret peer-identity: a
# self-signed mTLS certificate for its own service name, an Ed25519 message signing key and its public key. No shared CA.
peer_identity() {
  local org=$1 dir
  k "$org" get secret peer-identity >/dev/null 2>&1 && return 0
  dir=$(mktemp -d)
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj "/CN=$org-backend" \
    -addext "subjectAltName=DNS:backend.$(ns "$org").svc.cluster.local" -keyout "$dir/tls.key" -out "$dir/tls.crt" 2>/dev/null
  openssl genpkey -algorithm ed25519 -out "$dir/message.key"
  openssl pkey -in "$dir/message.key" -pubout -outform DER | tail -c 32 | base64 | tr '+/' '-_' | tr -d '=\n' >"$dir/message.pub"
  k "$org" create secret generic peer-identity --from-file="$dir/tls.key" --from-file="$dir/tls.crt" --from-file="$dir/message.key" \
    --from-file="$dir/message.pub" >/dev/null
  rm -rf "$dir"
}
peer_public() { k "$1" get secret peer-identity -o jsonpath="{.data.$2}" | base64 -d; }

# An Organization's peer file: every other Organization's backend, its pinned certificate and its message signing key.
peers_json() {
  local org=$1 other
  for other in "${ORGS[@]}"; do
    [[ $other == "$org" ]] && continue
    jq -n --arg id "$other" --arg name "$(jq -r .name "infra/local/organizations/$other.json")" \
      --arg url "https://backend.$(ns "$other").svc.cluster.local:$PEER_PORT" --arg pem "$(peer_public "$other" 'tls\.crt')" \
      --arg key "$(peer_public "$other" 'message\.pub')" \
      '{organizationId: $id, name: $name, url: $url, tlsCertificates: [{pem: $pem}],
        signingKeys: [{keyId: "\($id).message.1", publicKey: $key, activeFrom: "2026-01-01T00:00:00Z"}]}'
  done | jq -s .
}

# PostgreSQL for one application, its data on its own volume.
postgres() {
  local name=$1 secret=$2
  cat <<EOF
---
apiVersion: v1
kind: Service
metadata: {name: $name}
spec:
  selector: {app.kubernetes.io/name: $name}
  ports: [{port: 5432}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: $name}
spec:
  serviceName: $name
  replicas: 1
  selector: {matchLabels: {app.kubernetes.io/name: $name}}
  template:
    metadata: {labels: {app.kubernetes.io/name: $name}}
    spec:
      enableServiceLinks: false
      containers:
        - name: postgres
          image: $POSTGRES_IMAGE
          resources: $APP_RESOURCES
          env:
            - {name: POSTGRES_PASSWORD, valueFrom: {secretKeyRef: {name: $secret, key: password}}}
            - {name: PGDATA, value: /var/lib/postgresql/data/pgdata}
          readinessProbe: {exec: {command: [pg_isready, -U, postgres]}, periodSeconds: 2}
          volumeMounts: [{name: data, mountPath: /var/lib/postgresql/data}]
  volumeClaimTemplates:
    - metadata: {name: data}
      spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}
EOF
}

# One Organization's stack: frontend, backend and application PostgreSQL; BI's also Mock RTGS and Mock D-ETP (spec §3.1, §3.5).
# `config_sum` rolls the backend when its pinned configuration (Noto baseline, ledger contracts, peer file) changes.
stack() {
  local i=$1 org=${ORGS[$1]} config_sum=$2 nodes
  nodes=$(ns "$org").svc.cluster.local
  postgres postgres app-db
  cat <<EOF
---
apiVersion: v1
kind: Service
metadata: {name: backend}
spec:
  selector: {app.kubernetes.io/name: backend}
  ports: [{name: http, port: 3000}, {name: peer, port: $PEER_PORT}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: backend}
spec:
  replicas: 1
  selector: {matchLabels: {app.kubernetes.io/name: backend}}
  template:
    metadata:
      labels: {app.kubernetes.io/name: backend}
      annotations: {rd-v2/config-sum: "$config_sum"}
    spec:
      enableServiceLinks: false
      containers:
        - name: backend
          image: $BACKEND_IMAGE
          imagePullPolicy: Never
          resources: $APP_RESOURCES
          envFrom: [{configMapRef: {name: noto-baseline}}, {configMapRef: {name: ledger-contracts}}]
          env:
            - {name: ORGANIZATION_CONFIG, value: /etc/rd-v2/organization.json}
            # The EIP-712 chain id of commitments; the backend refuses to start unless it is its own Besu node's.
            - {name: CHAIN_ID, value: "1337"}
            - {name: DB_PASSWORD, valueFrom: {secretKeyRef: {name: app-db, key: password}}}
            - {name: DATABASE_URL, value: "postgres://postgres:\$(DB_PASSWORD)@postgres:5432/postgres"}
            - {name: SEED_USER_PASSWORD, valueFrom: {secretKeyRef: {name: app-db, key: seed-user-password}}}
            # This Organization's own nodes, in its own namespace, and no other (spec §3.3); NetworkPolicy refuses the rest.
            - {name: PALADIN_URL, value: "http://paladin-$org.$nodes:8548"}
            - {name: BESU_URL, value: "http://besu-$org.$nodes:8545"}
            - {name: IPFS_URL, value: "http://ipfs-$org.$nodes:5001"}
            # Business Messages with the other Organizations' backends (spec §7.2).
            - {name: PEER_PORT, value: "$PEER_PORT"}
            - {name: PEERS_CONFIG, value: /etc/rd-v2/peers/peers.json}
            - {name: TLS_KEY_FILE, value: /etc/rd-v2/peer-identity/tls.key}
            - {name: TLS_CERT_FILE, value: /etc/rd-v2/peer-identity/tls.crt}
            - {name: MESSAGE_SIGNING_KEY_FILE, value: /etc/rd-v2/peer-identity/message.key}
            - {name: MESSAGE_SIGNING_KEY_ID, value: "$org.message.1"}
EOF
  if [[ $org == bi ]]; then
    cat <<EOF
            - {name: MOCK_RTGS_URL, value: "http://mock-rtgs:3000"}
            - {name: MOCK_RTGS_TOKEN, valueFrom: {secretKeyRef: {name: mock-rtgs, key: token}}}
            - {name: MOCK_DETP_URL, value: "http://mock-detp:3000"}
            - {name: MODULE_NOTICE_MS, value: "30000"}
            - {name: MOCK_DETP_TOKEN, valueFrom: {secretKeyRef: {name: mock-detp, key: token}}}
EOF
  fi
  cat <<EOF
          readinessProbe: {httpGet: {path: /v1/organization, port: 3000}, periodSeconds: 2}
          volumeMounts:
            - {name: organization, mountPath: /etc/rd-v2/organization.json, subPath: organization.json, readOnly: true}
            - {name: peers, mountPath: /etc/rd-v2/peers, readOnly: true}
            - {name: peer-identity, mountPath: /etc/rd-v2/peer-identity, readOnly: true}
      volumes:
        - {name: organization, configMap: {name: organization}}
        - {name: peers, configMap: {name: peers}}
        # Readable by the image's node user.
        - {name: peer-identity, secret: {secretName: peer-identity, defaultMode: 0444}}
---
apiVersion: v1
kind: Service
metadata: {name: frontend}
spec:
  type: NodePort
  selector: {app.kubernetes.io/name: frontend}
  ports: [{port: 8080, nodePort: $(frontend_port "$i")}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: frontend}
spec:
  replicas: 1
  selector: {matchLabels: {app.kubernetes.io/name: frontend}}
  template:
    metadata: {labels: {app.kubernetes.io/name: frontend}}
    spec:
      enableServiceLinks: false
      containers:
        - name: frontend
          image: $FRONTEND_IMAGE
          imagePullPolicy: Never
          resources: $APP_RESOURCES
          env: [{name: BACKEND_URL, value: "http://backend:3000"}]
          readinessProbe: {tcpSocket: {port: 8080}, periodSeconds: 2}
---
# The application database answers its own backend only.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: app-db}
spec:
  podSelector: {matchLabels: {app.kubernetes.io/name: postgres}}
  policyTypes: [Ingress]
  ingress:
    - from: [{podSelector: {matchLabels: {app.kubernetes.io/name: backend}}}]
      ports: [{port: 5432}]
EOF
  [[ $org == bi ]] || return 0
  mock_service mock-rtgs "$MOCK_RTGS_IMAGE" MOCK_RTGS_TOKEN
  mock_service mock-detp "$MOCK_DETP_IMAGE" MOCK_DETP_TOKEN
}

# A Mock service of BI's environment with its own PostgreSQL; both answer BI's backend only, through the service (spec §3.5).
mock_service() {
  local name=$1 image=$2 token=$3
  postgres "$name-db" "$name"
  cat <<EOF
---
apiVersion: v1
kind: Service
metadata: {name: $name}
spec:
  selector: {app.kubernetes.io/name: $name}
  ports: [{port: 3000}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: $name}
spec:
  replicas: 1
  selector: {matchLabels: {app.kubernetes.io/name: $name}}
  template:
    metadata: {labels: {app.kubernetes.io/name: $name}}
    spec:
      enableServiceLinks: false
      containers:
        - name: $name
          image: $image
          imagePullPolicy: Never
          resources: $APP_RESOURCES
          env:
            - {name: DB_PASSWORD, valueFrom: {secretKeyRef: {name: $name, key: password}}}
            - {name: DATABASE_URL, value: "postgres://postgres:\$(DB_PASSWORD)@$name-db:5432/postgres"}
            - {name: $token, valueFrom: {secretKeyRef: {name: $name, key: token}}}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: $name}
spec:
  podSelector: {matchLabels: {app.kubernetes.io/name: $name}}
  policyTypes: [Ingress]
  ingress:
    - from: [{podSelector: {matchLabels: {app.kubernetes.io/name: backend}}}]
      ports: [{port: 3000}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: $name-db}
spec:
  podSelector: {matchLabels: {app.kubernetes.io/name: $name-db}}
  policyTypes: [Ingress]
  ingress:
    - from: [{podSelector: {matchLabels: {app.kubernetes.io/name: $name}}}]
      ports: [{port: 5432}]
EOF
}

# A NetworkPolicy peer: the pods matching a pod selector in any of the Organization namespaces.
in_orgs() {
  echo "{namespaceSelector: {matchExpressions: [{key: kubernetes.io/metadata.name, operator: In, values: [$(printf 'rd-v2-%s,' "${ORGS[@]}" | sed 's/,$//')]}]}, podSelector: {$1}}"
}

# NetworkPolicy of one Organization namespace (spec §3.3): nothing enters unless a policy admits it. Users reach the frontend,
# the frontend its backend, and the other Organizations' backends its Business Message listener. Node RPC opens to its own
# backend only, plus the namespace's Paladin operator (it registers the node and deploys contracts through node RPC), Paladin
# to its own Besu node, and the host, where the S3 harness runs. Across the four namespaces the nodes reach each other on their
# peer ports only: Paladin transport (9000), Besu p2p (30303) and the IPFS swarm (4001).
policies() {
  local org=$1 host=$2 backend
  backend="{podSelector: {matchLabels: {app.kubernetes.io/name: backend}}}"
  cat <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: default-deny}
spec:
  podSelector: {}
  policyTypes: [Ingress]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: frontend}
spec:
  podSelector: {matchLabels: {app.kubernetes.io/name: frontend}}
  policyTypes: [Ingress]
  ingress: [{ports: [{port: 8080}]}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: backend}
spec:
  podSelector: {matchLabels: {app.kubernetes.io/name: backend}}
  policyTypes: [Ingress]
  ingress:
    - from: [{podSelector: {matchLabels: {app.kubernetes.io/name: frontend}}}]
      ports: [{port: 3000}]
    - from: [$(in_orgs 'matchLabels: {app.kubernetes.io/name: backend}')]
      ports: [{port: $PEER_PORT}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: paladin-$org}
spec:
  podSelector: {matchLabels: {app: paladin, app.kubernetes.io/instance: $org}}
  policyTypes: [Ingress]
  ingress:
    - from:
        - $backend
        - podSelector: {matchLabels: {control-plane: controller-manager}}
        - ipBlock: {cidr: $host/32}
      ports: [{port: 8548}, {port: 8549}]
    - from: [$(in_orgs 'matchLabels: {app: paladin}')]
      ports: [{port: 9000}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: besu-$org}
spec:
  podSelector: {matchLabels: {app: besu, app.kubernetes.io/instance: $org}}
  policyTypes: [Ingress]
  ingress:
    - from:
        - $backend
        - podSelector: {matchLabels: {app: paladin, app.kubernetes.io/instance: $org}}
        - ipBlock: {cidr: $host/32}
      ports: [{port: 8545}, {port: 8546}]
    - from: [$(in_orgs 'matchLabels: {app: besu}')]
      ports: [{port: 30303, protocol: TCP}, {port: 30303, protocol: UDP}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: ipfs-$org}
spec:
  podSelector: {matchLabels: {app: ipfs-$org}}
  policyTypes: [Ingress]
  ingress:
    - from:
        - $backend
        - ipBlock: {cidr: $host/32}
      ports: [{port: 5001}]
    - from: [$(in_orgs "matchExpressions: [{key: app, operator: In, values: [$(printf 'ipfs-%s,' "${ORGS[@]}" | sed 's/,$//')]}]")]
      ports: [{port: 4001}]
EOF
}

s4_up() {
  lock x
  local org i address hash host sum contracts lines peers
  for org in "${ORGS[@]}"; do
    k "$org" rollout status "statefulset/paladin-$org" --timeout=5s >/dev/null 2>&1 || die "the devnet has no ready $org node: run pnpm devnet:up"
  done
  sum=$(contracts_sum)
  contracts=$(ledger_contracts "$sum")
  BACKEND_IMAGE=$(image rd-v2-backend apps/backend/Dockerfile)
  FRONTEND_IMAGE=$(image rd-v2-frontend apps/frontend/Dockerfile)
  MOCK_RTGS_IMAGE=$(image rd-v2-mock-rtgs services/mock-rtgs/Dockerfile)
  MOCK_DETP_IMAGE=$(image rd-v2-mock-detp services/mock-detp/Dockerfile)
  read -r address hash < <(noto_baseline)
  for org in "${ORGS[@]}"; do peer_identity "$org"; done

  # The host's address on Docker network kind: what node traffic from the host (S3 tests, port mappings) comes from.
  host=$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | tr ' ' '\n' | grep -m1 '\.')
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    secret_once "$org" app-db --from-literal=password="$(random)" --from-literal=seed-user-password="$(random)"
    if [[ $org == bi ]]; then
      for mock in mock-rtgs mock-detp; do secret_once "$org" "$mock" --from-literal=password="$(random)" --from-literal=token="$(random)"; done
    fi
    pin_baseline "$org" "$address" "$hash"
    # Only BI's backend renews the lease (spec §9.6) and deploys Asset Instances.
    if ! k "$org" get configmap ledger-contracts >/dev/null 2>&1; then
      lines=$contracts
      [[ $org == bi ]] || lines=$(grep -vE '^(LEASE_GUARD|MANDATE_GUARD|AWARD_PAYMENTS)_ADDRESS=' <<<"$contracts")
      # shellcheck disable=SC2046 # one --from-literal per NAME=address line
      k "$org" create configmap ledger-contracts $(sed 's/^/--from-literal=/' <<<"$lines") >/dev/null
      k "$org" annotate configmap ledger-contracts "rd-v2/contracts-sum=$sum" >/dev/null
    fi
    peers=$(peers_json "$org")
    k "$org" create configmap peers --from-literal=peers.json="$peers" --dry-run=client -o yaml | k "$org" apply -f - >/dev/null
    k "$org" create configmap organization --from-file=organization.json="infra/local/organizations/$org.json" \
      --dry-run=client -o yaml | k "$org" apply -f - >/dev/null
    # app-sizing: the LimitRange of the stack before every container named its own resources.
    k "$org" delete limitrange app-sizing --ignore-not-found >/dev/null
    stack "$i" "$(printf '%s %s\n%s\n%s' "$address" "$hash" "$contracts" "$peers" | md5sum | cut -d' ' -f1)" | k "$org" apply -f -
    policies "$org" "$host" | k "$org" apply -f -
  done

  for org in "${ORGS[@]}"; do
    k "$org" rollout status deployment/backend deployment/frontend --timeout=180s
    if [[ $org == bi ]]; then k "$org" rollout status deployment/mock-rtgs deployment/mock-detp --timeout=180s; fi
  done
  echo "s4: ready (Noto baseline $address, code hash $hash)"
  sed 's/^/  /' <<<"$contracts"
  for i in "${!ORGS[@]}"; do echo "  ${ORGS[$i]}: frontend http://$(kind_node_ip):$(frontend_port "$i")"; done
}

# Empties the synthetic S4 state: the application databases and the ledger contracts' addresses. The nodes, the Secrets and the
# Noto baseline pin stay. If it is interrupted, run it again: `up` alone would pair old state with new.
s4_reset() {
  lock x
  local org db
  for org in "${ORGS[@]}"; do
    local apps=(backend) dbs=(postgres)
    [[ $org == bi ]] && apps+=(mock-rtgs mock-detp) dbs+=(mock-rtgs-db mock-detp-db)
    k "$org" scale deployment "${apps[@]}" --replicas=0
    for db in "${dbs[@]}"; do
      k "$org" exec "$db-0" -- psql -q -U postgres -d template1 -v ON_ERROR_STOP=1 \
        -c 'DROP DATABASE IF EXISTS postgres WITH (FORCE)' -c 'CREATE DATABASE postgres'
    done
    k "$org" delete configmap ledger-contracts --ignore-not-found
  done
  s4_up
}

s4_smoke() {
  lock x
  if [[ $# -eq 0 ]]; then
    pnpm --filter @rd-v2/backend test:s4
  else
    # No --dir s4: vitest would match names below it, and rd.test.ts is also the end of primary-award.test.ts.
    [[ $1 == s4/* ]] || die "name the S4 test files as s4/<file>"
    pnpm --filter @rd-v2/backend exec vitest run --no-file-parallelism --test-timeout 60000 "$@"
  fi
}

case "${1:-}" in
  up) s4_up ;;
  reset) s4_reset ;;
  smoke) shift; s4_smoke "$@" ;;
  *) die "usage: s4.sh up | reset | smoke [S4 test file ...]" ;;
esac
