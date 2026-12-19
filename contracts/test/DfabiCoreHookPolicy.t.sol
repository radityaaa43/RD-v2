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
        hook.approveTranche(_v(), TRANCHE, 10 * DENOMINATION, SERIES_CAP);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.MintAuthorized(3, TRANCHE, 7 * DENOMINATION);
        hook.authorizeMint(_v(), TRANCHE, 7 * DENOMINATION);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.EligibilityChanged(4, bri, false, true);
        hook.setEligible(_v(), bri, true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.FreezeChanged(5, bri, false, true);
        hook.setFrozen(_v(), bri, true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.PauseChanged(6, false, true);
        hook.setPaused(_v(), true);

        vm.expectEmit(address(hook));
        emit DfabiCoreHook.MarketStatusChanged(7, false, true);
        hook.setMarketOpen(_v(), true);

        vm.stopPrank();
        assertEq(hook.policyVersion(), 7);
    }

    /// A policy change before initialization would make `policyVersion` non-zero and open activation.
    function test_noPolicyChangesBeforePolicyIsInitialized() public {
        _bindAndRegister();
        vm.startPrank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.approveTranche(_v(), TRANCHE, DENOMINATION, SERIES_CAP);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.authorizeMint(_v(), TRANCHE, DENOMINATION);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setEligible(_v(), bri, true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setFrozen(_v(), bri, true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setPaused(_v(), true);
        vm.expectRevert(DfabiCoreHook.PolicyNotInitialized.selector);
        hook.setMarketOpen(_v(), true);
        vm.stopPrank();
        assertEq(hook.policyVersion(), 0);
    }

    /// Final review (open-gaps "DFABI stale-version rule", final-standards J1): like the RD core hook, a change names
    /// exactly the next `policyVersion`, so two changes made from the same version never both apply, and each is in the
    /// `PolicyChanged` audit trail with the exact call that made it (spec §6.2, AC-13.1).
    function test_aPolicyChangeNamesExactlyTheNextVersionAndIsAudited() public {
        _deployActive();
        vm.startPrank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.StalePolicyVersion.selector);
        hook.setPaused(1, true);
        vm.expectRevert(DfabiCoreHook.StalePolicyVersion.selector);
        hook.setPaused(3, true);
        vm.expectEmit(address(hook));
        emit DfabiCoreHook.PolicyChanged(2, abi.encodeCall(DfabiCoreHook.setPaused, (2, true)));
        hook.setPaused(2, true);
        vm.expectRevert(DfabiCoreHook.StalePolicyVersion.selector);
        hook.setPaused(2, false);
        vm.stopPrank();
        assertEq(hook.policyVersion(), 2);
        assertTrue(hook.paused());
    }
}
