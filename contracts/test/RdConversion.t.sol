// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {COUPON, ISSUANCE, PRINCIPAL, PROCEEDS_SWEEP, REDEMPTION} from "../src/RdKinds.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdServicing} from "../src/RdServicing.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// RD comes into being and ends only against a single-use reference or the bank's own burn-lock (spec §5.2, §5.4, §5.11).
contract RdConversionTest is RdCoreHookBase {
    bytes32 constant KEY = keccak256("conversion reference 1");
    bytes32 constant KEY_2 = keccak256("conversion reference 2");
    bytes32 constant EVENT = keccak256("event 1");
    uint256 constant AMOUNT = 1_000_000 * RP;

    function setUp() public override {
        super.setUp();
        _deployActive();
    }

    function test_theMinterMintsOnceAgainstARegisteredReference() public {
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        _transition(notary, _mintCall(minter, bri, AMOUNT, KEY));
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT);
        assertEq(uint8(hook.conversionReference(KEY).status), uint8(RdCoreHook.ReferenceStatus.USED));

        bytes memory used = _err(RdCoreHook.InvalidReference.selector);
        _refused(notary, _mintCall(minter, bri, AMOUNT, KEY), used);
        vm.prank(conversionRegistrar);
        vm.expectRevert(used);
        hook.voidConversionReference(KEY);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    function testFuzz_aReferenceMintsOnlyForTheMinterItsOwnWalletAndAmount(address sender, address to, uint256 amount)
        public
    {
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        vm.assume(sender != minter && (to != bri || amount != AMOUNT));
        _refused(notary, _mintCall(sender, bri, AMOUNT, KEY), _err(KeyRing.Unauthorized.selector));
        _refused(notary, _mintCall(minter, to, amount, KEY), _err(RdCoreHook.ReferenceMismatch.selector));
    }

    function test_mintDataIsExactlyARegisteredKey() public {
        bytes memory err = _err(RdCoreHook.InvalidReference.selector);
        _refused(notary, _mintCall(minter, bri, AMOUNT, KEY), err);
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        bytes memory longer = abi.encodePacked(KEY, uint8(0));
        _refused(notary, abi.encodeCall(RdCoreHook.onMint, (minter, bri, AMOUNT, longer, _prepared(NOTO_MINT))), err);
    }

    function test_aVoidedReferenceNeverMintsAndOneVoidedFirstIsNeverRegistered() public {
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        vm.startPrank(conversionRegistrar);
        hook.voidConversionReference(KEY);
        hook.voidConversionReference("never registered");
        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        hook.registerConversionReference("never registered", ISSUANCE, bri, AMOUNT, "rtgs", 0);
        vm.stopPrank();
        _refused(notary, _mintCall(minter, bri, AMOUNT, KEY), _err(RdCoreHook.InvalidReference.selector));
    }

    function test_onlyTheConversionRegistrarRegistersAndVoids() public {
        address[4] memory others = [minter, policyAdmin, servicer, notary];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.registerConversionReference(KEY, ISSUANCE, bri, AMOUNT, "rtgs", 0);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.voidConversionReference(KEY);
            vm.stopPrank();
        }
    }

    function _registerRefused(bytes32 kind, address wallet, uint256 amount, bytes32 rtgs, bytes32 eventId, bytes4 err)
        internal
    {
        vm.expectRevert(err);
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(KEY, kind, wallet, amount, rtgs, eventId);
    }

    function test_aReferenceIsCompleteAndOfTheRightShape() public {
        bytes4 err = RdCoreHook.InvalidReference.selector;
        _registerRefused(0, bri, AMOUNT, "rtgs", 0, err);
        _registerRefused(ISSUANCE, address(0), AMOUNT, "rtgs", 0, err);
        _registerRefused(ISSUANCE, minter, AMOUNT, "rtgs", 0, err); // a Signing Identity never holds RD
        _registerRefused(ISSUANCE, bri, 0, "rtgs", 0, err);
        _registerRefused(ISSUANCE, bri, AMOUNT, 0, 0, err);
        _registerRefused(ISSUANCE, bri, AMOUNT + 1, "rtgs", 0, RdCoreHook.NotWholeSen.selector);
        _registerRefused(ISSUANCE, bri, AMOUNT, "rtgs", EVENT, err);
        // A funding always names its event, through this one door.
        _registerRefused(COUPON, treasury, AMOUNT, "rtgs", 0, err);
        _registerRefused(PRINCIPAL, bri, AMOUNT, "rtgs", 0, err);
        _registerRefused(PROCEEDS_SWEEP, treasury, AMOUNT, "rtgs", 0, err); // nothing is confirmed before the burn
        _registerRefused(PROCEEDS_SWEEP, treasury, AMOUNT, 0, EVENT, err);
    }

    function test_theTwoPausesAndTheMarketStopAnIssuance() public {
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        bytes memory mint = _mintCall(minter, bri, AMOUNT, KEY);
        _setConversionPaused(true);
        _refused(notary, mint, _err(RdPolicy.ConversionPaused.selector));
        _setConversionPaused(false);
        _setPaused(true);
        _refused(notary, mint, _err(RdPolicy.TokenPaused.selector));
        _registerRefused(ISSUANCE, bri, AMOUNT, "rtgs", 0, RdCoreHook.TokenPaused.selector);
        _setPaused(false);
        _setMarketOpen(false);
        _refused(notary, mint, _err(RdPolicy.MarketClosed.selector));
        _setMarketOpen(true);
        _transition(notary, mint);
    }

    /// A bank that may not pay with RD receives none.
    function test_anIssuanceNeedsAnEligibleWallet() public {
        _setEligible(bri, false);
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        _refused(
            notary, _mintCall(minter, bri, AMOUNT, KEY), abi.encodeWithSelector(RdPolicy.NotEligible.selector, bri)
        );
    }

    /// One debit of a Giro Account is one mint: a second reference takes the confirmation over only from a voided one.
    function test_aConfirmationFundsOneMint() public {
        bytes32 debit = "debit";
        vm.startPrank(conversionRegistrar);
        hook.registerConversionReference("first", ISSUANCE, bri, AMOUNT, debit, 0);
        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        hook.registerConversionReference("second", ISSUANCE, bri, AMOUNT, debit, 0);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(0, ISSUANCE, bri, AMOUNT, "another debit", 0);
        hook.voidConversionReference("first");
        hook.registerConversionReference("second", ISSUANCE, bri, AMOUNT, debit, 0);
        vm.stopPrank();
        _transition(notary, _mintCall(minter, bri, AMOUNT, "second"));
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        hook.registerConversionReference("third", ISSUANCE, bri, AMOUNT, debit, 0);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    /// What an event is named never lifts the cap.
    function test_aFundingOfAnyKindRespectsTheCirculationCap() public {
        _setLimit(RdPolicy.LimitType.CIRCULATION, 0, AMOUNT);
        _register("funding", REDEMPTION, treasury, 2 * AMOUNT, "event");
        _refused(
            notary,
            _mintCall(minter, treasury, 2 * AMOUNT, "funding"),
            abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.CIRCULATION)
        );
    }

    // ---- RD Redemption ----

    /// The RD in an open burn-lock is as good as gone for the minimum, and back once the lock is.
    function test_burnLocksTogetherRespectTheCirculationMinimum() public {
        _fund(bri, 5 * AMOUNT);
        _fund(mandiri, 5 * AMOUNT);
        _setLimit(RdPolicy.LimitType.CIRCULATION, 5 * AMOUNT, 0);
        bytes memory second = _burnLockCall("second", mandiri, 4 * AMOUNT);
        bytes memory below = abi.encodeWithSelector(RdPolicy.BelowMinimum.selector, RdPolicy.LimitType.CIRCULATION);

        _burnLock(4 * AMOUNT);
        assertEq(hook.pendingBurn(), 4 * AMOUNT);
        _refused(notary, second, below);
        _transition(notary, _settledCall(LOCK, _to(bri, 4 * AMOUNT))); // cancelled
        assertEq(hook.pendingBurn(), 0);

        _transition(notary, _burnLockCall("taken back", bri, 4 * AMOUNT));
        _refused(notary, second, below);
        _transition(notary, _backCall(bri, "taken back", bri, 4 * AMOUNT));
        assertEq(hook.pendingBurn(), 0);

        _transition(notary, _burnLockCall("first", bri, AMOUNT));
        _transition(notary, second);
        _transition(notary, _settledCall("first", new INotoHooks.UnlockRecipient[](0)));
        _transition(notary, _settledCall("second", new INotoHooks.UnlockRecipient[](0)));
        assertEq(hook.totalSupply(), 5 * AMOUNT);
        assertEq(hook.pendingBurn(), 0);
    }

    function _burnLock(uint256 amount) internal {
        _transition(notary, _burnLockCall(LOCK, bri, amount));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, redemptionDelegate));
        _onNoto(LOCK, false);
    }

    function test_aRedemptionBurnsTheLockedRdAndReducesSupply() public {
        _fund(bri, AMOUNT);
        _burnLock(AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT); // supply until the burn
        assertEq(hook.lockedBalanceOf(bri), AMOUNT);
        _setPaused(true); // what is under way ends whatever the policy says
        _transition(notary, _settledCall(LOCK, new INotoHooks.UnlockRecipient[](0)));
        assertEq(hook.totalSupply(), 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
    }

    function test_aCancelledRedemptionReturnsTheRd() public {
        _fund(bri, AMOUNT);
        _burnLock(AMOUNT);
        _refused(notary, _settledCall(LOCK, _to(mandiri, AMOUNT)), _err(TransferLocks.UnexpectedUnlock.selector));
        _transition(notary, _settledCall(LOCK, _to(bri, AMOUNT)));
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    function test_aBurnLockGoesOnlyToTheRedemptionDelegateAndNothingElseDoes() public {
        _fund(bri, AMOUNT);
        _transition(notary, _burnLockCall(LOCK, bri, SEN));
        _refused(notary, _delegateCall(bri, LOCK, atom), _err(CoreHook.InvalidDelegate.selector));
        // Its owner could run the burn itself and keep the giro too.
        _refused(notary, _delegateCall(bri, LOCK, bri), _err(TransferLocks.NotRecovery.selector));
        _refused(notary, _backCall(bri, LOCK, mandiri, SEN), _err(CoreHook.Unsupported.selector));
        _transition(notary, _lockCall("lock 2", bri, mandiri, SEN, _accepted(bri, mandiri, SEN)));
        _refused(notary, _delegateCall(bri, "lock 2", redemptionDelegate), _err(CoreHook.InvalidDelegate.selector));
        // Taken back, it is a burn-lock no more.
        _transition(notary, _backCall(bri, LOCK, bri, SEN));
        _refused(notary, _delegateCall(bri, LOCK, redemptionDelegate), _err(CoreHook.InvalidDelegate.selector));
        _transition(notary, _delegateCall(bri, LOCK, bri));
    }

    function test_aBurnLockIsTheOwnersInWholeSenWhileConversionsRun() public {
        _fund(bri, AMOUNT);
        _refused(
            notary,
            abi.encodeCall(RdCoreHook.onCreateBurnLock, (mandiri, LOCK, bri, SEN, "", _prepared(NOTO_CREATE_LOCK))),
            _err(KeyRing.Unauthorized.selector)
        );
        _refused(notary, _burnLockCall(LOCK, bri, SEN + 1), _err(RdCoreHook.NotWholeSen.selector));
        _refused(notary, _burnLockCall(LOCK, bri, 0), _err(RdCoreHook.NotWholeSen.selector));
        bytes memory burnLock = _burnLockCall(LOCK, bri, SEN);
        _setConversionPaused(true);
        _refused(notary, burnLock, _err(RdPolicy.ConversionPaused.selector));
        _setConversionPaused(false);
        _setMarketOpen(false);
        _refused(notary, burnLock, _err(RdPolicy.MarketClosed.selector));
        _setMarketOpen(true);
        _setFrozen(bri, true);
        _refused(notary, burnLock, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, bri));
        _setFrozen(bri, false);
        _setEligible(bri, false); // it may still turn its RD back into giro
        _transition(notary, burnLock);
    }

    // ---- Proceeds sweep ----

    function _registerSweep(uint256 amount) internal {
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(KEY, PROCEEDS_SWEEP, treasury, amount, 0, 0);
    }

    function test_theTreasuryBurnsTheSweptProceedsOnceAndNeverAnEventsFunding() public {
        _fund(bri, AMOUNT);
        _lockAndDelegate(LOCK, bri, treasury, AMOUNT, _accepted(bri, treasury, AMOUNT));
        _settle(LOCK, treasury, AMOUNT);
        _register("funding", COUPON, treasury, AMOUNT, EVENT);
        _transition(notary, _mintCall(minter, treasury, AMOUNT, "funding"));

        _registerSweep(AMOUNT);
        bytes memory sweep = _burnCall(treasury, treasury, AMOUNT, abi.encode(KEY));
        _setConversionPaused(true);
        _refused(notary, sweep, _err(RdPolicy.ConversionPaused.selector));
        _setConversionPaused(false);
        _setMarketOpen(false); // the issuer's money does not wait for trading hours
        _transition(notary, sweep);
        assertEq(hook.balanceOf(treasury), AMOUNT);
        assertEq(hook.totalSupply(), AMOUNT);
        _refused(notary, sweep, _err(RdCoreHook.InvalidReference.selector));

        vm.prank(conversionRegistrar);
        hook.registerConversionReference(KEY_2, PROCEEDS_SWEEP, treasury, SEN, 0, 0);
        _refused(notary, _burnCall(treasury, treasury, SEN, abi.encode(KEY_2)), _err(RdCoreHook.ReservedFunds.selector));
    }

    function test_aBurnMatchesItsSweepAndAMintNeverUsesOne() public {
        _fund(bri, AMOUNT);
        _registerSweep(AMOUNT);
        bytes memory err = _err(RdCoreHook.ReferenceMismatch.selector);
        _refused(notary, _burnCall(treasury, treasury, AMOUNT - SEN, abi.encode(KEY)), err);
        _refused(notary, _burnCall(bri, bri, AMOUNT, abi.encode(KEY)), err);
        _refused(notary, _mintCall(minter, treasury, AMOUNT, KEY), err);
        _register(KEY_2, ISSUANCE, bri, AMOUNT, 0);
        _refused(notary, _burnCall(bri, bri, AMOUNT, abi.encode(KEY_2)), err);
        _refused(notary, _burnCall(bri, bri, AMOUNT, ""), _err(RdCoreHook.InvalidReference.selector));
    }

    function test_aRefusedNotoCallLeavesTheReferenceOpen() public {
        _register(KEY, ISSUANCE, bri, AMOUNT, 0);
        vm.warp(block.timestamp + 601); // the lease lapsed: Besu refuses the whole transition
        vm.expectRevert();
        this.transitionThroughPente(address(hook), notary, _mintCall(minter, bri, AMOUNT, KEY));
        assertEq(uint8(hook.conversionReference(KEY).status), uint8(RdCoreHook.ReferenceStatus.REGISTERED));
    }
}
