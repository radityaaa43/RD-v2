// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Fail-closed around a BI outage (spec §9.6) through the RD core hook: every new operation calls the lease guard before
/// its Noto call; callbacks, cancellation and recovery never do.
contract RdCoreHookLeaseTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    bytes32 constant REF2 = keccak256("conversion reference 2");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AMOUNT = 10_000_000_000;
    uint256 constant SEN = 100; // one whole sen at ledger scale 4
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _register(REF, bri, AMOUNT);
        _transition(
            notary, abi.encodeCall(RdCoreHook.onMint, (minter, bri, AMOUNT, abi.encode(REF), _prepared(NOTO_MINT)))
        );
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(true));
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _transferCall(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(RdCoreHook.onTransfer, (bri, bri, mandiri, amount, "", _prepared(NOTO_TRANSFER)));
    }

    /// A lock of half the holding, prepared to Bank Mandiri and delegated to an atom.
    function _delegatedLeg() internal {
        _transition(
            notary, abi.encodeCall(RdCoreHook.onLock, (bri, LOCK, bri, AMOUNT / 2, "", _prepared(NOTO_CREATE_LOCK)))
        );
        _transition(
            notary,
            abi.encodeCall(
                RdCoreHook.onPrepareUnlock, (bri, LOCK, _to(mandiri, AMOUNT / 2), "", _prepared(NOTO_UPDATE_LOCK))
            )
        );
        _transition(notary, abi.encodeCall(RdCoreHook.onDelegateLock, (bri, LOCK, atom, _prepared(NOTO_DELEGATE_LOCK))));
    }

    function test_theLeaseCheckRunsBeforeTheNotoCallOfANewOperation() public {
        bytes32[] memory none;
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(address(lease), abi.encodeCall(LeaseGuard.check, (noto, none)));
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _transition(notary, _transferCall(SEN));
    }

    function test_onceTheLeaseLapsesEveryNewOperationRevertsItsWholeTransition() public {
        vm.warp(lease.validUntil());
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transitionThroughPente(notary, _transferCall(SEN));
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transitionThroughPente(
            notary, abi.encodeCall(RdCoreHook.onLock, (bri, LOCK, bri, SEN, "", _prepared(NOTO_CREATE_LOCK)))
        );
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transitionThroughPente(
            notary, abi.encodeCall(RdCoreHook.onCreateBurnLock, (bri, LOCK, bri, SEN, "", _prepared(NOTO_CREATE_LOCK)))
        );
        _register(REF2, bri, SEN);
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transitionThroughPente(
            notary, abi.encodeCall(RdCoreHook.onMint, (minter, bri, SEN, abi.encode(REF2), _prepared(NOTO_MINT)))
        );
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.balanceOf(mandiri), 0);
    }

    function test_aDelegatedLegIsWatchedByTheBarrierUntilItsCallback() public {
        _delegatedLeg();
        assertEq(hook.delegatedLocks().length, 1);
        assertEq(hook.delegatedLocks()[0], LOCK);

        // The atom executed on Besu while BI was down: the lease is still valid, the callback is not applied yet.
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        this.transitionThroughPente(notary, _transferCall(SEN));

        vm.prank(notary);
        hook.handleDelegateUnlock(atom, LOCK, _to(mandiri, AMOUNT / 2), "");
        assertEq(hook.delegatedLocks().length, 0);
        _transition(notary, _transferCall(SEN));
        assertEq(hook.balanceOf(mandiri), AMOUNT / 2 + SEN);
    }

    function test_callbacksCancellationAndRecoveryNeverDependOnTheLease() public {
        _transition(
            notary, abi.encodeCall(RdCoreHook.onLock, (bri, LOCK, bri, AMOUNT / 2, "", _prepared(NOTO_CREATE_LOCK)))
        );
        _transition(
            notary,
            abi.encodeCall(
                RdCoreHook.onPrepareUnlock, (bri, LOCK, _to(mandiri, AMOUNT / 2), "", _prepared(NOTO_UPDATE_LOCK))
            )
        );
        vm.warp(lease.validUntil());
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));

        _transition(
            notary,
            abi.encodeCall(
                RdCoreHook.onPrepareUnlock, (bri, LOCK, _to(bri, AMOUNT / 2), "", _prepared(NOTO_UPDATE_LOCK))
            )
        );
        _transition(notary, abi.encodeCall(RdCoreHook.onDelegateLock, (bri, LOCK, bri, _prepared(NOTO_DELEGATE_LOCK))));
        _transition(notary, abi.encodeCall(RdCoreHook.handleDelegateUnlock, (bri, LOCK, _to(bri, AMOUNT / 2), "")));
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.delegatedLocks().length, 0);
    }
}
