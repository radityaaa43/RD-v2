// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {SeriesLifecycle} from "../src/SeriesLifecycle.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Deployment and the lifecycle of a Series (spec §5.1, §5.11, FR-12, AC-12.1): `ACTIVE → TRADING_CLOSED → MATURED →
/// RETIRED` in the hook's private state and, by the same rule, in the registry; `COMPROMISED` from any live status, then only
/// `RETIRED`.
contract SeriesLifecycleTest is DfabiCoreHookBase {
    AssetRegistry.Status constant ACTIVE = AssetRegistry.Status.ACTIVE;
    AssetRegistry.Status constant TRADING_CLOSED = AssetRegistry.Status.TRADING_CLOSED;
    AssetRegistry.Status constant MATURED = AssetRegistry.Status.MATURED;
    AssetRegistry.Status constant RETIRED = AssetRegistry.Status.RETIRED;
    AssetRegistry.Status constant COMPROMISED = AssetRegistry.Status.COMPROMISED;

    function _statusRefused(address caller, AssetRegistry.Status to, bytes4 err) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        hook.setStatus(to, INSTRUCTION);
    }

    /// Deploys with one part of the configuration replaced: positions 0 to 4 are the common Signing Identities, 5 to 9 the
    /// contracts on Besu and the instance, 10 to 12 the Series' own identities, 13 to 15 its guard, RD and Denomination.
    function _deployWith(uint256 position, address value, bytes4 err) internal {
        DfabiCoreHook.Configuration memory c = _configuration();
        assembly {
            switch lt(position, 10)
            case 1 { mstore(add(mload(c), mul(position, 32)), value) }
            default { mstore(add(c, mul(sub(position, 9), 32)), value) }
        }
        vm.expectRevert(err);
        vm.prank(deployer);
        new DfabiCoreHook(c);
    }

    function test_everySigningIdentityIsItsOwnKeyAndNothingIsMissing() public {
        address[8] memory ids = [notary, policyAdmin, approver, keyRecovery, recovery, minter, servicer, redeemer];
        for (uint256 i; i < ids.length; i++) {
            uint256 position = i < 5 ? i : i + 5;
            _deployWith(position, address(0), KeyRing.InvalidKey.selector);
            _deployWith(position, ids[(i + 1) % ids.length], KeyRing.InvalidKey.selector);
            _deployWith(position, deployer, KeyRing.InvalidKey.selector);
        }
        for (uint256 i = 5; i < 10; i++) {
            _deployWith(i, address(0), CoreHook.InvalidConfiguration.selector);
        }
        for (uint256 i = 13; i < 16; i++) {
            _deployWith(i, address(0), CoreHook.InvalidConfiguration.selector);
        }
    }

    function test_activationNeedsPolicyAndMovesTheRegistryInTheSameTransition() public {
        assertEq(uint8(hook.status()), uint8(AssetRegistry.Status.DEPLOYED));
        bytes memory activate = abi.encodeCall(CoreHook.activate, ());
        _refused(deployer, activate, _err(CoreHook.NotReady.selector));
        _refused(notary, _transferCall(bri, mandiri, DENOMINATION), _err(CoreHook.NotActive.selector));
        _statusRefused(policyAdmin, TRADING_CLOSED, CoreHook.NotActive.selector);
        vm.prank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setPaused(1, INSTRUCTION, true);
        vm.prank(policyAdmin);
        hook.initializePolicy(1);
        _refused(policyAdmin, activate, _err(KeyRing.Unauthorized.selector));
        _transition(deployer, activate);
        assertEq(uint8(hook.status()), uint8(ACTIVE));
        assertEq(uint8(registry.instance(SERIES).status), uint8(ACTIVE));
        _refused(deployer, activate, _err(CoreHook.AlreadyActive.selector));
        vm.prank(deployer);
        vm.expectRevert(CoreHook.AlreadyBound.selector);
        hook.installModule(address(module));
    }

    function test_theSeriesWalksItsLifecycleOnceAndOnlyByPolicy() public {
        _deployTradable();
        _statusRefused(servicer, TRADING_CLOSED, KeyRing.Unauthorized.selector);
        _statusRefused(policyAdmin, MATURED, DfabiCoreHook.InvalidStatus.selector);
        AssetRegistry.Status[3] memory walk = [TRADING_CLOSED, MATURED, RETIRED];
        for (uint256 i; i < 3; i++) {
            if (i == 2) _mirrorUntilMatured();
            _transition(policyAdmin, abi.encodeCall(DfabiCoreHook.setStatus, (walk[i], INSTRUCTION)));
            assertEq(uint8(hook.status()), uint8(walk[i]));
            _statusRefused(policyAdmin, walk[i], DfabiCoreHook.InvalidStatus.selector);
            _statusRefused(policyAdmin, ACTIVE, DfabiCoreHook.InvalidStatus.selector);
        }
        _setPaused(true);
        _statusRefused(approver, COMPROMISED, DfabiCoreHook.InvalidStatus.selector);
    }

    function test_aSeriesRetiresOnlyOnceEveryUnitIsRedeemed() public {
        _deployTradable();
        _issue("award 1", bri, briRd, 6 * DENOMINATION);
        _issue("award 2", mandiri, mandiriRd, 4 * DENOMINATION);
        _closeAndList(6 * DENOMINATION, 4 * DENOMINATION);
        _setStatus(MATURED);
        vm.warp(MATURITY);
        _renew();
        address[2] memory holders = [bri, mandiri];
        address[2] memory wallets = [briRd, mandiriRd];
        uint256[2] memory nominals = [6 * DENOMINATION, 4 * DENOMINATION];
        for (uint256 i; i < 2; i++) {
            _statusRefused(policyAdmin, RETIRED, DfabiCoreHook.SupplyOutstanding.selector);
            bytes32 id = bytes32(i + 1);
            address atom = _atom(SettlementDeadlineGuard.Kind.REDEMPTION, id, MATURITY + 1);
            _pay(atom, id, treasury, wallets[i], nominals[i], id);
            _transition(notary, _redeemCall(holders[i], nominals[i], MATURITY_EVENT, atom));
        }
        // The registry has not followed yet: the Series is not retired here either.
        _refused(
            policyAdmin,
            abi.encodeCall(DfabiCoreHook.setStatus, (RETIRED, INSTRUCTION)),
            _err(AssetRegistry.InvalidStatus.selector)
        );
        _mirrorUntilMatured();
        _transition(policyAdmin, abi.encodeCall(DfabiCoreHook.setStatus, (RETIRED, INSTRUCTION)));
        assertEq(hook.totalSupply(), 0);
        assertEq(uint8(registry.instance(SERIES).status), uint8(RETIRED));
    }

    function _mirrorUntilMatured() internal {
        vm.startPrank(registrar);
        registry.setStatus(SERIES, TRADING_CLOSED);
        registry.setStatus(SERIES, MATURED);
        vm.stopPrank();
    }

    /// The registrar's key alone does not end what a Series owes: whoever still holds is redeemed.
    function test_theRegistrarCannotEndARedemption() public {
        _deployTradable();
        _issue("award 1", bri, briRd, 6 * DENOMINATION);
        _issue("award 2", mandiri, mandiriRd, 4 * DENOMINATION);
        _closeAndList(6 * DENOMINATION, 4 * DENOMINATION);
        _mirrorUntilMatured();
        vm.prank(registrar);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        registry.setStatus(SERIES, RETIRED);
        vm.warp(MATURITY);
        _renew();
        address atom = _atom(SettlementDeadlineGuard.Kind.REDEMPTION, "principal", MATURITY + 1);
        _pay(atom, "principal", treasury, briRd, 6 * DENOMINATION, bytes32(uint256(1)));
        _transition(notary, _redeemCall(bri, 6 * DENOMINATION, MATURITY_EVENT, atom));
        assertEq(hook.holdingOf(bri), 0);
    }

    /// Two keys end a Series for good: one stops it, the other declares it. It then retires with its units, whose holders a
    /// new instance serves, and its mirror is evidence.
    function test_aCompromisedSeriesWasPausedFirstAndHasAWayOut() public {
        _deployTradable();
        _issue("award 1", bri, briRd, DENOMINATION);
        _statusRefused(approver, COMPROMISED, DfabiCoreHook.InvalidStatus.selector);
        _setPaused(true);
        _statusRefused(policyAdmin, COMPROMISED, KeyRing.Unauthorized.selector);
        vm.prank(approver);
        hook.setStatus(COMPROMISED, INSTRUCTION);
        vm.prank(recovery);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        hook.correctMirror(new bytes32[](1), new TransferLocks.Adjustment[](0), INSTRUCTION);
        _setPaused(false);
        _refused(notary, _transferCall(bri, mandiri, DENOMINATION), _err(DfabiCoreHook.StatusForbids.selector));
        _statusRefused(approver, TRADING_CLOSED, DfabiCoreHook.InvalidStatus.selector);
        _statusRefused(policyAdmin, RETIRED, KeyRing.Unauthorized.selector);
        vm.prank(approver);
        hook.setStatus(RETIRED, INSTRUCTION);
        assertEq(hook.totalSupply(), DENOMINATION);
    }

    /// A pause is the stop that can be lifted.
    function test_aPausedSeriesGoesOn() public {
        _deployTradable();
        _issue("award 1", bri, briRd, DENOMINATION);
        _setPaused(true);
        _refused(notary, _transferCall(bri, mandiri, DENOMINATION), _err(DfabiCoreHook.SeriesPaused.selector));
        _setPaused(false);
        _transition(notary, _transferCall(bri, mandiri, DENOMINATION));
    }

    function testFuzz_noStatusIsSkippedOrTakenBack(uint8 from, uint8 to) public pure {
        (from, to) = (uint8(bound(from, 0, 6)), uint8(bound(to, 0, 6)));
        bool allowed = (from == 2 && to == 3) || (from == 3 && to == 4) || (from == 4 && to == 5)
            || (from == 6 && to == 5) || (to == 6 && from != 0 && from < 5);
        assertEq(SeriesLifecycle.allows(AssetRegistry.Status(from), AssetRegistry.Status(to)), allowed);
    }
}
