// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

/// The public settlement guard at S2 (spec §4.6). Times are Besu seconds; the fixture Series has a
/// trading cutoff, a maturity date and a Record Date freeze window.
abstract contract GuardFixture is RegistryFixture {
    bytes32 constant SERIES = keccak256("srbi-2027-01");
    bytes32 constant RD = keccak256("rd");

    uint64 constant FREEZE_START = 1_000_000;
    uint64 constant FREEZE_END = 1_100_000;
    uint64 constant CUTOFF = 2_000_000;
    uint64 constant MATURITY = 3_000_000;

    AssetRegistry registry;
    SettlementDeadlineGuard guard;

    function setUp() public virtual {
        registry = _newRegistry();
        guard = new SettlementDeadlineGuard(registry);
        _register(SERIES, "SRBI-2027-01");
        _register(RD, "RD");
        _setMetadata(
            AssetRegistry.Metadata({
                tradingCutoff: CUTOFF,
                maturityDate: MATURITY,
                freezeWindowStart: FREEZE_START,
                freezeWindowEnd: FREEZE_END,
                suspended: false
            })
        );
    }

    function _register(bytes32 instanceId, string memory seriesCode) internal {
        vm.prank(registrar);
        registry.register(
            instanceId,
            AssetRegistry.Registration({
                seriesCode: seriesCode,
                assetType: "SRBI",
                isin: "",
                termsVersion: "1",
                termsManifestCid: "bafyterms",
                moduleVersion: "module/1.0.0",
                noto: makeAddr(string.concat(seriesCode, " noto")),
                group: makeAddr(string.concat(seriesCode, " group")),
                hook: makeAddr(string.concat(seriesCode, " hook"))
            })
        );
    }

    function _setMetadata(AssetRegistry.Metadata memory metadata) internal {
        vm.prank(registrar);
        registry.updateMetadata(SERIES, metadata);
    }

    function _suspend(bytes32 instanceId) internal {
        AssetRegistry.Metadata memory metadata = registry.instance(instanceId).metadata;
        metadata.suspended = true;
        vm.prank(registrar);
        registry.updateMetadata(instanceId, metadata);
    }

    function _compromise(bytes32 instanceId) internal {
        _suspend(instanceId);
        vm.prank(approver);
        registry.setStatus(instanceId, AssetRegistry.Status.COMPROMISED);
    }
}
