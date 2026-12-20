// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

/// The lease guard at S2 (spec §9.6): the lease BI's backend renews, and the startup barrier, which a delegated lock
/// spent or cancelled on Besu sets by itself while BI's node is down.
contract LeaseGuardTest is RegistryFixture {
    address noto = makeAddr("rd noto");
    bytes32 constant OPEN = keccak256("open lock");
    bytes32 constant SPENT = keccak256("spent lock");

    LeaseGuard lease;

    function setUp() public {
        vm.warp(1_000_000);
        lease = new LeaseGuard(_newRegistry());
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (OPEN)), abi.encode(true));
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (SPENT)), abi.encode(false));
    }

    function _locks(bytes32 a) internal pure returns (bytes32[] memory l) {
        l = new bytes32[](1);
        l[0] = a;
    }

    function test_aNewGuardHasNoLease() public {
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        lease.check(noto, new bytes32[](0));
    }

    function test_onlyTheKeeperRenews() public {
        vm.expectRevert(LeaseGuard.Unauthorized.selector);
        lease.renew(600);
    }

    function test_aRenewedLeaseHoldsUntilItLapses() public {
        vm.prank(leaseKeeper);
        vm.expectEmit(address(lease));
        emit LeaseGuard.LeaseRenewed(1_000_600);
        lease.renew(600);
        assertEq(lease.validUntil(), 1_000_600);

        vm.warp(1_000_599);
        lease.check(noto, _locks(OPEN));
        vm.warp(1_000_600);
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        lease.check(noto, _locks(OPEN));
    }

    function test_aRenewalCountsFromNow() public {
        vm.prank(leaseKeeper);
        lease.renew(600);
        vm.warp(1_000_300);
        vm.prank(leaseKeeper);
        lease.renew(60);
        assertEq(lease.validUntil(), 1_000_360);
    }

    function test_aZeroTermIsRefused() public {
        vm.prank(leaseKeeper);
        vm.expectRevert(LeaseGuard.InvalidTerm.selector);
        lease.renew(0);
    }

    /// T26-A: a valid lease does not open the barrier while the mirror holds a lock Besu already settled.
    function test_theBarrierHoldsWhileAMirroredDelegatedLockIsSettledOnBesuEvenWithAValidLease() public {
        vm.prank(leaseKeeper);
        lease.renew(600);
        bytes32[] memory both = new bytes32[](2);
        (both[0], both[1]) = (OPEN, SPENT);
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, SPENT));
        lease.check(noto, both);
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, SPENT));
        lease.barrier(noto, both);
        lease.barrier(noto, _locks(OPEN));
    }

    function test_theRegistryIsRequired() public {
        vm.expectRevert(LeaseGuard.InvalidConfiguration.selector);
        new LeaseGuard(AssetRegistry(address(0)));
    }

    /// Mirror correction (spec §9.7) drops only a lock Noto has already ended, and needs no lease: BI corrects a mirror
    /// while new operations are held.
    function test_requireUnlockedPassesOnlyForLocksNotoHasEnded() public view {
        lease.requireUnlocked(noto, _locks(SPENT));
    }

    function test_requireUnlockedRefusesALockStillActive() public {
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.LockStillActive.selector, OPEN));
        lease.requireUnlocked(noto, _locks(OPEN));
    }
}
