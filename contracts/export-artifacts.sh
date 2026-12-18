#!/usr/bin/env bash
# Exports the ABI and creation bytecode the backend deploys (spec §5.1) to apps/backend/contracts. CI re-runs this and
# fails if the committed files differ, so the backend always deploys what forge built from these sources.
set -euo pipefail
cd "$(dirname "$0")"
forge build --deny warnings >/dev/null
for name in RdCoreHook AssetRegistry DfabiCoreHook DiscountModule; do
  jq '{abi, bytecode: .bytecode.object, deployedBytecode: .deployedBytecode.object}' "out/$name.sol/$name.json" >"../apps/backend/contracts/$name.json"
done
