// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// The RD leg's transfer-lock lifecycle through the hook (spec §5.0): lock, prepareUnlock, delegateLock, then the
/// `handleDelegateUnlock` callback once the delegate spent or cancelled the lock on Besu.
contract RdCoreHookLockTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AMOUNT = 10_000_000_000;
    address treasury = makeAddr("bi.rd.treasury");
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _makeEligible(treasury);
        _register(REF, bri, AMOUNT);
        _mint(minter, bri, AMOUNT, REF);
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _lock(address sender, address from, uint256 amount) internal {
        vm.prank(notary);
        hook.onLock(sender, LOCK, from, amount, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _prepare(address sender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.onPrepareUnlock(sender, LOCK, recipients, "", _prepared(NOTO_UPDATE_LOCK));
    }

    function _delegate(address sender, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(sender, LOCK, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(address spender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, LOCK, recipients, "");
    }

    function test_aLockedLegPreparedAndDelegatedIsSpentToItsPreparedRecipient() public {
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_CREATE_LOCK).encodedCall);
        _lock(bri, bri, AMOUNT);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(hook.lockedBalanceOf(bri), AMOUNT);

        _prepare(bri, _to(treasury, AMOUNT));
        _delegate(bri, atom);
        _unlocked(atom, _to(treasury, AMOUNT));

        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.balanceOf(treasury), AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT);
        assertEq(hook.lockOf(LOCK).owner, address(0));
    }

    /// A DvP RD leg obeys RD eligibility (#82, #93): only an eligible Wallet locks or prepares a spend, and only to eligible
    /// recipients. The return to the owner is recovery and never checked (AC-13.3).
    function test_onlyEligibleWalletsLockAndReceiveAPreparedSpend() public {
        address stranger = makeAddr("stranger");
        _makeIneligible(bri);
        vm.expectRevert(RdCoreHook.NotEligible.selector);
        _lock(bri, bri, AMOUNT);

        _makeEligible(bri);
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(RdCoreHook.NotEligible.selector);
        _prepare(bri, _to(stranger, AMOUNT));

        _makeIneligible(bri);
        vm.expectRevert(RdCoreHook.NotEligible.selector);
        _prepare(bri, _to(treasury, AMOUNT));
        _prepare(bri, _to(bri, AMOUNT));
    }

    function _makeIneligible(address wallet) internal {
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setEligible(next, wallet, false);
    }

    function test_aCancelledLockReturnsToItsOwner() public {
        _lock(bri, bri, AMOUNT);
        _prepare(bri, _to(treasury, AMOUNT));
        _delegate(bri, atom);
        _unlocked(atom, _to(bri, AMOUNT));

        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.balanceOf(treasury), 0);
    }

    /// T16-A-U at S2: a prepared, undelegated lock is recovered by its owner: prepared back to itself, delegated to
    /// itself, then cancelled (spec §9.4).
    function test_theOwnerRecoversAPreparedUndelegatedLock() public {
        _lock(bri, bri, AMOUNT);
        _prepare(bri, _to(treasury, AMOUNT));
        _prepare(bri, _to(bri, AMOUNT));
        _delegate(bri, bri);
        _unlocked(bri, _to(bri, AMOUNT));

        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.lockedBalanceOf(bri), 0);
    }

    function test_onlyTheOwnerLocksPreparesAndDelegates() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        _lock(mandiri, bri, AMOUNT);
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _prepare(mandiri, _to(mandiri, AMOUNT));
        _prepare(bri, _to(treasury, AMOUNT));
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _delegate(mandiri, mandiri);
    }

    /// Checkpoint 2 (rd C4): the owner takes its lock back only as a recovery. Delegated to itself while the spend is
    /// still prepared to someone else, it could spend the lock itself, outside the atom.
    function test_theOwnerDelegatesToItselfOnlyALockPreparedBackToIt() public {
        _lock(bri, bri, AMOUNT);
        _prepare(bri, _to(treasury, AMOUNT));
        vm.expectRevert(TransferLocks.NotRecovery.selector);
        _delegate(bri, bri);
    }

    /// Checkpoint 2 (settlement #3): a self-delegated lock handed on outside the hook can only return to its owner; that
    /// return settles the mirror whoever ran it, so no callback is forced to fail and hold the startup barrier closed.
    function test_aReturnRunByAnyoneTheDelegateHandedTheLockToSettlesTheMirror() public {
        _lock(bri, bri, AMOUNT);
        _prepare(bri, _to(bri, AMOUNT));
        _delegate(bri, bri);
        _unlocked(makeAddr("handed on outside the hook"), _to(bri, AMOUNT));
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.delegatedLocks().length, 0);
    }

    function test_aLockNeverExceedsTheHolding() public {
        vm.expectRevert();
        _lock(bri, bri, AMOUNT + 1);
    }

    function test_thePreparedUnlockMovesExactlyTheLockedAmount() public {
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(TransferLocks.AmountMismatch.selector);
        _prepare(bri, _to(treasury, AMOUNT - 100));
    }

    function test_aPreparedUnlockNeverPaysASigningIdentity() public {
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(RdCoreHook.InvalidRecipient.selector);
        _prepare(bri, _to(minter, AMOUNT));
    }

    function test_aLockIsDelegatedOnlyOncePrepared() public {
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(TransferLocks.NotPrepared.selector);
        _delegate(bri, atom);
    }

    /// Spec §4.7 rule 7: the callback is validated against the recorded lock and its outcome.
    function test_anUnlockThatIsNeitherThePreparedSpendNorTheReturnIsRefused() public {
        _lock(bri, bri, AMOUNT);
        _prepare(bri, _to(treasury, AMOUNT));
        _delegate(bri, atom);

        vm.expectRevert(TransferLocks.UnexpectedUnlock.selector);
        _unlocked(atom, _to(mandiri, AMOUNT));
        vm.expectRevert(TransferLocks.UnknownLock.selector);
        vm.prank(notary);
        hook.handleDelegateUnlock(atom, keccak256("other"), _to(treasury, AMOUNT), "");
    }

    function test_onlyTheExpectedNotoLockCallIsPassedOn() public {
        vm.expectRevert(RdCoreHook.WrongNotoCall.selector);
        vm.prank(notary);
        hook.onLock(bri, LOCK, bri, AMOUNT, "", _prepared(NOTO_TRANSFER));
    }

    function test_onlyTheNotaryReportsAnUnlock() public {
        _lock(bri, bri, AMOUNT);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        vm.prank(atom);
        hook.handleDelegateUnlock(atom, LOCK, _to(bri, AMOUNT), "");
    }
}
