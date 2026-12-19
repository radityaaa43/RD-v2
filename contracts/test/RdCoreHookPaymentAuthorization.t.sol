// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// The Redemption atom's RD leg (spec §5.10, FR-11, T21 and T22 at S2): the Treasury Wallet's lock pays out only under a
/// `REDEMPTION` payment authorization. Preparing the lock reserves it (`AUTHORIZED → RESERVED`); the
/// `handleDelegateUnlock` callback consumes it when the atom spent the lock, or releases it when the lock came back.
contract RdCoreHookPaymentAuthorizationTest is RdCoreHookBase {
    bytes32 constant FUNDING = keccak256("redemption funding");
    bytes32 constant EVENT = keccak256("redemption event");
    bytes32 constant AUTH = keccak256("redemption entitlement bri");
    bytes32 constant LOCK = keccak256("treasury lock 1");
    bytes32 constant LOCK_2 = keccak256("treasury lock 2");
    uint256 constant AMOUNT = 10_000_000_000; // Rp1,000,000 at ledger scale 4
    address atom = makeAddr("atom");
    address atom2 = makeAddr("atom 2");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _makeEligible(treasury);
        // Redemption funding: one mint to the Treasury Wallet for the whole event, reserved for it.
        _registerFunding(FUNDING, EVENT, 2 * AMOUNT);
        _mint(minter, treasury, 2 * AMOUNT, FUNDING);
    }

    function _registerFunding(bytes32 key, bytes32 eventId, uint256 amount) internal {
        vm.prank(conversionRegistrar);
        hook.registerRedemptionFundingReference(key, eventId, amount, keccak256(abi.encode("rtgs", key)));
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _authorize(bytes32 id, RdCoreHook.PaymentType paymentType, address beneficiary, uint256 amount) internal {
        vm.prank(policyAdmin);
        hook.registerPaymentAuthorization(id, paymentType, EVENT, beneficiary, amount);
    }

    function _lock(bytes32 lockId) internal {
        vm.prank(notary);
        hook.onLock(treasury, lockId, treasury, AMOUNT, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _prepare(bytes32 lockId, INotoHooks.UnlockRecipient[] memory recipients, bytes memory data) internal {
        vm.prank(notary);
        hook.onPrepareUnlock(treasury, lockId, recipients, data, _prepared(NOTO_UPDATE_LOCK));
    }

    function _delegate(bytes32 lockId, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(treasury, lockId, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(bytes32 lockId, address spender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, lockId, recipients, "");
    }

    function _status(bytes32 id) internal view returns (RdCoreHook.AuthorizationStatus) {
        return hook.paymentAuthorization(id).status;
    }

    /// A reserved leg: the Treasury lock prepared to Bank BRI under the authorization, delegated to `atom_`.
    function _reservedLeg(bytes32 lockId, address atom_) internal {
        _lock(lockId);
        _prepare(lockId, _to(bri, AMOUNT), abi.encode(AUTH));
        _delegate(lockId, atom_);
    }

    function test_onlyThePolicyAdministratorRegistersAnAuthorizationAndEachIdOnce() public {
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        vm.prank(conversionRegistrar);
        hook.registerPaymentAuthorization(AUTH, RdCoreHook.PaymentType.REDEMPTION, EVENT, bri, AMOUNT);

        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        RdCoreHook.PaymentAuthorization memory a = hook.paymentAuthorization(AUTH);
        assertEq(uint8(a.status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
        assertEq(a.beneficiary, bri);
        assertEq(a.amount, AMOUNT);
        assertEq(a.eventId, EVENT);

        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, mandiri, AMOUNT);
        // Never to a Signing Identity or the Treasury Wallet itself, never in fractions of a sen.
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _authorize(keccak256("x"), RdCoreHook.PaymentType.REDEMPTION, redemptionDelegate, AMOUNT);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _authorize(keccak256("y"), RdCoreHook.PaymentType.REDEMPTION, treasury, AMOUNT);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _authorize(keccak256("z"), RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT + 1);
        // A coupon is authorized only against its funded event, by `bi.coupon.servicer` (#100).
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _authorize(keccak256("coupon entitlement"), RdCoreHook.PaymentType.COUPON, bri, AMOUNT);
    }

    /// T21 at S2: AUTHORIZED → RESERVED by the lock, → CONSUMED by the callback of the atom's spend.
    function test_theAtomsSpendConsumesTheAuthorizationTheTreasuryLockReserved() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RESERVED));
        assertEq(hook.paymentAuthorization(AUTH).lockId, LOCK);

        _unlocked(LOCK, atom, _to(bri, AMOUNT));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.balanceOf(treasury), AMOUNT, "the rest of the event's funds stay in the Treasury");
        assertEq(hook.totalSupply(), 2 * AMOUNT, "a Redemption payment moves RD; it mints and burns nothing");

        // Consumed is final: no new lock may reserve it.
        _lock(LOCK_2);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK_2, _to(bri, AMOUNT), abi.encode(AUTH));
    }

    /// T22 at S2: a cancelled atom returns the lock; the callback releases the authorization, which then serves a new attempt.
    function test_aReturnedLockReleasesTheAuthorizationForANewAttempt() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        _unlocked(LOCK, atom, _to(treasury, AMOUNT));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RELEASED));
        assertEq(hook.paymentAuthorization(AUTH).lockId, bytes32(0));
        assertEq(hook.balanceOf(treasury), 2 * AMOUNT);

        _reservedLeg(LOCK_2, atom2);
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RESERVED));
        _unlocked(LOCK_2, atom2, _to(bri, AMOUNT));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
    }

    /// T22: a RESERVED authorization is never reserved again, so an atom final whose callback has not landed yet can
    /// never pay twice: the authorization stays RESERVED until its own lock's callback.
    function test_aReservedAuthorizationIsNeverReservedAgain() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        _lock(LOCK_2);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK_2, _to(bri, AMOUNT), abi.encode(AUTH));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RESERVED));
        assertEq(hook.paymentAuthorization(AUTH).lockId, LOCK);
    }

    /// Ordinary Treasury locks cannot bypass the authorization: without one, or against its beneficiary or amount, or
    /// under a `COUPON` authorization (paid by transfer, never by a lock), the prepared spend is refused.
    function test_aTreasuryLockPaysOutOnlyUnderAMatchingRedemptionAuthorization() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _lock(LOCK);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK, _to(bri, AMOUNT), "");
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK, _to(bri, AMOUNT), abi.encode(keccak256("unregistered")));
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK, _to(mandiri, AMOUNT), abi.encode(AUTH));
        // A lock of the event's whole funds cannot pay one beneficiary a partial amount and keep the rest.
        INotoHooks.UnlockRecipient[] memory split = new INotoHooks.UnlockRecipient[](2);
        split[0] = INotoHooks.UnlockRecipient(bri, AMOUNT / 2);
        split[1] = INotoHooks.UnlockRecipient(treasury, AMOUNT / 2);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _prepare(LOCK, split, abi.encode(AUTH));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
    }

    /// Recovery needs no authorization (spec §6.4): the Treasury prepares its own lock back to itself and takes it back.
    function test_theTreasuryRecoversItsOwnLockWithoutAnAuthorization() public {
        _lock(LOCK);
        _prepare(LOCK, _to(treasury, AMOUNT), "");
        _delegate(LOCK, treasury);
        _unlocked(LOCK, treasury, _to(treasury, AMOUNT));
        assertEq(hook.balanceOf(treasury), 2 * AMOUNT);
    }

    /// A reserved lock the Treasury recovers itself (never delegated to the atom) releases the authorization too.
    function test_aReservedLockRecoveredByTheTreasuryReleasesTheAuthorization() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _lock(LOCK);
        _prepare(LOCK, _to(bri, AMOUNT), abi.encode(AUTH));
        _prepare(LOCK, _to(treasury, AMOUNT), "");
        assertEq(
            uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RESERVED), "still reserved until the lock ends"
        );
        _delegate(LOCK, treasury);
        _unlocked(LOCK, treasury, _to(treasury, AMOUNT));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RELEASED));
    }

    // ---- Final review G1 item 2: the Redemption funding reservation (spec §5.10 "reserve for the event", §5.11) ----

    /// The funding mint reserves the whole amount for its Redemption Event. It is a funding, not an RD Issuance, so BI's
    /// per-issuance limit does not apply (the circulation cap still does).
    function test_redemptionFundingIsReservedForItsEventOutsideThePerIssuanceLimit() public {
        assertEq(hook.reservedOf(treasury), 2 * AMOUNT);
        assertEq(hook.redemptionFunding(EVENT).amount, 2 * AMOUNT);
        assertEq(hook.redemptionFunding(EVENT).reserved, 2 * AMOUNT);

        RdCoreHook.Limits memory l = _defaultLimits();
        l.perIssuance = AMOUNT;
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setLimits(next, l);
        bytes32 other = keccak256("another redemption event");
        _registerFunding(keccak256("large funding"), other, 3 * AMOUNT);
        _mint(minter, treasury, 3 * AMOUNT, keccak256("large funding"));
        assertEq(hook.reservedOf(treasury), 5 * AMOUNT);
    }

    /// One funding per Redemption Event, only to the Treasury Wallet, and only by the registrar.
    function test_aRedemptionEventIsFundedOnce() public {
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.AlreadyFunded.selector);
        hook.registerRedemptionFundingReference(keccak256("second"), EVENT, AMOUNT, keccak256("rtgs2"));

        bytes32 other = keccak256("other event");
        _registerFunding(keccak256("a"), other, AMOUNT);
        _registerFunding(keccak256("b"), other, AMOUNT);
        _mint(minter, treasury, AMOUNT, keccak256("a"));
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.AlreadyFunded.selector);
        hook.onMint(minter, treasury, AMOUNT, abi.encode(keccak256("b")), _prepared(NOTO_MINT));

        vm.prank(minter);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.registerRedemptionFundingReference(keccak256("c"), keccak256("third"), AMOUNT, keccak256("rtgs3"));
    }

    /// The proceeds sweep never touches funds allocated to a Redemption Event (spec §5.11).
    function test_theProceedsSweepNeverBurnsRedemptionFunding() public {
        bytes32 sweep = keccak256("sweep");
        vm.prank(conversionRegistrar);
        hook.authorizeProceedsSweep(sweep, treasury, AMOUNT);
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.ReservedFunds.selector);
        hook.onBurn(treasury, treasury, AMOUNT, abi.encode(sweep), _prepared(NOTO_TRANSFER));
    }

    /// Each payment draws its amount from its own event's reserve when its lock reserves the authorization; a lock that
    /// comes back returns it to the reserve, so funds for holders not yet redeemed stay allocated (spec §5.10).
    function test_aReservedPaymentDrawsOnItsEventsReserveAndAReturnedLockGivesItBack() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        assertEq(hook.redemptionFunding(EVENT).reserved, AMOUNT);
        assertEq(hook.reservedOf(treasury), AMOUNT);

        _unlocked(LOCK, atom, _to(treasury, AMOUNT));
        assertEq(hook.redemptionFunding(EVENT).reserved, 2 * AMOUNT);
        assertEq(hook.reservedOf(treasury), 2 * AMOUNT);

        _reservedLeg(LOCK_2, atom2);
        _unlocked(LOCK_2, atom2, _to(bri, AMOUNT));
        assertEq(hook.redemptionFunding(EVENT).reserved, AMOUNT, "a paid holder's share leaves the reserve for good");
        assertEq(hook.reservedOf(treasury), AMOUNT);
    }

    /// A payment never draws on funds its event does not hold: not an unfunded event's, nor a Coupon Event's reserve.
    function test_aRedemptionPaymentPaysOnlyFromItsOwnEventsFunding() public {
        vm.prank(policyAdmin);
        hook.registerPaymentAuthorization(AUTH, RdCoreHook.PaymentType.REDEMPTION, keccak256("unfunded"), bri, AMOUNT);
        _lock(LOCK);
        vm.expectRevert(RdCoreHook.NotFunded.selector);
        _prepare(LOCK, _to(bri, AMOUNT), abi.encode(AUTH));
    }

    // ---- Final review G1 item 4: a mirror correction records the outcome Noto shows (final-spec-settlement c2) ----

    function _correct(bytes32 lockId, TransferLocks.Adjustment[] memory adjustments) internal {
        bytes32[] memory locks = new bytes32[](1);
        locks[0] = lockId;
        vm.prank(recovery);
        hook.correctMirror(locks, adjustments);
    }

    function _credits(address a, address b) internal pure returns (TransferLocks.Adjustment[] memory list) {
        list = new TransferLocks.Adjustment[](b == address(0) ? 1 : 2);
        // forge-lint: disable-next-line(unsafe-typecast)
        list[0] = TransferLocks.Adjustment(a, int256(AMOUNT));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (b != address(0)) list[1] = TransferLocks.Adjustment(b, int256(AMOUNT));
    }

    /// The callback of a Treasury lock that came back failed: the correction credits the Treasury with the whole lock, so
    /// the authorization is RELEASED for a new attempt and its amount is back in the event's reserve.
    function test_aCorrectedTreasuryLockThatCameBackReleasesItsAuthorization() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        _correct(LOCK, _credits(treasury, address(0)));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.RELEASED));
        assertEq(hook.redemptionFunding(EVENT).reserved, 2 * AMOUNT);
        assertEq(hook.balanceOf(treasury), 2 * AMOUNT);
    }

    /// The callback of a Treasury lock the atom spent failed: the correction credits the beneficiary, so the authorization
    /// is CONSUMED and never pays again.
    function test_aCorrectedTreasuryLockThatPaidConsumesItsAuthorization() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        _correct(LOCK, _credits(bri, address(0)));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
        assertEq(hook.redemptionFunding(EVENT).reserved, AMOUNT);
        assertEq(hook.balanceOf(bri), AMOUNT);
    }

    /// A correction that credits the beneficiary as well as the Treasury does not show the lock came back: the
    /// authorization is taken as paid, so it can never pay twice.
    function test_anUnclearCorrectionNeverReleasesTheAuthorization() public {
        _authorize(AUTH, RdCoreHook.PaymentType.REDEMPTION, bri, AMOUNT);
        _reservedLeg(LOCK, atom);
        _correct(LOCK, _credits(treasury, bri));
        assertEq(uint8(_status(AUTH)), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
    }
}
