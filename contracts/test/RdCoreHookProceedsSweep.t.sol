// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Primary Award proceeds sweep (spec §5.11, §4.3, AC-12.2): `bi.rd.conversion.registrar` authorizes one typed
/// `ISSUANCE_PROCEEDS_SWEEP` payment, keyed by the commitment of its Conversion Reference, for the Treasury Wallet and the
/// RD the Tranche actually received; the Treasury Wallet's burn consumes it in the same Pente transition. Noto v1.0.0
/// submits a burn as its base-ledger `transfer` with no output for the burned amount.
contract RdCoreHookProceedsSweepTest is RdCoreHookBase {
    bytes32 constant FUNDING = keccak256("treasury funding");
    bytes32 constant SWEEP = keccak256("proceeds sweep conversion reference");
    uint256 constant PROCEEDS = 9_825_000_000_000; // Rp982,500,000 at ledger scale 4
    uint256 constant ALLOCATED = 500_000_000_000; // a Coupon Event's allocation, also in the Treasury Wallet
    address treasury = makeAddr("bi.rd.treasury");

    function setUp() public override {
        super.setUp();
        _deployActive();
        _register(FUNDING, treasury, PROCEEDS + ALLOCATED);
        _mint(minter, treasury, PROCEEDS + ALLOCATED, FUNDING);
    }

    function _authorize(address sender, bytes32 key, RdCoreHook.PaymentType paymentType, address from, uint256 amount)
        internal
    {
        vm.prank(sender);
        hook.authorizePayment(key, paymentType, from, amount);
    }

    function _burnCall(address sender, address from, uint256 amount, bytes memory data)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(RdCoreHook.onBurn, (sender, from, amount, data, _prepared(NOTO_TRANSFER)));
    }

    function _sweep(address from, uint256 amount) internal {
        this.transitionThroughPente(notary, _burnCall(from, from, amount, abi.encode(SWEEP)));
    }

    function test_theTreasuryBurnsTheAuthorizedProceedsOnceAndTheEventAllocationStays() public {
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        assertEq(uint8(hook.paymentAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));

        bytes32[] memory none;
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(address(lease), abi.encodeCall(LeaseGuard.check, (noto, none)));
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _sweep(treasury, PROCEEDS);

        assertEq(uint8(hook.paymentAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
        assertEq(hook.balanceOf(treasury), ALLOCATED, "the Coupon Event's allocation is never swept");
        assertEq(hook.totalSupply(), ALLOCATED);

        // Single use: the same authorization never burns again.
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(treasury, PROCEEDS);
    }

    function test_onlyTheConversionRegistrarAuthorizesAndOnlyOncePerKey() public {
        address[4] memory others = [minter, policyAdmin, treasury, notary];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            _authorize(others[i], SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        }
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        vm.expectRevert(RdCoreHook.AlreadyRegistered.selector);
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, 100);
    }

    function test_anAuthorizationNamesAWalletAndAWholeSenAmount() public {
        vm.startPrank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        hook.authorizePayment(SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, address(0), PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        hook.authorizePayment(SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, 0);
        vm.expectRevert(RdCoreHook.NotWholeSen.selector);
        hook.authorizePayment(SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS + 1);
        vm.stopPrank();
    }

    /// A burn needs the exact authorization: its type, its Wallet as the burning owner, its amount. Nothing burns without one.
    function test_aBurnThatDoesNotMatchItsAuthorizationIsRefused() public {
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(treasury, PROCEEDS);

        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(treasury, PROCEEDS + ALLOCATED);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        this.transitionThroughPente(notary, _burnCall(treasury, treasury, PROCEEDS, ""));

        // Another payment type never burns.
        bytes32 coupon = keccak256("coupon authorization");
        _authorize(conversionRegistrar, coupon, RdCoreHook.PaymentType.COUPON, treasury, PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        this.transitionThroughPente(notary, _burnCall(treasury, treasury, PROCEEDS, abi.encode(coupon)));
        assertEq(hook.balanceOf(treasury), PROCEEDS + ALLOCATED);
    }

    /// No forced burn: only the authorized Wallet burns, its own RD; a bank's RD is never burned this way.
    function test_onlyTheAuthorizedWalletBurnsItsOwnRd() public {
        _register(keccak256("bri funding"), bri, PROCEEDS);
        _mint(minter, bri, PROCEEDS, keccak256("bri funding"));
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);

        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        this.transitionThroughPente(notary, _burnCall(conversionRegistrar, treasury, PROCEEDS, abi.encode(SWEEP)));
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(bri, PROCEEDS);
        assertEq(hook.balanceOf(bri), PROCEEDS);
    }

    function test_theConversionPauseAndTheTokenPauseHoldTheSweep() public {
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        vm.prank(policyAdmin);
        hook.setConversionPaused(true);
        vm.expectRevert(RdCoreHook.ConversionPaused.selector);
        _sweep(treasury, PROCEEDS);
        vm.prank(policyAdmin);
        hook.setConversionPaused(false);

        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setPaused(next, true);
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        _sweep(treasury, PROCEEDS);
        assertEq(uint8(hook.paymentAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
    }

    function test_onceTheLeaseLapsesTheSweepRevertsWithItsConsumption() public {
        _authorize(conversionRegistrar, SWEEP, RdCoreHook.PaymentType.ISSUANCE_PROCEEDS_SWEEP, treasury, PROCEEDS);
        vm.warp(lease.validUntil());
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        _sweep(treasury, PROCEEDS);
        assertEq(uint8(hook.paymentAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
        assertEq(hook.balanceOf(treasury), PROCEEDS + ALLOCATED);
    }
}
