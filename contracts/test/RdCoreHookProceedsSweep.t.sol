// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Primary Award proceeds sweep (spec §5.11, §4.3, AC-12.2): `bi.rd.conversion.registrar` records one
/// `ISSUANCE_PROCEEDS_SWEEP` Payment Authorization, keyed by the commitment of its Conversion Reference, for the Treasury
/// Wallet and the RD the Tranche actually received; the Treasury Wallet's burn consumes it in the same Pente transition
/// and never reaches RD reserved for a Coupon Event. Noto v1.0.0
/// submits a burn as its base-ledger `transfer` with no output for the burned amount.
contract RdCoreHookProceedsSweepTest is RdCoreHookBase {
    bytes32 constant FUNDING = keccak256("treasury funding");
    bytes32 constant COUPON_FUNDING = keccak256("coupon event funding");
    bytes32 constant SWEEP = keccak256("proceeds sweep conversion reference");
    uint256 constant PROCEEDS = 9_825_000_000_000; // Rp982,500,000 at ledger scale 4
    uint256 constant ALLOCATED = 500_000_000_000; // a Coupon Event's funding, reserved in the same Treasury Wallet

    function setUp() public override {
        super.setUp();
        _deployActive();
        _register(FUNDING, treasury, PROCEEDS);
        _mint(minter, treasury, PROCEEDS, FUNDING);
        vm.prank(conversionRegistrar);
        hook.registerCouponFundingReference(
            COUPON_FUNDING, keccak256("coupon event"), treasury, ALLOCATED, keccak256("rtgs")
        );
        _mint(minter, treasury, ALLOCATED, COUPON_FUNDING);
    }

    function _authorize(address sender, bytes32 key, address from, uint256 amount) internal {
        vm.prank(sender);
        hook.authorizeProceedsSweep(key, from, amount);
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
        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);
        assertEq(uint8(hook.proceedsSweepAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));

        bytes32[] memory none;
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(address(lease), abi.encodeCall(LeaseGuard.check, (noto, none)));
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _sweep(treasury, PROCEEDS);

        assertEq(uint8(hook.proceedsSweepAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.CONSUMED));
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
            _authorize(others[i], SWEEP, treasury, PROCEEDS);
        }
        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);
        vm.expectRevert(RdCoreHook.AlreadyAuthorized.selector);
        _authorize(conversionRegistrar, SWEEP, treasury, 100);
    }

    function test_anAuthorizationNamesTheTreasuryWalletAndAWholeSenAmount() public {
        vm.startPrank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        hook.authorizeProceedsSweep(SWEEP, address(0), PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector); // only the Treasury Wallet sweeps proceeds
        hook.authorizeProceedsSweep(SWEEP, bri, PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        hook.authorizeProceedsSweep(SWEEP, treasury, 0);
        vm.expectRevert(RdCoreHook.NotWholeSen.selector);
        hook.authorizeProceedsSweep(SWEEP, treasury, PROCEEDS + 1);
        vm.stopPrank();
    }

    /// A burn needs the exact authorization: its type, its Wallet as the burning owner, its amount. Nothing burns without one.
    function test_aBurnThatDoesNotMatchItsAuthorizationIsRefused() public {
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(treasury, PROCEEDS);

        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(treasury, PROCEEDS + ALLOCATED);
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        this.transitionThroughPente(notary, _burnCall(treasury, treasury, PROCEEDS, ""));

        // Even an authorization for it never burns RD reserved for a Coupon Event: one sen past the proceeds is refused.
        bytes32 reserved = keccak256("a sweep reaching reserved RD");
        _authorize(conversionRegistrar, reserved, treasury, PROCEEDS + 100);
        vm.expectRevert(RdCoreHook.ReservedFunds.selector);
        this.transitionThroughPente(notary, _burnCall(treasury, treasury, PROCEEDS + 100, abi.encode(reserved)));
        assertEq(hook.balanceOf(treasury), PROCEEDS + ALLOCATED);
        assertEq(hook.reservedOf(treasury), ALLOCATED);
    }

    /// No forced burn: only the authorized Wallet burns, its own RD; a bank's RD is never burned this way.
    function test_onlyTheAuthorizedWalletBurnsItsOwnRd() public {
        _register(keccak256("bri funding"), bri, PROCEEDS);
        _mint(minter, bri, PROCEEDS, keccak256("bri funding"));
        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);

        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        this.transitionThroughPente(notary, _burnCall(conversionRegistrar, treasury, PROCEEDS, abi.encode(SWEEP)));
        vm.expectRevert(RdCoreHook.InvalidAuthorization.selector);
        _sweep(bri, PROCEEDS);
        assertEq(hook.balanceOf(bri), PROCEEDS);
    }

    function test_theConversionPauseAndTheTokenPauseHoldTheSweep() public {
        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setConversionPaused(next, true);
        vm.expectRevert(RdCoreHook.ConversionPaused.selector);
        _sweep(treasury, PROCEEDS);
        vm.prank(policyAdmin);
        hook.setConversionPaused(++next, false);

        ++next;
        vm.prank(policyAdmin);
        hook.setPaused(next, true);
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        _sweep(treasury, PROCEEDS);
        assertEq(uint8(hook.proceedsSweepAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
    }

    function test_onceTheLeaseLapsesTheSweepRevertsWithItsConsumption() public {
        _authorize(conversionRegistrar, SWEEP, treasury, PROCEEDS);
        vm.warp(lease.validUntil());
        vm.expectRevert(LeaseGuard.LeaseLapsed.selector);
        _sweep(treasury, PROCEEDS);
        assertEq(uint8(hook.proceedsSweepAuthorization(SWEEP).status), uint8(RdCoreHook.AuthorizationStatus.AUTHORIZED));
        assertEq(hook.balanceOf(treasury), PROCEEDS + ALLOCATED);
    }
}
