// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ICouponModule} from "../src/ICouponModule.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Coupon funding and Coupon Payments in the RD core hook (spec §5.9 steps 6, 7 and 9, §4.3, ADR-0010, FR-10 at S2):
/// one funding Conversion Reference per Coupon Event mints the approved total to the Treasury Wallet and reserves it for
/// that event; the Payment Authorizations must produce the event's `EntitlementBatch` commitment; each `COUPON` transfer
/// consumes its single-use authorization in the same transition.
contract RdCoreHookCouponTest is RdCoreHookBase {
    // The shared vector of FixedCouponModule.t.sol and apps/backend/test/commitments.test.ts.
    bytes32 constant EVENT = keccak256("SBN-SIM-001/C1");
    bytes32 constant SALT = 0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a;
    bytes32 constant BRI_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bri");
    bytes32 constant BCA_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bca");
    address constant BRI_SETTLEMENT = address(0xb1);
    address constant BCA_SETTLEMENT = address(0xb3);
    bytes32 constant COMMITMENT = 0x21a041ffe771cf516c5a65ad29e0517530c111d53814ada5479bc9e82b661908;
    uint256 constant TOTAL = 5_000_000_000; // Rp500,000: 3_750_000_000 + 1_250_000_000
    bytes32 constant FUNDING = keccak256("funding reference");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _makeEligible(treasury);
        _makeEligible(BRI_SETTLEMENT);
        _makeEligible(BCA_SETTLEMENT);
    }

    function _batch() internal pure returns (ICouponModule.Entitlement[] memory list) {
        list = new ICouponModule.Entitlement[](2);
        list[0] = ICouponModule.Entitlement(BRI_ENTITLEMENT, BRI_SETTLEMENT, 3_750_000_000);
        list[1] = ICouponModule.Entitlement(BCA_ENTITLEMENT, BCA_SETTLEMENT, 1_250_000_000);
    }

    function _registerFunding(bytes32 key, uint256 amount) internal {
        vm.prank(conversionRegistrar);
        hook.registerCouponFundingReference(key, EVENT, treasury, amount, keccak256(abi.encode("rtgs", key)));
    }

    function _fund() internal {
        _registerFunding(FUNDING, TOTAL);
        _mint(minter, treasury, TOTAL, FUNDING);
    }

    function _authorize(ICouponModule.Entitlement[] memory list, bytes32 commitment) internal {
        vm.prank(couponServicer);
        hook.authorizeCouponPayments(EVENT, SALT, commitment, list);
    }

    function _pay(address to, uint256 amount, bytes32 entitlementId) internal {
        bytes memory data = abi.encode(hook.couponPaymentKey(entitlementId, SALT));
        vm.prank(notary);
        hook.onTransfer(treasury, treasury, to, amount, data, _prepared(NOTO_TRANSFER));
    }

    function _payRefused(address to, uint256 amount, bytes32 entitlementId, bytes4 error) internal {
        bytes memory data = abi.encode(hook.couponPaymentKey(entitlementId, SALT));
        vm.prank(notary);
        vm.expectRevert(error);
        hook.onTransfer(treasury, treasury, to, amount, data, _prepared(NOTO_TRANSFER));
    }

    function test_fundingMintsTheApprovedTotalToTheTreasuryAndReservesItForTheEvent() public {
        _fund();

        assertEq(hook.balanceOf(treasury), TOTAL);
        assertEq(hook.reservedOf(treasury), TOTAL);
        RdCoreHook.CouponFunding memory f = hook.couponFunding(EVENT);
        assertEq(f.treasury, treasury);
        assertEq(f.amount, TOTAL);
        assertEq(f.reserved, TOTAL);
    }

    function test_aCouponEventIsFundedOnce() public {
        _fund();
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.AlreadyFunded.selector);
        hook.registerCouponFundingReference(keccak256("second"), EVENT, treasury, TOTAL, keccak256("rtgs2"));
        // A second reference registered before the first mint landed still cannot fund the event twice.
        bytes32 other = keccak256("other event");
        vm.startPrank(conversionRegistrar);
        hook.registerCouponFundingReference(keccak256("a"), other, treasury, TOTAL, keccak256("rtgs-a"));
        hook.registerCouponFundingReference(keccak256("b"), other, treasury, TOTAL, keccak256("rtgs-b"));
        vm.stopPrank();
        _mint(minter, treasury, TOTAL, keccak256("a"));
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.AlreadyFunded.selector);
        hook.onMint(minter, treasury, TOTAL, abi.encode(keccak256("b")), _prepared(NOTO_MINT));
    }

    function test_aFundingReferenceIsBoundToItsEventOnlyThroughItsOwnRegistration() public {
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(
            FUNDING, RdCoreHook.ConversionType.COUPON_FUNDING, treasury, TOTAL, keccak256("rtgs")
        );
        vm.prank(minter);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.registerCouponFundingReference(FUNDING, EVENT, treasury, TOTAL, keccak256("rtgs"));
    }

    /// Final review G1 item 1: the commitment domain takes its chain id from configuration (spec §2.8 `CHAIN_ID`), set
    /// at construction like the Fixed Coupon Module's, so a hook configured for another chain refuses the 1337 vector.
    function test_theCommitmentDomainUsesTheConfiguredChainId() public {
        chainId = 31337;
        setUp();
        _fund();
        vm.expectRevert(RdCoreHook.InvalidCommitment.selector);
        _authorize(_batch(), COMMITMENT);
    }

    function test_aZeroChainIdIsRefusedAtConstruction() public {
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        new RdCoreHook(
            notary,
            minter,
            conversionRegistrar,
            policyAdmin,
            redemptionDelegate,
            couponServicer,
            recovery,
            treasury,
            address(registry),
            address(lease),
            RD,
            0
        );
    }

    function test_theAuthorizationsMustProduceTheCommitmentAndTheFundedTotal() public {
        vm.expectRevert(RdCoreHook.NotFunded.selector);
        _authorize(_batch(), COMMITMENT);
        _fund();

        vm.prank(minter);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.authorizeCouponPayments(EVENT, SALT, COMMITMENT, _batch());

        vm.expectRevert(RdCoreHook.InvalidCommitment.selector);
        _authorize(_batch(), keccak256("another commitment"));

        ICouponModule.Entitlement[] memory short = _batch();
        short[1].amount -= 10_000;
        vm.expectRevert(RdCoreHook.InvalidCommitment.selector);
        _authorize(short, COMMITMENT);

        _authorize(_batch(), COMMITMENT);
        assertEq(hook.couponFunding(EVENT).commitment, COMMITMENT);
        RdCoreHook.PaymentAuthorization memory a = hook.paymentAuthorization(BRI_ENTITLEMENT);
        assertEq(uint8(a.paymentType), uint8(RdCoreHook.PaymentType.COUPON));
        assertEq(a.beneficiary, BRI_SETTLEMENT);
        assertEq(a.amount, 3_750_000_000);
        assertEq(uint8(a.status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));

        vm.expectRevert(RdCoreHook.AlreadyAuthorized.selector);
        _authorize(_batch(), COMMITMENT);
    }

    function test_authorizationsSummingToAnotherTotalThanTheFundingAreRefused() public {
        _registerFunding(FUNDING, TOTAL + 10_000);
        _mint(minter, treasury, TOTAL + 10_000, FUNDING);
        vm.expectRevert(RdCoreHook.FundingMismatch.selector);
        _authorize(_batch(), COMMITMENT);
    }

    /// The vector of apps/backend/test/commitments.test.ts (`couponPaymentKey`).
    /// `bi.coupon.servicer` alone registers Payment Authorizations; `bi.policy.admin` no longer can, and the servicer can do
    /// nothing else in the RD hook: no policy, no funding reference, no mint, no balance of its own.
    function test_onlyTheCouponServicerAuthorizesCouponPaymentsAndNothingElse() public {
        _fund();
        address[4] memory others = [policyAdmin, conversionRegistrar, minter, notary];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.authorizeCouponPayments(EVENT, SALT, COMMITMENT, _batch());
        }
        vm.startPrank(couponServicer);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.setEligible(1, bri, true);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.registerCouponFundingReference(
            bytes32(uint256(7)), bytes32(uint256(8)), treasury, TOTAL, bytes32(uint256(9))
        );
        vm.stopPrank();
        vm.prank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidReference.selector);
        hook.registerConversionReference(
            bytes32(uint256(10)), RdCoreHook.ConversionType.ISSUANCE, couponServicer, TOTAL, bytes32(uint256(11))
        );
    }

    function test_thePaymentKeyIsTheBackendsVector() public view {
        assertEq(
            hook.couponPaymentKey(BRI_ENTITLEMENT, SALT),
            0xa399401f00437dc80f7799bed3e26042f7c42fd3d2fb6b2bbf47cbbdceca1d6a
        );
    }

    function test_aCouponPaymentConsumesItsAuthorizationOnceAndReleasesItsReserve() public {
        _fund();
        _authorize(_batch(), COMMITMENT);

        _pay(BRI_SETTLEMENT, 3_750_000_000, BRI_ENTITLEMENT);

        assertEq(hook.balanceOf(BRI_SETTLEMENT), 3_750_000_000);
        assertEq(hook.reservedOf(treasury), 1_250_000_000);
        assertEq(hook.couponFunding(EVENT).reserved, 1_250_000_000);
        assertEq(
            uint8(hook.paymentAuthorization(BRI_ENTITLEMENT).status), uint8(RdCoreHook.AuthorizationStatus.CONSUMED)
        );
        // T19-B at S2: a second payment with the same Entitlement id is refused.
        _payRefused(BRI_SETTLEMENT, 3_750_000_000, BRI_ENTITLEMENT, RdCoreHook.AuthorizationConsumed.selector);
    }

    function test_aPaymentWhoseBeneficiaryAmountOrEntitlementDoesNotMatchIsRefused() public {
        _fund();
        _authorize(_batch(), COMMITMENT);

        _payRefused(BCA_SETTLEMENT, 3_750_000_000, BRI_ENTITLEMENT, RdCoreHook.AuthorizationMismatch.selector);
        _payRefused(BRI_SETTLEMENT, 3_740_000_000, BRI_ENTITLEMENT, RdCoreHook.AuthorizationMismatch.selector);
        _payRefused(BRI_SETTLEMENT, 3_750_000_000, keccak256("unknown"), RdCoreHook.PaymentNotAuthorized.selector);
        // A bank cannot spend the Treasury's authorization from its own Wallet.
        _registerIssuance(BRI_SETTLEMENT, 3_750_000_000);
        bytes memory data = abi.encode(hook.couponPaymentKey(BCA_ENTITLEMENT, SALT));
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.AuthorizationMismatch.selector);
        hook.onTransfer(BRI_SETTLEMENT, BRI_SETTLEMENT, BCA_SETTLEMENT, 1_250_000_000, data, _prepared(NOTO_TRANSFER));
        assertEq(hook.reservedOf(treasury), TOTAL);
    }

    function test_theTreasuryPaysNothingWithoutAPaymentAuthorization() public {
        _fund();
        _authorize(_batch(), COMMITMENT);
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.PaymentNotAuthorized.selector);
        hook.onTransfer(
            treasury, treasury, BRI_SETTLEMENT, 10_000, abi.encode(keccak256("notoData")), _prepared(NOTO_TRANSFER)
        );
    }

    function test_primaryAwardProceedsNeverFundACouponAndReservedFundsAreNeverLocked() public {
        // Proceeds already in the Treasury Wallet (here minted against an ordinary reference) are not the event's funds.
        _registerIssuance(treasury, 7_000_000_000);
        _fund();
        _authorize(_batch(), COMMITMENT);
        assertEq(hook.reservedOf(treasury), TOTAL);
        // Locking into the reserve is refused; the unreserved proceeds may still be locked.
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.ReservedFunds.selector);
        hook.onLock(treasury, keccak256("lock"), treasury, 7_000_000_000 + 10_000, "", _prepared(NOTO_CREATE_LOCK));
        vm.prank(notary);
        hook.onLock(treasury, keccak256("lock"), treasury, 7_000_000_000, "", _prepared(NOTO_CREATE_LOCK));
        // Every authorization paid: the event's reserve is spent, the proceeds were never touched by a payment.
        _pay(BRI_SETTLEMENT, 3_750_000_000, BRI_ENTITLEMENT);
        _pay(BCA_SETTLEMENT, 1_250_000_000, BCA_ENTITLEMENT);
        assertEq(hook.reservedOf(treasury), 0);
        assertEq(hook.balanceOf(treasury), 0);
        assertEq(hook.lockedBalanceOf(treasury), 7_000_000_000);
    }

    /// T19-A at S2: when the Besu side of the transition fails (here the lease guard, in the same transaction as the Noto
    /// transfer), the authorization consumed in the private transition reverts with it; the payment can be made again.
    function test_aFailedTransitionRevertsTheConsumptionOfTheAuthorization() public {
        _fund();
        _authorize(_batch(), COMMITMENT);
        vm.warp(block.timestamp + 601); // the lease ran out
        bytes memory payment = abi.encodeCall(
            RdCoreHook.onTransfer,
            (
                treasury,
                treasury,
                BRI_SETTLEMENT,
                3_750_000_000,
                abi.encode(hook.couponPaymentKey(BRI_ENTITLEMENT, SALT)),
                _prepared(NOTO_TRANSFER)
            )
        );
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        this.transitionThroughPente(notary, payment);
        assertEq(
            uint8(hook.paymentAuthorization(BRI_ENTITLEMENT).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED)
        );
        assertEq(hook.reservedOf(treasury), TOTAL);

        vm.prank(leaseKeeper);
        lease.renew(600);
        _transition(notary, payment);
        assertEq(
            uint8(hook.paymentAuthorization(BRI_ENTITLEMENT).status), uint8(RdCoreHook.AuthorizationStatus.CONSUMED)
        );
    }

    function _registerIssuance(address wallet, uint256 amount) internal {
        bytes32 ref = keccak256(abi.encode("issuance", wallet, amount));
        _register(ref, wallet, amount);
        _mint(minter, wallet, amount, ref);
    }
}
