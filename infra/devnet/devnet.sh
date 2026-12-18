#!/usr/bin/env bash
# Isolated local Paladin devnet for S3 tests (spec §11.2): a kind cluster holding a Besu QBFT network (chain id 1337) and one
# Paladin node per Organization, at the ADR-0015 baseline (spec §3.6) with the mandatory runtime configuration (spec §10.1).
#
#   devnet.sh up      create the cluster and wait until every node is ready
#   devnet.sh down    delete the cluster and everything in it
#   devnet.sh smoke   run the S3 smoke test against the running devnet
#
# BANKS lists the bank nodes next to BI's: "bri mandiri bca" by default; BANKS=bri runs BI and Bank BRI only.
# Every kubectl and helm call names the devnet's own context, so nothing here reaches another cluster: the devnet has its own
# genesis and no peer outside it, and never touches the shared nodes paladin-node1 to paladin-node4.
set -euo pipefail

CLUSTER=rd-v2-devnet
CONTEXT=kind-$CLUSTER
NS=rd-v2-devnet
read -r -a ORGS <<<"bi ${BANKS:-bri mandiri bca}"

# Private IPFS swarm (spec §2.10): one kubo node per Organization.
KUBO_IMAGE=ipfs/kubo:v0.38.2@sha256:8bc99f94ea109f27ac408354e92b74f4f6f804fe0b4576f424520a20475dc88e

# Platform baseline (spec §3.6, ADR-0015): the official Paladin release v1.0.1-rc.2, unmodified: a pre-release, chosen by the
# driving developer. Images by digest, from the chart's own repositories; the tag is kept for readers. The S3 provenance test
# (AC-N06.1) checks what runs against these values.
# The source commit is the images' own `commit` label; the tag v1.0.1-rc.2 (979a6692c) adds only examples/ to it.
PALADIN_SOURCE=https://github.com/LFDT-Paladin/paladin/commit/67b3c0cf35193a4baa56995d4d843f531d35beb9
PALADIN_IMAGE=docker.io/lfdecentralizedtrust/paladin:v1.0.1-rc.2@sha256:bf3c7bf9e3557d2f3974cf635b0cdce1a1793bca405bb22ed8d5c5dc4d01c5fb
OPERATOR_IMAGE=docker.io/lfdecentralizedtrust/paladin-operator:v1.0.1-rc.2@sha256:d23f40c2be0910039b8c796da21d1c435cfed8553aa35b78606cf72e667fbdd1
OPERATOR_CHART=1.0.1-rc.2 # paladin-operator and paladin-operator-crd: the operator's smart contract deployments are the contract baseline
BESU_IMAGE=hyperledger/besu:25.8.0@sha256:082b9b10e45709a2510f26e4979bd3870950203e439fd6781b949e672e078de0
POSTGRES_IMAGE=postgres:17.6@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929
CERT_MANAGER=v1.16.1 # issues the Paladin transport mTLS certificates
PALADIN_CHARTS=https://LFDT-Paladin.github.io/paladin

# Organization i gets Paladin RPC NodePort 31548+100i and Besu RPC NodePort 31545+100i, published on 127.0.0.1 at the same
# port plus 4000 (BI 35548, Bank BRI 35648, ...): the upstream defaults 315xx-318xx are often held by port-forwards to other clusters.
paladin_port() { echo $((31548 + 100 * $1)); }
# IPFS HTTP RPC NodePort 31551+100i. Not published on the host, so a running devnet gains it without a new cluster:
# reach it at the kind node's address on Docker network kind (kind_node_ip), as the backends do by name.
ipfs_port() { echo $((31551 + 100 * $1)); }
kind_node_ip() { docker inspect -f '{{.NetworkSettings.Networks.kind.IPAddress}}' "$CLUSTER-control-plane"; }
besu_port() { echo $((31545 + 100 * $1)); }
host_port() { echo $(($1 + 4000)); }

k() { kubectl --context "$CONTEXT" -n "$NS" "$@"; }
# Charts come by URL (--repo); a private repository list keeps the user's own helm repositories out of it.
h() {
  HELM_REPOSITORY_CONFIG="${XDG_CACHE_HOME:-$HOME/.cache}/rd-v2-devnet/repositories.yaml" \
    HELM_REPOSITORY_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/rd-v2-devnet/helm" helm --kube-context "$CONTEXT" "$@"
}
die() { echo "devnet: $*" >&2; exit 1; }

kind_config() {
  echo 'kind: Cluster'
  echo 'apiVersion: kind.x-k8s.io/v1alpha4'
  echo 'nodes:'
  echo '  - role: control-plane'
  echo '    extraPortMappings:'
  for i in "${!ORGS[@]}"; do
    for port in "$(paladin_port "$i")" "$(besu_port "$i")"; do
      echo "      - {containerPort: $port, hostPort: $(host_port "$port"), listenAddress: 127.0.0.1}"
    done
  done
}

# The mandatory runtime configuration (spec §10.1), identical on every node.
SEQUENCER_MANAGER='stateTimeout: 60s
maxInflightTransactions: 2000
blockRange: 100000
maxDispatchAhead: 200'
NODE_CONFIG="log:
  level: info
sequencerManager:
$(sed 's/^/  /' <<<"$SEQUENCER_MANAGER")"

# Helm values for the operator chart in customnet mode: one Paladin node per Organization, named after it, BI first
# (the chart deploys the registry and domain contracts from the first node).
operator_values() {
  local i org
  cat <<EOF
mode: customnet
installCRDs: false
operator:
  image: {repository: ${OPERATOR_IMAGE%%:*}, tag: "${OPERATOR_IMAGE#*:}", pullPolicy: IfNotPresent}
paladin:
  image: {repository: ${PALADIN_IMAGE%%:*}, tag: "${PALADIN_IMAGE#*:}", pullPolicy: IfNotPresent}
besu:
  image: {repository: ${BESU_IMAGE%%:*}, tag: "${BESU_IMAGE#*:}", pullPolicy: IfNotPresent}
postgres:
  image: {repository: ${POSTGRES_IMAGE%%:*}, tag: "${POSTGRES_IMAGE#*:}", pullPolicy: IfNotPresent}
paladinNodes:
EOF
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    cat <<EOF
  - name: $org
    baseLedgerEndpoint: {type: local, local: {nodeName: $org}}
    domains: [noto, pente]
    registries: [evm-registry]
    transports:
      - name: grpc
        plugin: {type: c-shared, library: /app/transports/libgrpc.so}
        config: {port: 9000, address: 0.0.0.0}
        ports: {transportGrpc: {port: 9000, targetPort: 9000}}
        tls: {secretName: paladin-$org-mtls, certName: paladin-$org-mtls}
    service:
      type: NodePort
      ports:
        rpcHttp: {port: 8548, nodePort: $(paladin_port "$i")}
        rpcWs: {port: 8549}
    database: {mode: sidecarPostgres, migrationMode: auto}
    secretBackedSigners:
      - {name: signer-1, secret: $org.keys, type: autoHDWallet, keySelector: ".*"}
    paladinRegistration: {}
    config: |
$(sed 's/^/      /' <<<"$NODE_CONFIG")
EOF
  done
}

# One Besu QBFT validator per Organization on the devnet's own genesis.
besu_nodes() {
  local i org
  cat <<EOF
apiVersion: core.paladin.io/v1alpha1
kind: BesuGenesis
metadata: {name: devnet}
spec:
  chainID: 1337
  gasLimit: 700000000
  consensus: qbft
  blockPeriod: 100ms
  emptyBlockPeriod: 10s
  initialValidators: [$(IFS=,; echo "${ORGS[*]}")]
EOF
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    cat <<EOF
---
apiVersion: core.paladin.io/v1alpha1
kind: Besu
metadata: {name: $org}
spec:
  genesis: devnet
  service:
    type: NodePort
    ports:
      - {name: rpc-http, port: 8545, nodePort: $(besu_port "$i")}
EOF
  done
}

# One kubo node per Organization in a private swarm: the shared swarm key is the only way in (LIBP2P_FORCE_PNET), no
# bootstrap or delegated routing to the public network, no gateway. Only the RPC API (5001) leaves the cluster.
ipfs_nodes() {
  local i org
  cat <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata: {name: ipfs-private-swarm}
data:
  01-private-swarm.sh: |
    #!/bin/sh
    set -e
    ipfs config --json AutoConf.Enabled false
    ipfs config --json AutoTLS.Enabled false
    ipfs bootstrap rm --all
    ipfs config --json DNS.Resolvers '{}'
    ipfs config Routing.Type dht
    ipfs config --json Routing.DelegatedRouters '[]'
    ipfs config --json Ipns.DelegatedPublishers '[]'
    ipfs config --json Addresses.Gateway '[]'
    ipfs config --json Discovery.MDNS.Enabled false
    ipfs config --json Swarm.RelayClient.Enabled false
    ipfs config --json Swarm.RelayService.Enabled false
EOF
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    cat <<EOF
---
apiVersion: v1
kind: Service
metadata: {name: ipfs-$org}
spec:
  type: NodePort
  selector: {app: ipfs-$org}
  ports:
    - {name: rpc, port: 5001, nodePort: $(ipfs_port "$i")}
    - {name: swarm, port: 4001}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: ipfs-$org}
spec:
  serviceName: ipfs-$org
  replicas: 1
  selector: {matchLabels: {app: ipfs-$org}}
  template:
    metadata: {labels: {app: ipfs-$org}}
    spec:
      containers:
        - name: kubo
          image: $KUBO_IMAGE
          env:
            - {name: LIBP2P_FORCE_PNET, value: "1"}
            - {name: LIBP2P_TCP_MUX, value: "false"}
            - {name: IPFS_TELEMETRY, value: "off"}
            - {name: IPFS_SWARM_KEY_FILE, value: /swarm/swarm.key}
          ports: [{containerPort: 5001}, {containerPort: 4001}]
          readinessProbe: {tcpSocket: {port: 5001}, periodSeconds: 5}
          volumeMounts:
            - {name: data, mountPath: /data/ipfs}
            - {name: swarm-key, mountPath: /swarm, readOnly: true}
            # subPath: a file, not the symlink a ConfigMap volume holds, which the image's init runner skips.
            - {name: init, mountPath: /container-init.d/01-private-swarm.sh, subPath: 01-private-swarm.sh, readOnly: true}
      volumes:
        - {name: swarm-key, secret: {secretName: ipfs-swarm-key}}
        - {name: init, configMap: {name: ipfs-private-swarm, defaultMode: 0755}}
  volumeClaimTemplates:
    - metadata: {name: data}
      spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}
EOF
  done
}

# Every IPFS node peers with every other by peer id: at once, and in its configuration so it holds across restarts.
ipfs_peer() {
  local org other peers
  declare -A ids
  for org in "${ORGS[@]}"; do ids[$org]=$(k exec "ipfs-$org-0" -- ipfs id -f '<id>'); done
  for org in "${ORGS[@]}"; do
    peers=()
    for other in "${ORGS[@]}"; do
      [[ $other == "$org" ]] && continue
      k exec "ipfs-$org-0" -- ipfs swarm peering add "/dns4/ipfs-$other/tcp/4001/p2p/${ids[$other]}" >/dev/null
      peers+=("{\"ID\":\"${ids[$other]}\",\"Addrs\":[\"/dns4/ipfs-$other/tcp/4001\"]}")
    done
    k exec "ipfs-$org-0" -- ipfs config --json Peering.Peers "[$(IFS=,; echo "${peers[*]}")]"
  done
}

ipfs_up() {
  # The swarm key is made once and kept: a new key would cut the running nodes off from each other.
  if ! k get secret ipfs-swarm-key >/dev/null 2>&1; then
    k create secret generic ipfs-swarm-key \
      --from-literal=swarm.key="$(printf '/key/swarm/psk/1.0.0/\n/base16/\n%s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')")"
  fi
  ipfs_nodes | k apply -f -
  for org in "${ORGS[@]}"; do
    wait_for "statefulset/ipfs-$org" k rollout status "statefulset/ipfs-$org" --timeout=10s
  done
  ipfs_peer
}

up() {
  if kind get clusters | grep -qx "$CLUSTER"; then
    # Host ports and the genesis validators are fixed when the cluster is created: a new bank needs a fresh devnet.
    for i in "${!ORGS[@]}"; do
      docker port "$CLUSTER-control-plane" | grep -q "127.0.0.1:$(host_port "$(paladin_port "$i")")$" \
        || die "the running devnet has no ${ORGS[$i]} node: run devnet.sh down first"
    done
  else
    kind_config | kind create cluster --name "$CLUSTER" --config -
  fi
  h upgrade --install cert-manager cert-manager --repo https://charts.jetstack.io --version "$CERT_MANAGER" \
    -n cert-manager --create-namespace --set crds.enabled=true --wait
  h upgrade --install paladin-crds paladin-operator-crd --repo "$PALADIN_CHARTS" --version "$OPERATOR_CHART" --wait

  kubectl --context "$CONTEXT" create namespace "$NS" --dry-run=client -o yaml | kubectl --context "$CONTEXT" apply -f -
  # The operator gives node containers no resources and the custom resources have no field for them, so a LimitRange
  # sets them. Limits are the §10.1 Paladin sizing; requests follow actual devnet use (infra/devnet/README.md).
  k apply -f - <<EOF
apiVersion: v1
kind: LimitRange
metadata: {name: node-sizing}
spec:
  limits:
    - type: Container
      defaultRequest: {cpu: 100m, memory: 512Mi}
      default: {cpu: "4", memory: 8Gi}
EOF

  h upgrade --install paladin paladin-operator --repo "$PALADIN_CHARTS" --version "$OPERATOR_CHART" -n "$NS" \
    -f <(operator_values) --wait
  besu_nodes | k apply -f -

  echo "devnet: waiting for the nodes and the baseline contracts"
  for org in "${ORGS[@]}"; do
    wait_for "statefulset/besu-$org" k rollout status "statefulset/besu-$org" --timeout=10s
    wait_for "statefulset/paladin-$org" k rollout status "statefulset/paladin-$org" --timeout=10s
  done
  wait_for "smart contract deployments" contracts_deployed
  for org in "${ORGS[@]}"; do
    wait_for "registration of $org" registered "$org"
  done
  for org in "${ORGS[@]}"; do
    wait_for "paladin-$org on its final configuration" settled "$org"
  done
  ipfs_up
  echo "devnet: ready"
  for i in "${!ORGS[@]}"; do
    echo "  ${ORGS[$i]}: Paladin RPC http://127.0.0.1:$(host_port "$(paladin_port "$i")"), Besu RPC http://127.0.0.1:$(host_port "$(besu_port "$i")"), IPFS RPC http://$(kind_node_ip):$(ipfs_port "$i")"
  done
}

# Retries a check 120 times, 5 s apart: images pull and contracts deploy at their own pace.
wait_for() {
  local what=$1; shift
  for _ in $(seq 120); do "$@" >/dev/null 2>&1 && return 0; sleep 5; done
  die "timed out waiting for $what"
}
contracts_deployed() {
  local statuses
  statuses=$(k get smartcontractdeployments -o jsonpath='{range .items[*]}{.status.transactionStatus}{"\n"}{end}')
  [[ -n $statuses ]] && ! grep -qvx Success <<<"$statuses"
}
registered() { [[ $(k get paladinregistration "$1" -o jsonpath='{.status.publishCount}') -ge 1 ]]; }
# Once the domain and registry contracts are deployed the operator rewrites each node's configuration and rolls its pod: a node
# has settled when its configuration names every contract, its pod template carries that configuration (the operator's
# config-sum is the md5 of the configuration file) and the rollout is complete.
settled() {
  local conf sum sts
  conf=$(k get configmap "paladin-$1" -o json | jq -j '.data["pldconf.paladin.yaml"]')
  sum=$(k get configmap "paladin-$1" -o json | jq -j '.data["pldconf.paladin.yaml"]' | md5sum | cut -d' ' -f1) # exact bytes
  [[ $(grep -c 'registryAddress: 0x' <<<"$conf") -eq 2 ]] || return 1 # noto and pente
  grep -q 'contractAddress: 0x' <<<"$conf" || return 1 # evm-registry
  sts=$(k get statefulset "paladin-$1" -o json)
  [[ $(jq -r '.spec.template.metadata.annotations["core.paladin.io/config-sum"]' <<<"$sts") == "md5-$sum" ]] || return 1
  jq -e '.status.observedGeneration == .metadata.generation and .status.updateRevision == .status.currentRevision
    and .status.readyReplicas == .spec.replicas' <<<"$sts" >/dev/null
}

down() { kind delete cluster --name "$CLUSTER"; }

smoke() {
  local urls=() i
  for i in "${!ORGS[@]}"; do
    urls+=("${ORGS[$i]}=http://127.0.0.1:$(host_port "$(paladin_port "$i")"),http://127.0.0.1:$(host_port "$(besu_port "$i")"),http://$(kind_node_ip):$(ipfs_port "$i")")
  done
  # §10.1 on every node, read from the configuration the operator generated for it.
  local org setting block
  for org in "${ORGS[@]}"; do
    block=$(k get configmap "paladin-$org" -o jsonpath='{.data.pldconf\.paladin\.yaml}' | awk '/^sequencerManager:/ {on=1; next} /^[^ ]/ {on=0} on')
    while read -r setting; do
      grep -qx "  $setting" <<<"$block" || die "$org lacks sequencerManager $setting (spec §10.1)"
    done <<<"$SEQUENCER_MANAGER"
  done
  echo "devnet: every node runs the spec §10.1 runtime configuration"
  forge build --root "$(dirname "$0")/../../contracts" # the S3 contract fixtures
  DEVNET_NODES="${urls[*]}" PALADIN_SOURCE=$PALADIN_SOURCE PALADIN_IMAGE=$PALADIN_IMAGE OPERATOR_IMAGE=$OPERATOR_IMAGE \
    OPERATOR_CHART=$OPERATOR_CHART BESU_IMAGE=$BESU_IMAGE POSTGRES_IMAGE=$POSTGRES_IMAGE KUBO_IMAGE=$KUBO_IMAGE pnpm --filter @rd-v2/backend test:s3
}

# Sourced (infra/s4/s4.sh), it only defines the baseline and the helpers above.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
case "${1:-}" in
  up) up ;;
  down) down ;;
  smoke) smoke ;;
  *) die "usage: devnet.sh up | down | smoke" ;;
esac
