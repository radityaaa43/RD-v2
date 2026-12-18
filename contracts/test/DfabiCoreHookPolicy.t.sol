// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Private policy changes by `bi.policy.admin` (spec §6.2, AC-13.1): each applies prospectively, is recorded by
/// `policyVersion`, and is emitted by the hook itself, the transaction target (ADR-0020).
contract DfabiCoreHookPolicyTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");

    function test_everyPolicyChangeEmitsAnEventAndBumpsThePolicyVersion() public {
        _deployActive();
        vm.startPrank(policyAdmin);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.TrancheApproved(2, TRANCHE, 10 * DENOMINATION);
        hook.approveTranche(TRANCHE, 10 * DENOMINATION, SERIES_CAP);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.MintAuthorized(3, TRANCHE, 7 * DENOMINATION);
        hook.authorizeMint(TRANCHE, 7 * DENOMINATION);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.EligibilityChanged(4, bri, false, true);
        hook.setEligible(bri, true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.FreezeChanged(5, bri, false, true);
        hook.setFrozen(bri, true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.PauseChanged(6, false, true);
        hook.setPaused(true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.MarketStatusChanged(7, false, true);
        hook.setMarketOpen(true);

        vm.stopPrank();
        assertEq(hook.policyVersion(), 7);
    }

    /// A policy change before initialization would make `policyVersion` non-zero and open activation.
    function test_noPolicyChangesBeforePolicyIsInitialized() public {
        _bindAndRegister();
        vm.startPrank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.approveTranche(TRANCHE, DENOMINATION, SERIES_CAP);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.authorizeMint(TRANCHE, DENOMINATION);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setEligible(bri, true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setFrozen(bri, true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setPaused(true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setMarketOpen(true);
        vm.stopPrank();
        assertEq(hook.policyVersion(), 0);
    }
}
