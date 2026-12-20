// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";

/// The registry on Besu with its BI keys.
abstract contract RegistryFixture is Test {
    address registrar = makeAddr("bi.asset.registrar");
    address approver = makeAddr("bi.approver");
    address keyRecovery = makeAddr("bi.key.recovery");
    address leaseKeeper = makeAddr("bi.lease.keeper");

    function _newRegistry() internal returns (AssetRegistry) {
        return new AssetRegistry(registrar, approver, keyRecovery, leaseKeeper);
    }

    function _admit(AssetRegistry registry, address factory) internal {
        vm.prank(registrar);
        registry.proposeSettlementFactory(factory, "instruction");
        vm.prank(approver);
        registry.confirmSettlementFactory(factory);
    }
}
