// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {FixedCouponModule} from "../src/FixedCouponModule.sol";
import {ICouponModule} from "../src/ICouponModule.sol";
import {TrancheModule} from "../src/TrancheModule.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// An SBN Series at S2: the DFABI core hook with the Fixed Coupon Module bound (spec §4.1), its issuance and transfer
/// through the same hook, and Coupon Event registration (spec §5.9 step 5) with the negative tests of T31 for duplicate
/// payment registration and an invalid Entitlement commitment.
contract FixedCouponModuleTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SBN-SIM-001-T1");
    /// Rp1.000.000 at ledger scale 4 (the SBN default Denomination).
    uint256 constant SBN_DENOMINATION = 1_000_000 * 10_000;

    // The vector of apps/backend/test/commitments.test.ts, computed by the backend's `entitlementBatchCommitment`:
    // eventId keccak256("SBN-SIM-001/C1"), salt 0x5a..5a, Entitlements sorted by id (Bank BRI's, then Bank BCA's).
    bytes32 constant EVENT = keccak256("SBN-SIM-001/C1");
    bytes32 constant SALT = 0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a;
    bytes32 constant BRI_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bri");
    bytes32 constant BCA_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bca");
    address constant BRI_SETTLEMENT = address(0xb1);
    address constant BCA_SETTLEMENT = address(0xb3);
    bytes32 constant COMMITMENT = 0x21a041ffe771cf516c5a65ad29e0517530c111d53814ada5479bc9e82b661908;
    uint64 constant CHECKPOINT = 4_242;
    bytes32 constant TERMS = keccak256("bafy-sbn-sim-001-terms-manifest-v1");

    FixedCouponModule coupons;

    function _newModule() internal override returns (TrancheModule) {
        coupons = new FixedCouponModule(1337);
        return coupons;
    }

    function _configuration() internal view override returns (DfabiCoreHook.Configuration memory c) {
        c = super._configuration();
        c.denomination = SBN_DENOMINATION;
    }

    function setUp() public override {
        super.setUp();
        _deployActive();
    }

    /// Checkpoint 2 (servicing #1): the commitment domain takes its chain id from configuration (spec §2.8 `CHAIN_ID`),
    /// set at construction; the backend hashes with the same configured value.
    function test_theCommitmentDomainUsesTheConfiguredChainId() public {
        assertEq(coupons.entitlementBatchCommitment(EVENT, _batch(), SALT), COMMITMENT);
        FixedCouponModule elsewhere = new FixedCouponModule(31337);
        assertTrue(elsewhere.entitlementBatchCommitment(EVENT, _batch(), SALT) != COMMITMENT);
    }

    function _batch() internal pure returns (ICouponModule.Entitlement[] memory list) {
        list = new ICouponModule.Entitlement[](2);
        list[0] = ICouponModule.Entitlement(BRI_ENTITLEMENT, BRI_SETTLEMENT, 3_750_000_000);
        list[1] = ICouponModule.Entitlement(BCA_ENTITLEMENT, BCA_SETTLEMENT, 1_250_000_000);
    }

    function _event(uint32 batchVersion, bytes32 commitment) internal pure returns (ICouponModule.CouponEvent memory) {
        return ICouponModule.CouponEvent({
            eventId: EVENT,
            checkpoint: CHECKPOINT,
            termsReference: TERMS,
            batchVersion: batchVersion,
            commitment: commitment,
            salt: SALT
        });
    }

    function _register(ICouponModule.CouponEvent memory ev, ICouponModule.Entitlement[] memory list) internal {
        vm.prank(couponServicer);
        hook.registerCouponEvent(ev, list);
    }

    function _pay(bytes32 entitlementId) internal {
        vm.prank(couponServicer);
        hook.recordEntitlementPayment(EVENT, entitlementId);
    }

    /// A correction (batch version 2) holding only Bank BCA's Entitlement, committed by the module's own hash.
    function _correction()
        internal
        view
        returns (ICouponModule.CouponEvent memory, ICouponModule.Entitlement[] memory)
    {
        ICouponModule.Entitlement[] memory list = new ICouponModule.Entitlement[](1);
        list[0] = ICouponModule.Entitlement(BCA_ENTITLEMENT, BCA_SETTLEMENT, 1_260_000_000);
        ICouponModule.CouponEvent memory ev = _event(2, bytes32(0));
        ev.commitment = coupons.entitlementBatchCommitment(EVENT, list, SALT);
        return (ev, list);
    }

    // ---- what the Discount Module does ----

    /// The coupon servicer is limited to coupon servicing: no policy, Tranche or lifecycle change.
    function test_theCouponServicerHasNoOtherAuthority() public {
        vm.startPrank(couponServicer);
        vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
        hook.approveTranche(_v(), TRANCHE, SBN_DENOMINATION, SBN_DENOMINATION);
        vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
        hook.setEligible(_v(), bri, true);
        vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.stopPrank();
    }

    function test_theHookServesTheFixedCouponModule() public view {
        assertEq(hook.moduleVersion(), "fixed-coupon-module/1.0.0");
        assertEq(hook.moduleCodehash(), address(coupons).codehash);
        assertEq(coupons.hook(), address(hook));
    }

    function test_issuesByTrancheAndTransfersThroughTheHook() public {
        vm.warp(500_000);
        vm.startPrank(policyAdmin);
        hook.approveTranche(_v(), TRANCHE, 10 * SBN_DENOMINATION, 10 * SBN_DENOMINATION);
        hook.authorizeMint(_v(), TRANCHE, 10 * SBN_DENOMINATION);
        hook.setEligible(_v(), custodian, true);
        hook.setEligible(_v(), bri, true);
        hook.setMarketOpen(_v(), true);
        vm.stopPrank();

        _mint(minter, custodian, 10 * SBN_DENOMINATION, TRANCHE);
        _distribute(bri, 3 * SBN_DENOMINATION);

        assertEq(hook.balanceOf(bri), 3 * SBN_DENOMINATION);
        assertEq(hook.custodianInventory(), 7 * SBN_DENOMINATION);
        vm.expectRevert(TrancheModule.AlreadyMinted.selector);
        _mint(minter, custodian, 10 * SBN_DENOMINATION, TRANCHE);
    }

    // ---- Coupon Event registration ----

    function test_theEntitlementBatchCommitmentMatchesTheBackendsVector() public view {
        assertEq(coupons.entitlementBatchCommitment(EVENT, _batch(), SALT), COMMITMENT);
    }

    function test_aRegisteredCouponEventBindsItsCheckpointTermsAndCommitment() public {
        vm.expectEmit(address(hook));
        emit DfabiCoreHook.CouponEventRegistered(EVENT, 1, CHECKPOINT, TERMS, COMMITMENT);
        _register(_event(1, COMMITMENT), _batch());

        ICouponModule.CouponEventRecord memory recorded = coupons.couponEvent(EVENT);
        assertEq(recorded.checkpoint, CHECKPOINT);
        assertEq(recorded.termsReference, TERMS);
        assertEq(recorded.batchVersion, 1);
        assertEq(recorded.commitment, COMMITMENT);
        assertEq(coupons.entitlementVersion(EVENT, BRI_ENTITLEMENT), 1);
        assertEq(coupons.entitlementVersion(EVENT, BCA_ENTITLEMENT), 1);
    }

    /// T31: a commitment that the approved Entitlement list does not produce is refused.
    function test_anInvalidEntitlementCommitmentIsRefused() public {
        ICouponModule.Entitlement[] memory tampered = _batch();
        tampered[0].amount += 10_000;
        vm.expectRevert(FixedCouponModule.InvalidCommitment.selector);
        _register(_event(1, COMMITMENT), tampered);

        tampered = _batch();
        tampered[1].beneficiary = BRI_SETTLEMENT;
        vm.expectRevert(FixedCouponModule.InvalidCommitment.selector);
        _register(_event(1, COMMITMENT), tampered);

        ICouponModule.CouponEvent memory otherSalt = _event(1, COMMITMENT);
        otherSalt.salt = bytes32(uint256(1));
        vm.expectRevert(FixedCouponModule.InvalidCommitment.selector);
        _register(otherSalt, _batch());
    }

    function test_theEntitlementListMustBeSortedWithoutDuplicates() public {
        ICouponModule.Entitlement[] memory list = _batch();
        (list[0], list[1]) = (list[1], list[0]);
        _refusedAsInvalidEntitlements(list);

        list[0] = list[1];
        _refusedAsInvalidEntitlements(list);

        _refusedAsInvalidEntitlements(new ICouponModule.Entitlement[](0));
    }

    /// Refused even when the commitment is the list's own hash.
    function _refusedAsInvalidEntitlements(ICouponModule.Entitlement[] memory list) internal {
        bytes32 commitment = coupons.entitlementBatchCommitment(EVENT, list, SALT);
        vm.expectRevert(FixedCouponModule.InvalidEntitlements.selector);
        _register(_event(1, commitment), list);
    }

    function test_aCouponEventIsRegisteredOnceAndCorrectedOnlyByTheNextBatchVersion() public {
        _register(_event(1, COMMITMENT), _batch());
        vm.expectRevert(FixedCouponModule.StaleBatchVersion.selector);
        _register(_event(1, COMMITMENT), _batch());

        (ICouponModule.CouponEvent memory ev, ICouponModule.Entitlement[] memory list) = _correction();
        ev.batchVersion = 3;
        vm.expectRevert(FixedCouponModule.StaleBatchVersion.selector);
        _register(ev, list);

        (ev, list) = _correction();
        _register(ev, list);
        assertEq(coupons.couponEvent(EVENT).batchVersion, 2);
        assertEq(coupons.couponEvent(EVENT).commitment, ev.commitment);
    }

    function test_aCorrectionKeepsTheEventsCheckpointAndTerms() public {
        _register(_event(1, COMMITMENT), _batch());
        (ICouponModule.CouponEvent memory ev, ICouponModule.Entitlement[] memory list) = _correction();
        ev.checkpoint = CHECKPOINT + 1;
        vm.expectRevert(FixedCouponModule.CouponEventBindingMismatch.selector);
        _register(ev, list);

        (ev, list) = _correction();
        ev.termsReference = keccak256("another terms manifest");
        vm.expectRevert(FixedCouponModule.CouponEventBindingMismatch.selector);
        _register(ev, list);
    }

    function test_aFirstBatchNeedsVersionOne() public {
        vm.expectRevert(FixedCouponModule.StaleBatchVersion.selector);
        _register(_event(2, COMMITMENT), _batch());
    }

    // ---- payments ----

    function test_aPaymentIsRecordedOnceForAnEntitlementOfTheCurrentBatch() public {
        _register(_event(1, COMMITMENT), _batch());
        vm.expectEmit(address(hook));
        emit DfabiCoreHook.EntitlementPaymentRecorded(EVENT, BRI_ENTITLEMENT);
        _pay(BRI_ENTITLEMENT);
        assertTrue(coupons.paid(EVENT, BRI_ENTITLEMENT));
        assertFalse(coupons.paid(EVENT, BCA_ENTITLEMENT));
    }

    /// T31: a second payment registration for the same Entitlement is refused.
    function test_aDuplicatePaymentRegistrationIsRefused() public {
        _register(_event(1, COMMITMENT), _batch());
        _pay(BRI_ENTITLEMENT);
        vm.expectRevert(FixedCouponModule.EntitlementAlreadyPaid.selector);
        _pay(BRI_ENTITLEMENT);
    }

    function test_aPaymentNeedsAnEntitlementOfTheCurrentBatch() public {
        vm.expectRevert(FixedCouponModule.UnknownEntitlement.selector);
        _pay(BRI_ENTITLEMENT);

        _register(_event(1, COMMITMENT), _batch());
        vm.expectRevert(FixedCouponModule.UnknownEntitlement.selector);
        _pay(keccak256("SBN-SIM-001/C1/mandiri"));

        // Bank BRI's Entitlement is not in the correction, so it can no longer be paid under this event.
        (ICouponModule.CouponEvent memory ev, ICouponModule.Entitlement[] memory list) = _correction();
        _register(ev, list);
        vm.expectRevert(FixedCouponModule.UnknownEntitlement.selector);
        _pay(BRI_ENTITLEMENT);
        _pay(BCA_ENTITLEMENT);
    }

    /// Spec §5.9: a paid Entitlement cannot be re-registered under a new batch version; its payment stays recorded.
    function test_aPaidEntitlementCannotBeReRegisteredUnderANewBatchVersion() public {
        _register(_event(1, COMMITMENT), _batch());
        _pay(BCA_ENTITLEMENT);

        (ICouponModule.CouponEvent memory ev, ICouponModule.Entitlement[] memory list) = _correction();
        vm.expectRevert(FixedCouponModule.EntitlementAlreadyPaid.selector);
        _register(ev, list);

        assertEq(coupons.couponEvent(EVENT).batchVersion, 1);
        assertTrue(coupons.paid(EVENT, BCA_ENTITLEMENT));
    }

    // ---- authority ----

    /// `bi.coupon.servicer` alone registers Coupon Events and records payments; `bi.policy.admin` no longer can.
    function test_onlyTheCouponServicerRegistersAndRecordsThroughTheHook() public {
        address[6] memory others = [policyAdmin, notary, deployer, minter, custodian, bri];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.registerCouponEvent(_event(1, COMMITMENT), _batch());
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.recordEntitlementPayment(EVENT, BRI_ENTITLEMENT);
            vm.stopPrank();
        }
    }

    function test_theModuleAnswersOnlyItsHook() public {
        address[4] memory others = [policyAdmin, couponServicer, notary, deployer];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(TrancheModule.Unauthorized.selector);
            coupons.registerCouponEvent(_event(1, COMMITMENT), _batch());
            vm.expectRevert(TrancheModule.Unauthorized.selector);
            coupons.recordEntitlementPayment(EVENT, BRI_ENTITLEMENT);
            vm.stopPrank();
        }
    }

    function test_noCouponEventOnARetiredOrCompromisedSeries() public {
        vm.prank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _register(_event(1, COMMITMENT), _batch());

        vm.prank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.RETIRED);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _register(_event(1, COMMITMENT), _batch());
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _pay(BRI_ENTITLEMENT);
    }

    function test_aCouponEventStaysRegistrableAfterTheTradingCutoffAndMaturity() public {
        vm.startPrank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
        hook.setStatus(AssetRegistry.Status.MATURED);
        vm.stopPrank();
        _register(_event(1, COMMITMENT), _batch());
        _pay(BRI_ENTITLEMENT);
        assertTrue(coupons.paid(EVENT, BRI_ENTITLEMENT));
    }
}

/// A discount Series has no Coupon Events: its hook's call into the Discount Module reverts.
contract DiscountSeriesHasNoCouponEventsTest is DfabiCoreHookBase {
    function test_anSrbiHookRefusesACouponEvent() public {
        _deployActive();
        ICouponModule.Entitlement[] memory none = new ICouponModule.Entitlement[](0);
        ICouponModule.CouponEvent memory ev;
        vm.prank(couponServicer);
        vm.expectRevert();
        hook.registerCouponEvent(ev, none);
    }
}

/// Nothing is registered before activation.
contract CouponEventBeforeActivationTest is DfabiCoreHookBase {
    function _newModule() internal override returns (TrancheModule) {
        return new FixedCouponModule(1337);
    }

    function test_noCouponEventBeforeActivation() public {
        ICouponModule.Entitlement[] memory none = new ICouponModule.Entitlement[](0);
        ICouponModule.CouponEvent memory ev;
        vm.startPrank(couponServicer);
        vm.expectRevert(DfabiCoreHook.NotActive.selector);
        hook.registerCouponEvent(ev, none);
        vm.expectRevert(DfabiCoreHook.NotActive.selector);
        hook.recordEntitlementPayment(bytes32(0), bytes32(0));
        vm.stopPrank();
    }
}
