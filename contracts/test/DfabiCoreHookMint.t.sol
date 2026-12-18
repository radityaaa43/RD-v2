// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {DiscountModule} from "../src/DiscountModule.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Discount issuance: mint to `bi.custodian` against an approved Tranche (AC-07.1 at S2, spec §4.3).
contract DfabiCoreHookMintTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant SECOND_TRANCHE = keccak256("SRBI-2027-01/T2");
    uint256 constant CAP = 10 * DENOMINATION;
    uint256 constant AWARDED = 7 * DENOMINATION;

    function setUp() public override {
        super.setUp();
        _deployActive();
        vm.startPrank(policyAdmin);
        hook.approveTranche(TRANCHE, CAP, SERIES_CAP);
        hook.authorizeMint(TRANCHE, AWARDED);
        vm.stopPrank();
    }

    function test_theMinterMintsTheAuthorizedAmountToTheCustodian() public {
        INotoHooks.PreparedTransaction memory prepared = _prepared(NOTO_MINT);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, prepared.encodedCall);
        _mint(minter, custodian, AWARDED, TRANCHE);

        assertEq(hook.balanceOf(custodian), AWARDED);
        assertEq(hook.totalSupply(), AWARDED);
        assertTrue(module.tranche(TRANCHE).minted);
    }

    function test_aTrancheReferenceIsMintedOnlyOnce() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        vm.expectRevert(DiscountModule.AlreadyMinted.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);
    }

    function test_onlyTheMinterMints() public {
        address[5] memory others = [notary, custodian, policyAdmin, deployer, bri];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            _mint(others[i], custodian, AWARDED, TRANCHE);
        }
    }

    function test_aMintReachesOnlyTheCustodian() public {
        address[3] memory others = [bri, minter, notary];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(DfabiCoreHook.InvalidRecipient.selector);
            _mint(minter, others[i], AWARDED, TRANCHE);
        }
    }

    function test_aMintIsForExactlyTheAuthorizedAmount() public {
        vm.expectRevert(DiscountModule.AmountMismatch.selector);
        _mint(minter, custodian, AWARDED - DENOMINATION, TRANCHE);
        vm.expectRevert(DiscountModule.AmountMismatch.selector);
        _mint(minter, custodian, AWARDED + DENOMINATION, TRANCHE);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _mint(minter, custodian, AWARDED + 1, TRANCHE);
    }

    function test_aMintNeedsAnApprovedAndAuthorizedTranche() public {
        vm.expectRevert(DiscountModule.TrancheNotAuthorized.selector);
        _mint(minter, custodian, AWARDED, keccak256("unknown tranche"));

        vm.prank(policyAdmin);
        hook.approveTranche(SECOND_TRANCHE, CAP, SERIES_CAP);
        vm.expectRevert(DiscountModule.TrancheNotAuthorized.selector);
        _mint(minter, custodian, AWARDED, SECOND_TRANCHE);
    }

    function test_modifiedMintDataIsRefused() public {
        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.InvalidTrancheReference.selector);
        hook.onMint(minter, custodian, AWARDED, abi.encodePacked(TRANCHE, uint8(1)), _prepared(NOTO_MINT));
        vm.expectRevert(DfabiCoreHook.InvalidTrancheReference.selector);
        hook.onMint(minter, custodian, AWARDED, "", _prepared(NOTO_MINT));
        vm.expectRevert(DiscountModule.TrancheNotAuthorized.selector);
        hook.onMint(minter, custodian, AWARDED, abi.encode(TRANCHE ^ bytes32(uint256(1))), _prepared(NOTO_MINT));
        vm.stopPrank();
    }

    function test_theAuthorizedAmountStaysWithinTheTrancheCap() public {
        vm.startPrank(policyAdmin);
        hook.approveTranche(SECOND_TRANCHE, CAP, SERIES_CAP);
        vm.expectRevert(DiscountModule.CapExceeded.selector);
        hook.authorizeMint(SECOND_TRANCHE, CAP + DENOMINATION);
        vm.stopPrank();
    }

    function test_mintsStayWithinTheCumulativeCap() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        bytes32 third = keccak256("SRBI-2027-01/T3");
        vm.startPrank(policyAdmin);
        hook.approveTranche(SECOND_TRANCHE, CAP, SERIES_CAP);
        hook.authorizeMint(SECOND_TRANCHE, CAP);
        // A third Tranche whose cap fits, but whose authorized amount would pass the cumulative cap.
        hook.approveTranche(third, CAP, SERIES_CAP);
        hook.authorizeMint(third, 4 * DENOMINATION);
        vm.stopPrank();
        _mint(minter, custodian, CAP, SECOND_TRANCHE);
        vm.expectRevert(DiscountModule.CapExceeded.selector);
        _mint(minter, custodian, 4 * DENOMINATION, third);
    }

    function test_aTrancheCapIsFixedOnceApprovedAndNeverPassesTheCumulativeCap() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(DiscountModule.TrancheAlreadyApproved.selector);
        hook.approveTranche(TRANCHE, 2 * CAP, SERIES_CAP);
        vm.expectRevert(DiscountModule.InvalidTranche.selector);
        hook.approveTranche(SECOND_TRANCHE, SERIES_CAP + DENOMINATION, SERIES_CAP);
        vm.expectRevert(DiscountModule.AlreadyAuthorized.selector);
        hook.authorizeMint(TRANCHE, CAP);
        vm.stopPrank();
    }

    /// Reopening is [Extended] (AC-X.1): the first approved Tranche fixes the cumulative cap and nothing raises it.
    function test_theFirstTrancheFixesTheCumulativeCap() public {
        assertEq(module.cumulativeCap(), SERIES_CAP);
        vm.startPrank(policyAdmin);
        vm.expectRevert(DiscountModule.InvalidTranche.selector);
        hook.approveTranche(keccak256("reopening"), CAP, SERIES_CAP + DENOMINATION);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        hook.approveTranche(keccak256("odd cap"), CAP, SERIES_CAP + 1);
        vm.stopPrank();
    }

    function test_onlyThePolicyAdminApprovesAndAuthorizesTranches() public {
        address[4] memory others = [minter, notary, deployer, custodian];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.approveTranche(SECOND_TRANCHE, CAP, SERIES_CAP);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.authorizeMint(TRANCHE, AWARDED);
            vm.stopPrank();
        }
    }

    function test_aMintNeedsTheActiveStatus() public {
        AssetRegistry.Status[3] memory closed =
            [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED, AssetRegistry.Status.RETIRED];
        for (uint256 i; i < closed.length; i++) {
            vm.prank(policyAdmin);
            hook.setStatus(closed[i]);
            vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
            _mint(minter, custodian, AWARDED, TRANCHE);
        }
    }

    function test_theMinterNeverHoldsABalance() public {
        _mint(minter, custodian, AWARDED, TRANCHE);
        assertEq(hook.balanceOf(minter), 0);
        vm.prank(policyAdmin);
        hook.setEligible(minter, true);
        vm.prank(policyAdmin);
        hook.setMarketOpen(true);
        vm.prank(policyAdmin);
        hook.setEligible(custodian, true);
        vm.expectRevert(DfabiCoreHook.InvalidRecipient.selector);
        _transfer(custodian, custodian, minter, DENOMINATION);
    }
}
