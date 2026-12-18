// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// Amounts here are small constants: their int256 casts never truncate.
// forge-lint: disable-start(unsafe-typecast)

import {Vm} from "forge-std/Test.sol";
import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Mirror correction (spec §9.7, AC-14.3) in the RD core hook: only the recovery identity, only while the instance is in
/// reconciliation or paused, never a Noto call. A failed `handleDelegateUnlock` callback keeps the startup barrier closed
/// for the whole instance (checkpoint 2, settlement item 3); the correction is what reopens it.
contract RdCoreHookMirrorCorrectionTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AMOUNT = 10_000_000_000;
    uint256 constant SEN = 100;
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

    function _transferCall() internal view returns (bytes memory) {
        return abi.encodeCall(RdCoreHook.onTransfer, (bri, bri, mandiri, SEN, "", _prepared(NOTO_TRANSFER)));
    }

    /// Half of Bank BRI's RD locked, prepared to Bank Mandiri and delegated to an atom; the atom then executes on Besu and
    /// the callback fails, which Noto never retries.
    function _executedLegWithFailedCallback() internal {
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
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));
    }

    function _locks(bytes32 id) internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](1);
        ids[0] = id;
    }

    function _credit(address wallet, int256 amount) internal pure returns (TransferLocks.Adjustment[] memory a) {
        a = new TransferLocks.Adjustment[](1);
        a[0] = TransferLocks.Adjustment(wallet, amount);
    }

    function _correction(bytes32[] memory locks, TransferLocks.Adjustment[] memory adjustments)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(RdCoreHook.correctMirror, (locks, adjustments));
    }

    function test_aFailedCallbackHaltsTheInstanceUntilTheRecoveryIdentityCorrectsTheMirror() public {
        _executedLegWithFailedCallback();
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        this.transitionThroughPente(notary, _transferCall());

        // Noto shows Bank Mandiri received the leg: the lock goes, Bank Mandiri's mirrored balance takes it.
        _transition(recovery, _correction(_locks(LOCK), _credit(mandiri, int256(AMOUNT / 2))));

        assertEq(hook.delegatedLocks().length, 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.balanceOf(bri), AMOUNT / 2);
        assertEq(hook.balanceOf(mandiri), AMOUNT / 2);
        assertEq(hook.totalSupply(), AMOUNT);
        _transition(notary, _transferCall()); // the barrier is open again
        assertEq(hook.balanceOf(mandiri), AMOUNT / 2 + SEN);
    }

    function test_onlyTheRecoveryIdentityCorrectsTheMirror() public {
        _executedLegWithFailedCallback();
        address[5] memory others = [notary, policyAdmin, deployer, conversionRegistrar, couponServicer];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            this.transitionThroughPente(others[i], _correction(_locks(LOCK), _credit(mandiri, int256(AMOUNT / 2))));
        }
        assertEq(hook.delegatedLocks().length, 1);
    }

    function test_withoutAnUnappliedUnlockItNeedsTheInstancePaused() public {
        // A stale balance (an earlier callback applied a return Noto never made) and no unapplied unlock: not in
        // reconciliation, so only under a pause.
        TransferLocks.Adjustment[] memory stale = _credit(bri, -int256(SEN));
        vm.expectRevert(RdCoreHook.NotInReconciliationOrPause.selector);
        this.transitionThroughPente(recovery, _correction(new bytes32[](0), stale));

        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setConversionPaused(next, true);
        _transition(recovery, _correction(new bytes32[](0), stale));
        assertEq(hook.balanceOf(bri), AMOUNT - SEN);
        assertEq(hook.totalSupply(), AMOUNT - SEN);

        vm.startPrank(policyAdmin);
        hook.setConversionPaused(next + 1, false);
        hook.setPaused(next + 2, true);
        vm.stopPrank();
        _transition(recovery, _correction(new bytes32[](0), _credit(bri, int256(SEN))));
        assertEq(hook.balanceOf(bri), AMOUNT);
    }

    function test_aLockStillActiveOnNotoIsNeverDropped() public {
        _executedLegWithFailedCallback();
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(true));
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.LockStillActive.selector, LOCK));
        this.transitionThroughPente(recovery, _correction(_locks(LOCK), _credit(mandiri, int256(AMOUNT / 2))));
        assertEq(hook.delegatedLocks().length, 1);
        assertEq(hook.lockedBalanceOf(bri), AMOUNT / 2);
    }

    function test_onlyADelegatedLockIsDropped() public {
        _transition(
            notary, abi.encodeCall(RdCoreHook.onLock, (bri, LOCK, bri, AMOUNT / 2, "", _prepared(NOTO_CREATE_LOCK)))
        );
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));
        vm.expectRevert(TransferLocks.NotDelegated.selector);
        this.transitionThroughPente(recovery, _correction(_locks(LOCK), _credit(bri, int256(AMOUNT / 2))));
    }

    function test_itNeverCallsNotoAndLeavesAnAuditTrail() public {
        _executedLegWithFailedCallback();
        TransferLocks.Adjustment[] memory credit = _credit(mandiri, int256(AMOUNT / 2));
        vm.recordLogs();
        vm.prank(recovery);
        hook.correctMirror(_locks(LOCK), credit);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 external_;
        bool audited;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == IPenteExternalCall.PenteExternalCall.selector) {
                external_++;
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(lease)); // never the Noto
                assertEq(
                    abi.decode(logs[i].data, (bytes)), abi.encodeCall(LeaseGuard.requireUnlocked, (noto, _locks(LOCK)))
                );
            }
            if (logs[i].topics[0] == RdCoreHook.MirrorCorrected.selector) {
                (bytes32[] memory locks, TransferLocks.Adjustment[] memory adjustments) =
                    abi.decode(logs[i].data, (bytes32[], TransferLocks.Adjustment[]));
                assertEq(locks[0], LOCK);
                assertEq(adjustments[0].wallet, mandiri);
                audited = true;
            }
        }
        assertEq(external_, 1);
        assertTrue(audited);
    }

    function test_aCorrectionNeverTakesMoreThanTheMirrorHolds() public {
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setPaused(next, true);
        vm.expectRevert(); // arithmetic underflow
        this.transitionThroughPente(recovery, _correction(new bytes32[](0), _credit(mandiri, -int256(SEN))));
    }

    function test_theRecoveryIdentityNeverReceivesRd() public {
        vm.expectRevert(RdCoreHook.InvalidRecipient.selector);
        this.transitionThroughPente(
            notary, abi.encodeCall(RdCoreHook.onTransfer, (bri, bri, recovery, SEN, "", _prepared(NOTO_TRANSFER)))
        );
    }
}
// forge-lint: disable-end(unsafe-typecast)
