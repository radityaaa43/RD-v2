#!/usr/bin/env bash
# Isolated local Paladin devnet for S3 tests (spec §11.2): a kind cluster holding a Besu QBFT network (chain id 1337) and one
# Besu, Paladin and IPFS node per Organization, each in that Organization's own namespace (rd-v2-bi, rd-v2-bri, ...), at the
# ADR-0015 baseline (spec §3.6) with the mandatory runtime configuration (spec §10.1).
#
#   devnet.sh up            create the cluster and wait until every node is ready
#   devnet.sh down          delete the cluster and everything in it
#   devnet.sh smoke [file]  run the S3 tests against the running devnet: all of them, or the files named
#
# BANKS lists the bank nodes next to BI's: "bri mandiri bca" by default; BANKS=bri runs BI and Bank BRI only.
# Every kubectl and helm call names the devnet's own context, so nothing here reaches another cluster: the devnet has its own
# genesis and no peer outside it, and never touches the shared nodes paladin-node1 to paladin-node4.
set -euo pipefail

CLUSTER=rd-v2-devnet
CONTEXT=kind-$CLUSTER
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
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

# An Organization's namespace: it holds that Organization's nodes and, with S4 (infra/s4), its stack.
ns() { echo "rd-v2-$1"; }
# kubectl in one Organization's namespace: k <org> <args>.
k() { local org=$1; shift; kubectl --context "$CONTEXT" -n "$(ns "$org")" "$@"; }
# Charts come by URL (--repo); a private repository list keeps the user's own helm repositories out of it.
h() {
  HELM_REPOSITORY_CONFIG="${XDG_CACHE_HOME:-$HOME/.cache}/rd-v2-devnet/repositories.yaml" \
    HELM_REPOSITORY_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/rd-v2-devnet/helm" helm --kube-context "$CONTEXT" "$@"
}
die() { echo "devnet: $*" >&2; exit 1; }
# One host-wide devnet lock: S3 runs share it (s); rolls, S4 and the S3 files that stop or probe nodes take it alone (x).
# A process tree takes it once; RDV2_DEVNET_LOCKED marks it held and lets vitest collect s3/ and s4/.
LOCK=${RDV2_DEVNET_LOCK:-/tmp/rd-v2-devnet.lock}
lock() {
  case "${RDV2_DEVNET_LOCKED:-}" in
    x) return ;;
    s) [[ $1 == s ]] && return; die "this needs the devnet lock alone; the caller holds it shared" ;;
  esac
  exec 9>"$LOCK"
  echo "devnet: waiting for the devnet lock ($1) at $LOCK" >&2
  flock "-$1" 9
  export RDV2_DEVNET_LOCKED=$1
}
# Node with this repository's dependencies (ethers), for key and genesis generation.
js() { (cd "$ROOT/apps/backend" && node --input-type=module -e "$@"); }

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
# warn, not info: at info a node logs plaintext Wallet ids and key mappings (spec §7.7, AC-N04.2).
NODE_CONFIG="log:
  level: warn
sequencerManager:
$(sed 's/^/  /' <<<"$SEQUENCER_MANAGER")"

# Helm values for one Organization's Paladin operator and node. The chart's operator watches its own namespace only, so each
# Organization runs its own (ADR-0022). BI's runs in customnet mode and deploys the registry and domain contracts from BI's
# node; a bank's runs in attach mode against those contracts, whose addresses follow as "<value path>=<address>" arguments.
operator_values() {
  local i=$1 org=${ORGS[$1]} mode=customnet ref
  shift
  [[ $org == bi ]] || mode=attach
  cat <<EOF
mode: $mode
installCRDs: false
operator:
  image: {repository: ${OPERATOR_IMAGE%%:*}, tag: "${OPERATOR_IMAGE#*:}", pullPolicy: IfNotPresent}
paladin:
  image: {repository: ${PALADIN_IMAGE%%:*}, tag: "${PALADIN_IMAGE#*:}", pullPolicy: IfNotPresent}
postgres:
  image: {repository: ${POSTGRES_IMAGE%%:*}, tag: "${POSTGRES_IMAGE#*:}", pullPolicy: IfNotPresent}
EOF
  if [[ $mode == attach ]]; then
    echo 'smartContractsReferences:'
    for ref in "$@"; do echo "  ${ref%%=*}: {address: \"${ref#*=}\"}"; done
  fi
  cat <<EOF
paladinNodes:
  - name: $org
    baseLedgerEndpoint: {type: endpoint, endpoint: {jsonrpc: "http://besu-$org:8545", ws: "ws://besu-$org:8546"}}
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
}

# The addresses a bank's operator attaches to, from BI's: "<chart value path>=<address>".
contract_references() {
  local domain
  for domain in noto pente zeto; do
    echo "${domain}FactoryProxy=$(k bi get paladindomain "$domain" -o jsonpath='{.status.registryAddress}')"
  done
  echo "registry=$(k bi get paladinregistry evm-registry -o jsonpath='{.status.contractAddress}')"
}

# Each Organization's Besu node key, made once and kept: Secret besu-<org>-id (key, id = public key, address).
besu_identity() {
  local org=$1 key id address
  k "$org" get secret "besu-$org-id" >/dev/null 2>&1 && return 0
  read -r key id address < <(js "import { Wallet } from 'ethers'; const w = Wallet.createRandom();
    console.log(w.privateKey.slice(2), w.signingKey.publicKey.slice(4), w.address)")
  k "$org" create secret generic "besu-$org-id" --from-literal=key="$key" --from-literal=id="$id" --from-literal=address="$address" >/dev/null
}
besu_id() { k "$1" get secret "besu-$1-id" -o jsonpath="{.data.$2}" | base64 -d; }

# The QBFT genesis, made once from the Organizations' validator addresses (BI first) and held by every Organization.
genesis_json() {
  local org addresses=()
  if k bi get configmap besu-genesis >/dev/null 2>&1; then
    k bi get configmap besu-genesis -o jsonpath='{.data.genesis\.json}'
    return
  fi
  for org in "${ORGS[@]}"; do addresses+=("$(besu_id "$org" address)"); done
  js "import { encodeRlp, toUtf8Bytes, zeroPadBytes } from 'ethers';
    const validators = process.argv.slice(1).map((a) => a.toLowerCase());
    console.log(JSON.stringify({
      config: { chainId: 1337, londonBlock: 0, cancunTime: 0, zeroBaseFee: true,
        qbft: { blockperiodseconds: 1, epochlength: 30000, requesttimeoutseconds: 10, xemptyblockperiodseconds: 10, xblockperiodmilliseconds: 100 } },
      nonce: '0x0', timestamp: '0x5b3d92d7', gasLimit: '0x29b92700', difficulty: '0x1',
      mixHash: '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365',
      coinbase: '0x0000000000000000000000000000000000000000', alloc: {},
      extraData: encodeRlp([zeroPadBytes(toUtf8Bytes('paladin'), 32), validators, [], '0x', []]),
    }, null, 2))" "${addresses[@]}"
}

# One Organization's Besu validator. Paladin's operator peers its Besu nodes within one namespace only, so the devnet runs
# Besu itself, with the configuration the operator would generate, and each Paladin node uses it as its ledger endpoint
# (spec §3.6: Besu stays at the baseline image). The Besu nodes peer by static node list across the namespaces.
besu_node() {
  local i=$1 org=${ORGS[$1]} other config static sum
  static=$(for other in "${ORGS[@]}"; do echo "enode://$(besu_id "$other" id)@besu-$other.$(ns "$other").svc.cluster.local:30303"; done | jq -R . | jq -s .)
  config="data-path = '/data'
discovery-enabled = false
genesis-file = '/genesis/genesis.json'
graphql-http-enabled = true
graphql-http-host = '0.0.0.0'
graphql-http-port = '8547'
host-allowlist = ['*']
logging = 'DEBUG'
min-gas-price = 0
node-private-key-file = '/nodeid/key'
p2p-host = '0.0.0.0'
p2p-port = '30303'
revert-reason-enabled = true
rpc-http-api = ['ETH', 'NET', 'QBFT', 'WEB3', 'ADMIN', 'DEBUG', 'TXPOOL']
rpc-http-enabled = true
rpc-http-host = '0.0.0.0'
rpc-http-port = '8545'
rpc-ws-api = ['ETH', 'NET', 'QBFT', 'WEB3', 'ADMIN', 'DEBUG', 'TXPOOL']
rpc-ws-enabled = true
rpc-ws-host = '0.0.0.0'
rpc-ws-port = '8546'
static-nodes-file = '/config/static-nodes.json'
tx-pool = 'SEQUENCED'
tx-pool-limit-by-account-percentage = 1.0
Xdns-enabled = true
Xdns-update-enabled = true"
  sum=$(printf '%s%s' "$config" "$static" | md5sum | cut -d' ' -f1)
  cat <<EOF
apiVersion: v1
kind: ConfigMap
metadata: {name: besu-$org}
data:
  pldconf.besu.toml: |
$(sed 's/^/    /' <<<"$config")
  static-nodes.json: |
$(sed 's/^/    /' <<<"$static")
---
apiVersion: v1
kind: Service
metadata: {name: besu-$org}
spec:
  type: NodePort
  selector: {app: besu, app.kubernetes.io/instance: $org}
  ports:
    - {name: rpc-http, port: 8545, nodePort: $(besu_port "$i")}
    - {name: rpc-ws, port: 8546}
    - {name: p2p-tcp, port: 30303, protocol: TCP}
    - {name: p2p-udp, port: 30303, protocol: UDP}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: besu-$org}
spec:
  serviceName: besu-$org
  replicas: 1
  selector: {matchLabels: {app: besu, app.kubernetes.io/instance: $org}}
  template:
    metadata:
      labels: {app: besu, app.kubernetes.io/instance: $org, app.kubernetes.io/name: besu-$org}
      annotations: {rd-v2/config-sum: "md5-$sum"}
    spec:
      containers:
        - name: besu
          image: $BESU_IMAGE
          args: [--config-file, /config/pldconf.besu.toml]
          ports: [{containerPort: 8545}, {containerPort: 8546}, {containerPort: 30303, protocol: TCP}, {containerPort: 30303, protocol: UDP}]
          readinessProbe: {tcpSocket: {port: 8545}, initialDelaySeconds: 5, periodSeconds: 5}
          volumeMounts:
            - {name: config, mountPath: /config, readOnly: true}
            - {name: nodeid, mountPath: /nodeid, readOnly: true}
            - {name: genesis, mountPath: /genesis, readOnly: true}
            - {name: data, mountPath: /data}
      volumes:
        - {name: config, configMap: {name: besu-$org}}
        - {name: nodeid, secret: {secretName: besu-$org-id}}
        - {name: genesis, configMap: {name: besu-genesis}}
  volumeClaimTemplates:
    - metadata: {name: data}
      spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}
EOF
}

besu_up() {
  local i org genesis
  for org in "${ORGS[@]}"; do besu_identity "$org"; done
  genesis=$(genesis_json)
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    k "$org" get configmap besu-genesis >/dev/null 2>&1 || k "$org" create configmap besu-genesis --from-literal=genesis.json="$genesis" >/dev/null
    besu_node "$i" | k "$org" apply -f -
  done
}

# One kubo node per Organization in a private swarm: the shared swarm key is the only way in (LIBP2P_FORCE_PNET), no
# bootstrap or delegated routing to the public network, no gateway. Only the RPC API (5001) leaves the cluster.
ipfs_node() {
  local i=$1 org=${ORGS[$1]}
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
    metadata: {labels: {app: ipfs-$org, app.kubernetes.io/name: ipfs-$org}}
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
}

# Every IPFS node peers with every other by peer id: at once, and in its configuration so it holds across restarts.
ipfs_peer() {
  local org other peers address
  declare -A ids
  for org in "${ORGS[@]}"; do ids[$org]=$(k "$org" exec "ipfs-$org-0" -- ipfs id -f '<id>'); done
  for org in "${ORGS[@]}"; do
    peers=()
    for other in "${ORGS[@]}"; do
      [[ $other == "$org" ]] && continue
      address="/dns4/ipfs-$other.$(ns "$other").svc.cluster.local/tcp/4001"
      k "$org" exec "ipfs-$org-0" -- ipfs swarm peering add "$address/p2p/${ids[$other]}" >/dev/null
      peers+=("{\"ID\":\"${ids[$other]}\",\"Addrs\":[\"$address\"]}")
    done
    k "$org" exec "ipfs-$org-0" -- ipfs config --json Peering.Peers "[$(IFS=,; echo "${peers[*]}")]"
  done
}

ipfs_up() {
  local i org key
  # The swarm key is made once and kept: a new key would cut the running nodes off from each other. Every Organization
  # holds a copy: it is the private swarm's shared secret.
  key=$(k bi get secret ipfs-swarm-key -o jsonpath='{.data.swarm\.key}' 2>/dev/null | base64 -d || true)
  [[ -n $key ]] || key=$(printf '/key/swarm/psk/1.0.0/\n/base16/\n%s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')")
  for i in "${!ORGS[@]}"; do
    org=${ORGS[$i]}
    k "$org" get secret ipfs-swarm-key >/dev/null 2>&1 || k "$org" create secret generic ipfs-swarm-key --from-literal=swarm.key="$key" >/dev/null
    ipfs_node "$i" | k "$org" apply -f -
  done
  for org in "${ORGS[@]}"; do
    wait_for "statefulset/ipfs-$org" k "$org" rollout status "statefulset/ipfs-$org" --timeout=10s
  done
  ipfs_peer
}

# One JSON-RPC call to an Organization's Paladin node through its published port; prints the result, fails on an error.
paladin_rpc() {
  local i=$1 method=$2 params=$3 answer
  answer=$(curl -sf -H 'content-type: application/json' "http://127.0.0.1:$(host_port "$(paladin_port "$i")")" \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}") || return 1
  jq -e 'has("error") | not' <<<"$answer" >/dev/null || { jq -c .error <<<"$answer" >&2; return 1; }
  jq -c .result <<<"$answer"
}

# A bank node's root entry in the registry. The registry accepts root entries from its admin only, BI's registry.operator, and
# the chart's PaladinRegistration signs that entry with a node of its own namespace; so BI's node registers the bank (BI admits
# it to the network) and the transaction is recorded on the bank's PaladinRegistration, whose operator then publishes the
# bank node's transport from the bank's own node, as for any registration.
admit() {
  local i=$1 bank=${ORGS[$1]} key="rd-v2.admit.${ORGS[$1]}" owner registry tx receipt
  [[ $(k "$bank" get paladinregistration "$bank" -o jsonpath='{.status.registrationTx.transactionStatus}') == Success ]] && return 0
  owner=$(paladin_rpc "$i" ptx_resolveVerifier "[\"registry.$bank\",\"ecdsa:secp256k1\",\"eth_address\"]") || return 1
  registry=$(k bi get paladinregistry evm-registry -o jsonpath='{.status.contractAddress}')
  tx=$(paladin_rpc 0 ptx_queryTransactions "[{\"eq\":[{\"field\":\"idempotencyKey\",\"value\":\"$key\"}],\"limit\":1}]" | jq -r '.[0].id // empty')
  if [[ -z $tx ]]; then
    tx=$(paladin_rpc 0 ptx_sendTransaction "[{\"type\":\"public\",\"idempotencyKey\":\"$key\",\"from\":\"registry.operator\",\"to\":\"$registry\",
      \"function\":\"registerIdentity\",\"abi\":[{\"type\":\"function\",\"name\":\"registerIdentity\",\"stateMutability\":\"nonpayable\",\"outputs\":[],
      \"inputs\":[{\"name\":\"parentIdentityHash\",\"type\":\"bytes32\"},{\"name\":\"name\",\"type\":\"string\"},{\"name\":\"owner\",\"type\":\"address\"}]}],
      \"data\":{\"parentIdentityHash\":\"0x$(printf '0%.0s' {1..64})\",\"name\":\"$bank\",\"owner\":$owner}}]" | jq -r .) || return 1
  fi
  receipt=$(paladin_rpc 0 ptx_getTransactionReceipt "[\"$tx\"]") || return 1
  [[ $receipt != null ]] || return 1
  jq -e .success <<<"$receipt" >/dev/null || die "BI could not register $bank: $(jq -r .failureMessage <<<"$receipt")"
  k "$bank" patch paladinregistration "$bank" --subresource=status --type=merge -p "$(jq -nc --arg key "$key" --arg tx "$tx" --argjson r "$receipt" \
    '{status: {publishCount: 1, publishTxs: {}, registrationTx: {transactionStatus: "Success", idempotencyKey: $key, transactionID: $tx,
      transactionHash: $r.transactionHash, blockNumber: $r.blockNumber, failureMessage: null}}}')" >/dev/null
}

up() {
  lock x
  local i org refs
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

  for org in "${ORGS[@]}"; do
    kubectl --context "$CONTEXT" create namespace "$(ns "$org")" --dry-run=client -o yaml | kubectl --context "$CONTEXT" apply -f - >/dev/null
    # The operator gives node containers no resources and the custom resources have no field for them, so a LimitRange
    # sets them. Limits are the §10.1 Paladin sizing; requests follow actual devnet use (infra/devnet/README.md).
    k "$org" apply -f - <<EOF
apiVersion: v1
kind: LimitRange
metadata: {name: node-sizing}
spec:
  limits:
    - type: Container
      defaultRequest: {cpu: 100m, memory: 512Mi}
      default: {cpu: "4", memory: 8Gi}
EOF
  done

  besu_up
  h upgrade --install paladin paladin-operator --repo "$PALADIN_CHARTS" --version "$OPERATOR_CHART" -n "$(ns bi)" \
    -f <(operator_values 0) --wait

  echo "devnet: waiting for the nodes and the baseline contracts"
  for org in "${ORGS[@]}"; do
    wait_for "statefulset/besu-$org" k "$org" rollout status "statefulset/besu-$org" --timeout=10s
  done
  wait_for "statefulset/paladin-bi" k bi rollout status statefulset/paladin-bi --timeout=10s
  wait_for "smart contract deployments" contracts_deployed
  mapfile -t refs < <(contract_references)
  for i in "${!ORGS[@]}"; do
    [[ $i -eq 0 ]] && continue
    h upgrade --install paladin paladin-operator --repo "$PALADIN_CHARTS" --version "$OPERATOR_CHART" -n "$(ns "${ORGS[$i]}")" \
      -f <(operator_values "$i" "${refs[@]}") --wait
  done
  for i in "${!ORGS[@]}"; do
    [[ $i -eq 0 ]] && continue
    wait_for "statefulset/paladin-${ORGS[$i]}" k "${ORGS[$i]}" rollout status "statefulset/paladin-${ORGS[$i]}" --timeout=10s
    wait_for "BI's registration of ${ORGS[$i]}" admit "$i"
  done
  for org in "${ORGS[@]}"; do
    wait_for "registration of $org" registered "$org"
  done
  for org in "${ORGS[@]}"; do
    wait_for "paladin-$org on its final configuration" settled "$org"
  done
  ipfs_up
  echo "devnet: ready"
  for i in "${!ORGS[@]}"; do
    echo "  ${ORGS[$i]} ($(ns "${ORGS[$i]}")): Paladin RPC http://127.0.0.1:$(host_port "$(paladin_port "$i")"), Besu RPC http://127.0.0.1:$(host_port "$(besu_port "$i")"), IPFS RPC http://$(kind_node_ip):$(ipfs_port "$i")"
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
  statuses=$(k bi get smartcontractdeployments -o jsonpath='{range .items[*]}{.status.transactionStatus}{"\n"}{end}')
  [[ -n $statuses ]] && ! grep -qvx Success <<<"$statuses"
}
# Registered: the root entry and the node's transport are both on the registry.
registered() { [[ $(k "$1" get paladinregistration "$1" -o jsonpath='{.status.publishTxs.grpc.transactionStatus}') == Success ]]; }
# Once the domain and registry contracts are known the operator rewrites each node's configuration and rolls its pod: a node
# has settled when its configuration names every contract, its pod template carries that configuration (the operator's
# config-sum is the md5 of the configuration file) and the rollout is complete.
settled() {
  local conf sum sts
  conf=$(k "$1" get configmap "paladin-$1" -o json | jq -j '.data["pldconf.paladin.yaml"]')
  sum=$(k "$1" get configmap "paladin-$1" -o json | jq -j '.data["pldconf.paladin.yaml"]' | md5sum | cut -d' ' -f1) # exact bytes
  [[ $(grep -c 'registryAddress: 0x' <<<"$conf") -eq 2 ]] || return 1 # noto and pente
  grep -q 'contractAddress: 0x' <<<"$conf" || return 1 # evm-registry
  sts=$(k "$1" get statefulset "paladin-$1" -o json)
  [[ $(jq -r '.spec.template.metadata.annotations["core.paladin.io/config-sum"]' <<<"$sts") == "md5-$sum" ]] || return 1
  jq -e '.status.observedGeneration == .metadata.generation and .status.updateRevision == .status.currentRevision
    and .status.readyReplicas == .spec.replicas' <<<"$sts" >/dev/null
}

down() { kind delete cluster --name "$CLUSTER"; }

smoke() {
  local urls=() i
  # The whole suite, bi-outage (stops BI's node) and upstream-defects (probes the nodes) run alone.
  if [[ $# -eq 0 || " $* " == *bi-outage* || " $* " == *upstream-defects* ]]; then lock x; else lock s; fi
  for i in "${!ORGS[@]}"; do
    urls+=("${ORGS[$i]}=http://127.0.0.1:$(host_port "$(paladin_port "$i")"),http://127.0.0.1:$(host_port "$(besu_port "$i")"),http://$(kind_node_ip):$(ipfs_port "$i")")
  done
  # §10.1 on every node, read from the configuration the operator generated for it.
  local org setting block
  for org in "${ORGS[@]}"; do
    block=$(k "$org" get configmap "paladin-$org" -o jsonpath='{.data.pldconf\.paladin\.yaml}' | awk '/^sequencerManager:/ {on=1; next} /^[^ ]/ {on=0} on')
    while read -r setting; do
      grep -qx "  $setting" <<<"$block" || die "$org lacks sequencerManager $setting (spec §10.1)"
    done <<<"$SEQUENCER_MANAGER"
  done
  echo "devnet: every node runs the spec §10.1 runtime configuration"
  forge build --root "$ROOT/contracts" # the S3 contract fixtures
  DEVNET_NODES="${urls[*]}" PALADIN_SOURCE=$PALADIN_SOURCE PALADIN_IMAGE=$PALADIN_IMAGE OPERATOR_IMAGE=$OPERATOR_IMAGE \
    OPERATOR_CHART=$OPERATOR_CHART BESU_IMAGE=$BESU_IMAGE POSTGRES_IMAGE=$POSTGRES_IMAGE KUBO_IMAGE=$KUBO_IMAGE pnpm --filter @rd-v2/backend test:s3 "$@"
}

# Sourced (infra/s4/s4.sh), it only defines the baseline and the helpers above.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
case "${1:-}" in
  up) up ;;
  down) down ;;
  smoke) shift; smoke "$@" ;;
  *) die "usage: devnet.sh up | down | smoke [S3 test file ...]" ;;
esac
