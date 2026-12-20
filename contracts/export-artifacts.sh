#!/usr/bin/env bash
# Exports the ABI, creation and runtime bytecode (with its immutable references) of the contracts the backend deploys (spec §5.1) or calls to apps/backend/contracts.
# CI re-runs this and fails if the committed files differ, so the backend always uses what forge built from these sources.
set -euo pipefail
cd "$(dirname "$0")"
forge build --deny warnings >/dev/null
for name in RdCoreHook RdPolicy RdObligation RdServicing MandateGuard AwardPayments LeaseGuard AssetRegistry RestrictedAtomFactory RestrictedAtom DfabiCoreHook DiscountModule FixedCouponModule; do
  jq '{abi, bytecode: .bytecode.object, deployedBytecode: .deployedBytecode.object, immutableReferences: .deployedBytecode.immutableReferences}' "out/$name.sol/$name.json" >"../apps/backend/contracts/$name.json"
done
