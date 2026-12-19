// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// The dedicated conversion pause (spec §4.3, §5.4, AC-13.1 conversion pause part, #81).
contract RdCoreHookConversionPauseTest is RdCoreHookBase {
    bytes32 constant REF = keccak256("conversion reference 1");
    uint256 constant RP_1M = 10_000_000_000; // Rp1,000,000 at ledger scale 4

    function setUp() public override {
        super.setUp();
        _deployActive();
    }

    function _pause(bool paused) internal {
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setConversionPaused(next, paused);
    }

    function test_thePauseBlocksANewMintAndLiftingItAllowsItAgain() public {
        _register(REF, bri, RP_1M);
        vm.expectEmit(address(hook));
        emit RdCoreHook.ConversionPauseSet(true);
        _pause(true);
        assertTrue(hook.conversionPaused());

        vm.expectRevert(RdCoreHook.ConversionPaused.selector);
        _mint(minter, bri, RP_1M, REF);

        _pause(false);
        _mint(minter, bri, RP_1M, REF);
        assertEq(hook.totalSupply(), RP_1M);
    }

    function test_thePauseDoesNotCloseTheRestOfTheMarket() public {
        _register(REF, bri, RP_1M);
        _mint(minter, bri, RP_1M, REF);
        _pause(true);

        _transfer(bri, bri, mandiri, RP_1M);
        assertEq(hook.balanceOf(mandiri), RP_1M);
    }

    function test_onlyThePolicyAdministratorSetsOrLiftsThePause() public {
        address[5] memory others = [deployer, notary, minter, conversionRegistrar, bri];
        uint256 next = hook.policyVersion() + 1;
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setConversionPaused(next, true);
        }
        assertFalse(hook.conversionPaused());
    }

    function test_settingTheSameValueAgainChangesNothing() public {
        _pause(true);
        _pause(true);
        assertTrue(hook.conversionPaused());
    }

    /// Checkpoint 2 (contracts #5): the conversion pause is a policy change like any other (spec §6.2, AC-13.1): the next
    /// `policyVersion` exactly, in the `PolicyChanged` audit trail.
    function test_theConversionPauseIsAVersionedAuditedPolicyChange() public {
        uint256 next = hook.policyVersion() + 1;
        vm.expectEmit(address(hook));
        emit RdCoreHook.PolicyChanged(next, abi.encodeCall(RdCoreHook.setConversionPaused, (next, true)));
        _pause(true);
        assertEq(hook.policyVersion(), next);

        vm.prank(policyAdmin);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setConversionPaused(next, false);
        assertTrue(hook.conversionPaused());
    }

    /// Final review N1 (contract half): the hook pause is how BI contains a COMPROMISED RD (spec §5.11, §8.7, ADR-0021):
    /// while it is set no Conversion Reference of any kind is registered and no mint lands; voiding one stays open, since
    /// compensation is recovery.
    function test_whileTheHookIsPausedNoReferenceIsRegisteredAndNoMintLands() public {
        _register(REF, bri, RP_1M);
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setPaused(next, true);

        vm.startPrank(conversionRegistrar);
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        hook.registerConversionReference(
            keccak256("another"), RdCoreHook.ConversionType.ISSUANCE, bri, RP_1M, keccak256("rtgs")
        );
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        hook.registerCouponFundingReference(keccak256("coupon"), keccak256("event"), treasury, RP_1M, keccak256("rtgs"));
        vm.stopPrank();
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        _mint(minter, bri, RP_1M, REF);

        vm.prank(conversionRegistrar);
        hook.voidConversionReference(REF);
        assertEq(uint8(hook.conversionReference(REF).status), uint8(RdCoreHook.ReferenceStatus.VOIDED));
    }
}
