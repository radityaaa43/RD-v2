// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// RD Redemption through the hook (spec §5.4, FR-05, AC-05.1, T13-A at S2): the bank burn-locks its own RD with the burn
/// prepared, delegates the lock to `bi.rd.redemption` only, and the delegate's spend burns it; `handleDelegateUnlock`
/// reduces the mirror's balance and supply. A cancel returns the RD to the bank.
contract RdCoreHookRedemptionTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    bytes32 constant LOCK = keccak256("burn lock 1");
    uint256 constant AMOUNT = 10_000_000_000; // Rp1,000,000 at ledger scale 4
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _register(REF, bri, AMOUNT);
        _mint(minter, bri, AMOUNT, REF);
    }

    function _none() internal pure returns (INotoHooks.UnlockRecipient[] memory) {
        return new INotoHooks.UnlockRecipient[](0);
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _burnLock(address sender, address from, uint256 amount) internal {
        vm.prank(notary);
        hook.onCreateBurnLock(sender, LOCK, from, amount, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _delegate(address sender, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(sender, LOCK, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(address spender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, LOCK, recipients, "");
    }

    /// T13-A at S2: a delegated burn settles, the callback names the matching lock and outcome, and the mirror drops.
    function test_aBurnLockDelegatedToTheRedemptionDelegateBurnsAndReducesBalanceAndSupply() public {
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_CREATE_LOCK).encodedCall);
        _burnLock(bri, bri, AMOUNT);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(hook.lockedBalanceOf(bri), AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT, "a locked burn is still supply");

        _delegate(bri, redemptionDelegate);
        _unlocked(redemptionDelegate, _none());

        assertEq(hook.balanceOf(bri), 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.totalSupply(), 0);
        assertEq(hook.lockOf(LOCK).owner, address(0));
    }

    function test_theRedemptionDelegateCancelsBeforeTheBurnAndTheRdReturnsToTheBank() public {
        _burnLock(bri, bri, AMOUNT);
        _delegate(bri, redemptionDelegate);
        _unlocked(redemptionDelegate, _to(bri, AMOUNT));

        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    /// AC-05.1: `bi.rd.redemption` is the only delegate of a burn-lock. Checkpoint 2 (rd C4): never its owner while the
    /// burn is the prepared spend, or the bank burns its own RD outside Redemption; it takes the lock back by preparing
    /// it back to itself first (spec §9.4).
    function test_aBurnLockIsDelegableOnlyToTheRedemptionDelegate() public {
        _burnLock(bri, bri, AMOUNT);
        vm.expectRevert(RdCoreHook.InvalidDelegate.selector);
        _delegate(bri, atom);
        vm.expectRevert(RdCoreHook.InvalidDelegate.selector);
        _delegate(bri, minter);
        vm.expectRevert(TransferLocks.NotRecovery.selector);
        _delegate(bri, bri);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    /// The redemption delegate never takes a transfer lock: it only ever burns.
    function test_aTransferLockIsNeverDelegatedToTheRedemptionDelegate() public {
        vm.prank(notary);
        hook.onLock(bri, LOCK, bri, AMOUNT, "", _prepared(NOTO_CREATE_LOCK));
        vm.prank(notary);
        hook.onPrepareUnlock(bri, LOCK, _to(mandiri, AMOUNT), "", _prepared(NOTO_UPDATE_LOCK));
        vm.expectRevert(RdCoreHook.InvalidDelegate.selector);
        _delegate(bri, redemptionDelegate);
    }

    /// A burn-lock is never turned into a payment to someone else; preparing it back to its owner is a recovery.
    function test_aBurnLockIsPreparedAgainOnlyBackToItsOwner() public {
        _burnLock(bri, bri, AMOUNT);
        vm.expectRevert(RdCoreHook.InvalidDelegate.selector);
        vm.prank(notary);
        hook.onPrepareUnlock(bri, LOCK, _to(mandiri, AMOUNT), "", _prepared(NOTO_UPDATE_LOCK));

        vm.prank(notary);
        hook.onPrepareUnlock(bri, LOCK, _to(bri, AMOUNT), "", _prepared(NOTO_UPDATE_LOCK));
        _delegate(bri, bri);
        _unlocked(bri, _to(bri, AMOUNT));
        assertEq(hook.balanceOf(bri), AMOUNT);
    }

    /// `from` matches the sender and the RD owner (spec §5.4 step 2); never more than the unlocked balance.
    function test_onlyTheOwnerBurnLocksItsOwnRd() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        _burnLock(mandiri, bri, AMOUNT);
        vm.expectRevert();
        _burnLock(bri, bri, AMOUNT + 100);
        _burnLock(bri, bri, AMOUNT);
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _delegate(mandiri, redemptionDelegate);
    }

    /// A burn reported with recipients is not the prepared burn.
    function test_onlyThePreparedBurnOrTheReturnSettlesABurnLock() public {
        _burnLock(bri, bri, AMOUNT);
        _delegate(bri, redemptionDelegate);
        vm.expectRevert(TransferLocks.UnexpectedUnlock.selector);
        _unlocked(redemptionDelegate, _to(mandiri, AMOUNT));
    }

    /// Spec §4.3: the conversion pause blocks a new RD Redemption.
    function test_theConversionPauseBlocksTheBurnLock() public {
        uint256 pauseVersion = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setConversionPaused(pauseVersion, true);
        vm.expectRevert(RdCoreHook.ConversionPaused.selector);
        _burnLock(bri, bri, AMOUNT);
    }

    /// Recovery never depends on policy (spec §6.4): a delegated burn-lock is cancelled or burned while paused.
    function test_aDelegatedBurnLockSettlesWhilePaused() public {
        _burnLock(bri, bri, AMOUNT);
        _delegate(bri, redemptionDelegate);
        uint256 pauseVersion = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setConversionPaused(pauseVersion, true);
        uint256 v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setPaused(v, true);
        _unlocked(redemptionDelegate, _none());
        assertEq(hook.totalSupply(), 0);
    }

    function test_theTokenPauseMarketCloseAndAFreezeBlockTheBurnLock() public {
        uint256 v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setFrozen(v, bri, true);
        vm.expectRevert(RdCoreHook.WalletFrozen.selector);
        _burnLock(bri, bri, AMOUNT);
        v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setFrozen(v, bri, false);
        v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setPaused(v, true);
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        _burnLock(bri, bri, AMOUNT);
    }

    /// Whole-sen business precision (spec §2.7): a burn-lock of a fraction of a sen is refused.
    function test_aBurnLockThatIsNotWholeSenIsRefused() public {
        vm.expectRevert(RdCoreHook.NotWholeSen.selector);
        _burnLock(bri, bri, AMOUNT - 1);
    }

    function test_theRedemptionLimitRefusesALargerBurnLock() public {
        uint256 v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setLimits(v, RdCoreHook.Limits(RP_10_TRILIUN, 0, AMOUNT - 100, 0, 0, 0));
        vm.expectRevert(RdCoreHook.RedemptionLimitExceeded.selector);
        _burnLock(bri, bri, AMOUNT);
        vm.prank(notary);
        hook.onCreateBurnLock(bri, keccak256("smaller"), bri, AMOUNT - 100, "", _prepared(NOTO_CREATE_LOCK));
    }

    function test_theMinimumBalanceRefusesABurnLockBelowIt() public {
        uint256 v = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setLimits(v, RdCoreHook.Limits(RP_10_TRILIUN, 0, 0, 0, 0, 100));
        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        _burnLock(bri, bri, AMOUNT);
        vm.prank(notary);
        hook.onCreateBurnLock(bri, keccak256("keeps the minimum"), bri, AMOUNT - 100, "", _prepared(NOTO_CREATE_LOCK));
    }

    function test_onlyTheNotoCreateLockCallIsPassedOn() public {
        vm.expectRevert(RdCoreHook.WrongNotoCall.selector);
        vm.prank(notary);
        hook.onCreateBurnLock(bri, LOCK, bri, AMOUNT, "", _prepared(NOTO_TRANSFER));
    }

    /// The redemption delegate is a Signing Identity: it never holds RD.
    function test_theRedemptionDelegateNeverReceivesRd() public {
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.InvalidRecipient.selector);
        hook.onTransfer(bri, bri, redemptionDelegate, AMOUNT, "", _prepared(NOTO_TRANSFER));
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(
            keccak256("to delegate"), RdCoreHook.ConversionType.ISSUANCE, redemptionDelegate, AMOUNT, keccak256("rtgs")
        );
    }
}
