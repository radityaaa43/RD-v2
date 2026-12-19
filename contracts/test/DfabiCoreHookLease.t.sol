// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Fail-closed around a BI outage (spec §9.6) through the DFABI core hook: every new operation calls the lease guard
/// before its Noto call; callbacks, cancellation and recovery never do.
contract DfabiCoreHookLeaseTest is DfabiCoreHookBase {
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        vm.warp(500_000); // trading time: before the freeze window and the cutoff
        vm.prank(leaseKeeper);
        lease.renew(600); // the spec §6.2 term, so it lapses inside trading time
        _deployTradable(TRANCHE, AWARDED); // minted by each test: a Tranche mints once
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(true));
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _transferCall() internal view returns (bytes memory) {
        return abi.encodeCall(DfabiCoreHook.onTransfer, (bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_TRANSFER)));
    }

    function _lockCall() internal view returns (bytes memory) {
        return abi.encodeCall(
            DfabiCoreHook.onLock, (custodian, LOCK, custodian, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK))
        );
    }

    function _prepareCall(address to) internal view returns (bytes memory) {
        return abi.encodeCall(
            DfabiCoreHook.onPrepareUnlock, (custodian, LOCK, _to(to, DENOMINATION), "", _prepared(NOTO_UPDATE_LOCK))
        );
    }

    function _delegateCall(address delegate) internal view returns (bytes memory) {
        return abi.encodeCall(DfabiCoreHook.onDelegateLock, (custodian, LOCK, delegate, _prepared(NOTO_DELEGATE_LOCK)));
    }

    function test_theLeaseCheckRunsBeforeTheNotoCallOfANewOperation() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, DENOMINATION);
        bytes32[] memory none;
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(address(lease), abi.encodeCall(LeaseGuard.check, (noto, none)));
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _transition(notary, _transferCall());
    }

    function test_onceTheLeaseLapsesEveryNewOperationRevertsItsWholeTransition() public {
        uint256 lapse = lease.validUntil();
        vm.warp(lapse);
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);
        vm.warp(lapse - 600); // back inside the lease: the same Tranche mints, nothing of the reverted mint remained
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, DENOMINATION);
        vm.warp(lapse);
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transition(notary, _transferCall());
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transition(notary, _lockCall());
        assertEq(hook.balanceOf(custodian), AWARDED - DENOMINATION);
        assertEq(hook.balanceOf(bri), DENOMINATION);
    }

    function test_aDelegatedLegIsWatchedByTheBarrierUntilItsCallback() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, DENOMINATION);
        _transition(notary, _lockCall());
        _transition(notary, _prepareCall(bri));
        _transition(notary, _delegateCall(atom));
        assertEq(hook.delegatedLocks().length, 1);

        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        this.transition(notary, _transferCall());

        vm.prank(notary);
        hook.handleDelegateUnlock(atom, LOCK, _to(bri, DENOMINATION), "");
        assertEq(hook.delegatedLocks().length, 0);
        _transition(notary, _transferCall());
        assertEq(hook.balanceOf(bri), DENOMINATION);
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
    }

    function test_callbacksCancellationAndRecoveryNeverDependOnTheLease() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        _transition(notary, _lockCall());
        _transition(notary, _prepareCall(bri));
        vm.warp(lease.validUntil());
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));

        _transition(notary, _prepareCall(custodian));
        _transition(notary, _delegateCall(custodian));
        _transition(
            notary,
            abi.encodeCall(DfabiCoreHook.handleDelegateUnlock, (custodian, LOCK, _to(custodian, DENOMINATION), ""))
        );
        assertEq(hook.balanceOf(custodian), AWARDED);
        assertEq(hook.delegatedLocks().length, 0);
    }
}
