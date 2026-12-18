#!/usr/bin/env bash
# Local four-Organization deployment (S4, spec §11.2, ADR-0022) in the kind cluster of the devnet.
#
#   s4.sh up      deploy or update every Organization's stack and the NetworkPolicy around the devnet nodes
#   s4.sh smoke   run the S4 tests against it
#
# Each Organization runs its frontend, backend and application PostgreSQL in its own namespace (rd-v2-bi, rd-v2-bri,
# rd-v2-mandiri, rd-v2-bca); BI's also runs Mock RTGS and Mock D-ETP, each with its own PostgreSQL. The nodes are the devnet's own (namespace
# rd-v2-devnet): each backend is the sole in-cluster client of its Organization's Paladin, Besu and IPFS node, and the
# NetworkPolicy here refuses every other pod (spec §3.3). The S3 harness on the host keeps its access to every node.
# Needs a running devnet with all four Organizations (pnpm devnet:up), Docker and kind.
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=infra/devnet/devnet.sh
source infra/devnet/devnet.sh
[[ ${#ORGS[@]} -eq 4 ]] || die "S4 runs all four Organizations: unset BANKS"

ns() { echo "rd-v2-$1"; }
kn() { kubectl --context "$CONTEXT" -n "$@"; }
# Organization i serves its frontend at NodePort 31580+100i on the kind node (BI 31580, Bank BRI 31680, ...).
frontend_port() { echo $((31580 + 100 * $1)); }

# One image each for every Organization, tagged by content so a changed build rolls the Deployments, loaded into kind.
image() {
  local name=$1 dockerfile=$2 id
  id=$(docker build -q -f "$dockerfile" .)
  docker tag "$id" "$name:${id:7:12}"
  kind load docker-image "$name:${id:7:12}" --name "$CLUSTER" >/dev/null
  echo "$name:${id:7:12}"
}

# A Secret made once and kept: a new password would lock the backend out of its own database.
secret_once() {
  local namespace=$1 name=$2; shift 2
  kn "$namespace" get secret "$name" >/dev/null 2>&1 || kn "$namespace" create secret generic "$name" "$@" >/dev/null
}
random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# The approved local Noto baseline (spec §3.6, ADR-0022): the implementation the devnet's chart deployed, which T35 matches to
# upstream v1.0.0. Pinned once by address and runtime bytecode hash; a later run that finds another one refuses.
noto_baseline() {
  local address code hash
  address=$(k get smartcontractdeployment noto -o jsonpath='{.status.contractAddress}' | tr 'A-F' 'a-f')
  [[ $address =~ ^0x[0-9a-f]{40}$ ]] || die "the devnet has no deployed Noto implementation"
  code=$(curl -sf -H 'content-type: application/json' "http://127.0.0.1:$(host_port "$(besu_port 0)")" \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getCode\",\"params\":[\"$address\",\"latest\"]}")
  hash=$(cd apps/backend && node --input-type=module -e \
    "import { keccak256 } from 'ethers'; console.log(keccak256(JSON.parse(process.argv[1]).result))" "$code")
  echo "$address $hash"
}

pin_baseline() {
  local namespace=$1 address=$2 hash=$3 pinned
  pinned=$(kn "$namespace" get configmap noto-baseline -o jsonpath='{.data.NOTO_IMPLEMENTATION} {.data.NOTO_IMPLEMENTATION_CODEHASH}' 2>/dev/null || true)
  if [[ -z $pinned ]]; then
    kn "$namespace" create configmap noto-baseline --from-literal=NOTO_IMPLEMENTATION="$address" \
      --from-literal=NOTO_IMPLEMENTATION_CODEHASH="$hash" >/dev/null
  elif [[ $pinned != "$address $hash" ]]; then
    die "$namespace pins Noto baseline $pinned, the devnet now runs $address $hash"
  fi
}

# BI's lease guard (spec §9.6): deployed once through BI's node, keeper bi.lease.keeper, and pinned in ConfigMap lease-guard;
# BI's backend refuses to start without it and renews its lease.
lease_guard() {
  local namespace=$1 pinned
  pinned=$(kn "$namespace" get configmap lease-guard -o jsonpath='{.data.LEASE_GUARD_ADDRESS}' 2>/dev/null || true)
  if [[ -z $pinned ]]; then
    pinned=$(cd apps/backend && node --input-type=module -e \
      "import { deployLeaseGuard } from './s3/devnet.ts'; console.log(await deployLeaseGuard('s4/lease-guard'))")
    [[ $pinned =~ ^0x[0-9a-fA-F]{40}$ ]] || die "the lease guard did not deploy"
    kn "$namespace" create configmap lease-guard --from-literal=LEASE_GUARD_ADDRESS="$pinned" >/dev/null
  fi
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
stack() {
  local i=$1 org=${ORGS[$1]} devnet_ns=$NS
  cat <<EOF
apiVersion: v1
kind: LimitRange
metadata: {name: app-sizing}
spec:
  limits:
    - type: Container
      defaultRequest: {cpu: 50m, memory: 128Mi}
      default: {cpu: "1", memory: 1Gi}
EOF
  postgres postgres app-db
  cat <<EOF
---
apiVersion: v1
kind: Service
metadata: {name: backend}
spec:
  selector: {app.kubernetes.io/name: backend}
  ports: [{port: 3000}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: backend}
spec:
  replicas: 1
  selector: {matchLabels: {app.kubernetes.io/name: backend}}
  template:
    metadata: {labels: {app.kubernetes.io/name: backend}}
    spec:
      enableServiceLinks: false
      containers:
        - name: backend
          image: $BACKEND_IMAGE
          imagePullPolicy: Never
          envFrom: [{configMapRef: {name: noto-baseline}}]
          env:
            - {name: ORGANIZATION_CONFIG, value: /etc/rd-v2/organization.json}
            # The EIP-712 chain id of commitments; the backend refuses to start unless it is its own Besu node's.
            - {name: CHAIN_ID, value: "1337"}
            - {name: DB_PASSWORD, valueFrom: {secretKeyRef: {name: app-db, key: password}}}
            - {name: DATABASE_URL, value: "postgres://postgres:\$(DB_PASSWORD)@postgres:5432/postgres"}
            - {name: SEED_USER_PASSWORD, valueFrom: {secretKeyRef: {name: app-db, key: seed-user-password}}}
            # This Organization's own nodes and no other (spec §3.3); the NetworkPolicy in $devnet_ns refuses the rest.
            - {name: PALADIN_URL, value: "http://paladin-$org.$devnet_ns.svc.cluster.local:8548"}
            - {name: BESU_URL, value: "http://besu-$org.$devnet_ns.svc.cluster.local:8545"}
            - {name: IPFS_URL, value: "http://ipfs-$org.$devnet_ns.svc.cluster.local:5001"}
EOF
  if [[ $org == bi ]]; then
    cat <<EOF
            - {name: LEASE_GUARD_ADDRESS, valueFrom: {configMapKeyRef: {name: lease-guard, key: LEASE_GUARD_ADDRESS}}}
            - {name: MOCK_RTGS_URL, value: "http://mock-rtgs:3000"}
            - {name: MOCK_RTGS_TOKEN, valueFrom: {secretKeyRef: {name: mock-rtgs, key: token}}}
            - {name: MOCK_DETP_URL, value: "http://mock-detp:3000"}
            - {name: MOCK_DETP_TOKEN, valueFrom: {secretKeyRef: {name: mock-detp, key: token}}}
EOF
  fi
  cat <<EOF
          readinessProbe: {httpGet: {path: /v1/organization, port: 3000}, periodSeconds: 2}
          volumeMounts: [{name: organization, mountPath: /etc/rd-v2, readOnly: true}]
      volumes: [{name: organization, configMap: {name: organization}}]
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

# NetworkPolicy around one Organization's devnet nodes (spec §3.3): node RPC opens to its own backend only. Next to it: the
# nodes' own peers (Paladin transport, Besu p2p, IPFS swarm), Paladin to its own Besu, the devnet's Paladin operator (it
# registers nodes and deploys the baseline contracts through node RPC), and the host, where the S3 harness runs.
node_policies() {
  local org=$1 host=$2 backend
  backend="{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: $(ns "$org")}}, podSelector: {matchLabels: {app.kubernetes.io/name: backend}}}"
  cat <<EOF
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
    - from: [{podSelector: {matchLabels: {app: paladin}}}]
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
    - from: [{podSelector: {matchLabels: {app: besu}}}]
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
    - from: [{podSelector: {matchExpressions: [{key: app, operator: In, values: [$(printf 'ipfs-%s,' "${ORGS[@]}" | sed 's/,$//')]}]}}]
      ports: [{port: 4001}]
EOF
}

s4_up() {
  local org i address hash host
  for org in "${ORGS[@]}"; do
    k rollout status "statefulset/paladin-$org" --timeout=5s >/dev/null 2>&1 || die "the devnet has no ready $org node: run pnpm devnet:up"
  done
  BACKEND_IMAGE=$(image rd-v2-backend apps/backend/Dockerfile)
  FRONTEND_IMAGE=$(image rd-v2-frontend apps/frontend/Dockerfile)
  MOCK_RTGS_IMAGE=$(image rd-v2-mock-rtgs services/mock-rtgs/Dockerfile)
  MOCK_DETP_IMAGE=$(image rd-v2-mock-detp services/mock-detp/Dockerfile)
  read -r address hash < <(noto_baseline)

  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    kubectl --context "$CONTEXT" create namespace "$(ns "$org")" --dry-run=client -o yaml | kubectl --context "$CONTEXT" apply -f - >/dev/null
    secret_once "$(ns "$org")" app-db --from-literal=password="$(random)" --from-literal=seed-user-password="$(random)"
    if [[ $org == bi ]]; then
      for mock in mock-rtgs mock-detp; do secret_once "$(ns "$org")" "$mock" --from-literal=password="$(random)" --from-literal=token="$(random)"; done
    fi
    pin_baseline "$(ns "$org")" "$address" "$hash"
    if [[ $org == bi ]]; then lease_guard "$(ns "$org")"; fi
    kn "$(ns "$org")" create configmap organization --from-file=organization.json="infra/local/organizations/$org.json" \
      --dry-run=client -o yaml | kn "$(ns "$org")" apply -f - >/dev/null
    stack "$i" | kn "$(ns "$org")" apply -f -
  done

  # The host's address on Docker network kind: what node traffic from the host (S3 tests, port mappings) comes from.
  host=$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' | tr ' ' '\n' | grep -m1 '\.')
  for org in "${ORGS[@]}"; do node_policies "$org" "$host"; done | k apply -f -

  for org in "${ORGS[@]}"; do
    kn "$(ns "$org")" rollout status deployment/backend deployment/frontend --timeout=180s
    if [[ $org == bi ]]; then kn "$(ns "$org")" rollout status deployment/mock-rtgs deployment/mock-detp --timeout=180s; fi
  done
  echo "s4: ready (Noto baseline $address, code hash $hash)"
  for i in "${!ORGS[@]}"; do echo "  ${ORGS[$i]}: frontend http://$(kind_node_ip):$(frontend_port "$i")"; done
}

s4_smoke() {
  pnpm --filter @rd-v2/backend test:s4
}

case "${1:-}" in
  up) s4_up ;;
  smoke) s4_smoke ;;
  *) die "usage: s4.sh up | smoke" ;;
esac
