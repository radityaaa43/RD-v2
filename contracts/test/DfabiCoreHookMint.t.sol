// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {TrancheModule} from "../src/TrancheModule.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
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
        hook.approveTranche(_v(), TRANCHE, CAP, SERIES_CAP);
        hook.authorizeMint(_v(), TRANCHE, AWARDED);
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
        vm.expectRevert(TrancheModule.AlreadyMinted.selector);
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
        vm.expectRevert(TrancheModule.AmountMismatch.selector);
        _mint(minter, custodian, AWARDED - DENOMINATION, TRANCHE);
        vm.expectRevert(TrancheModule.AmountMismatch.selector);
        _mint(minter, custodian, AWARDED + DENOMINATION, TRANCHE);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _mint(minter, custodian, AWARDED + 1, TRANCHE);
    }

    /// Core scope holds one Tranche per Series (decisions of 2026-12-18): the policy boundary refuses a second one, whatever
    /// its reference or cap; a reopening is [Extended].
    function test_aSeriesHoldsOneTranche() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(TrancheModule.TrancheAlreadyApproved.selector);
        hook.approveTranche(_v(), SECOND_TRANCHE, CAP, SERIES_CAP);
        vm.expectRevert(TrancheModule.TrancheAlreadyApproved.selector);
        hook.approveTranche(_v(), SECOND_TRANCHE, DENOMINATION, SERIES_CAP);
        vm.stopPrank();
    }

    function test_aMintNeedsAnApprovedAndAuthorizedTranche() public {
        vm.expectRevert(TrancheModule.TrancheNotAuthorized.selector);
        _mint(minter, custodian, AWARDED, keccak256("unknown tranche"));

        _approvedOnly(TRANCHE, CAP);
        vm.expectRevert(TrancheModule.TrancheNotAuthorized.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);
    }

    /// A fresh active Series whose one Tranche is approved but not yet authorized.
    function _approvedOnly(bytes32 ref, uint256 cap) internal {
        super.setUp();
        _deployActive();
        vm.prank(policyAdmin);
        hook.approveTranche(_v(), ref, cap, SERIES_CAP);
    }

    function test_modifiedMintDataIsRefused() public {
        vm.startPrank(notary);
        vm.expectRevert(DfabiCoreHook.InvalidTrancheReference.selector);
        hook.onMint(minter, custodian, AWARDED, abi.encodePacked(TRANCHE, uint8(1)), _prepared(NOTO_MINT));
        vm.expectRevert(DfabiCoreHook.InvalidTrancheReference.selector);
        hook.onMint(minter, custodian, AWARDED, "", _prepared(NOTO_MINT));
        vm.expectRevert(TrancheModule.TrancheNotAuthorized.selector);
        hook.onMint(minter, custodian, AWARDED, abi.encode(TRANCHE ^ bytes32(uint256(1))), _prepared(NOTO_MINT));
        vm.stopPrank();
    }

    function test_theAuthorizedAmountStaysWithinTheTrancheCap() public {
        _approvedOnly(TRANCHE, CAP);
        vm.prank(policyAdmin);
        vm.expectRevert(TrancheModule.CapExceeded.selector);
        hook.authorizeMint(_v(), TRANCHE, CAP + DENOMINATION);
    }

    /// The mint authorization is locked once given: a second one is refused, whatever its amount.
    function test_aTrancheCapIsFixedOnceApprovedAndItsMintAuthorizedOnce() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(TrancheModule.TrancheAlreadyApproved.selector);
        hook.approveTranche(_v(), TRANCHE, 2 * CAP, SERIES_CAP);
        vm.expectRevert(TrancheModule.AlreadyAuthorized.selector);
        hook.authorizeMint(_v(), TRANCHE, CAP);
        vm.expectRevert(TrancheModule.AlreadyAuthorized.selector);
        hook.authorizeMint(_v(), TRANCHE, AWARDED);
        vm.stopPrank();
    }

    /// The first Tranche's cap never passes the cumulative cap it fixes; a reopening is [Extended] (AC-X.1).
    function test_theFirstTrancheFixesTheCumulativeCap() public {
        assertEq(module.cumulativeCap(), SERIES_CAP);
        vm.startPrank(policyAdmin);
        vm.expectRevert(TrancheModule.TrancheAlreadyApproved.selector);
        hook.approveTranche(_v(), keccak256("reopening"), CAP, SERIES_CAP + DENOMINATION);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        hook.approveTranche(_v(), keccak256("odd cap"), CAP, SERIES_CAP + 1);
        vm.stopPrank();

        super.setUp();
        _deployActive();
        vm.prank(policyAdmin);
        vm.expectRevert(TrancheModule.InvalidTranche.selector);
        hook.approveTranche(_v(), TRANCHE, SERIES_CAP + DENOMINATION, SERIES_CAP);
    }

    function test_onlyThePolicyAdminApprovesAndAuthorizesTranches() public {
        address[4] memory others = [minter, notary, deployer, custodian];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.approveTranche(_v(), SECOND_TRANCHE, CAP, SERIES_CAP);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.authorizeMint(_v(), TRANCHE, AWARDED);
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
        hook.setEligible(_v(), minter, true);
        vm.prank(policyAdmin);
        hook.setMarketOpen(_v(), true);
        vm.prank(policyAdmin);
        hook.setEligible(_v(), custodian, true);
        vm.prank(policyAdmin);
        hook.setEligible(_v(), bri, true);
        _distribute(bri, DENOMINATION);
        vm.expectRevert(DfabiCoreHook.InvalidRecipient.selector);
        _transfer(bri, bri, minter, DENOMINATION);
    }

    /// Final review N1 (contract half): no mint lands while the Series' hook is paused, BI's containment of a COMPROMISED
    /// instance (spec §5.11, §8.7, ADR-0021), nor once the Series is COMPROMISED.
    function test_aMintIsRefusedWhileThePauseIsSetOrTheSeriesIsCompromised() public {
        vm.prank(policyAdmin);
        hook.setPaused(_v(), true);
        vm.expectRevert(DfabiCoreHook.SeriesPaused.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);

        vm.startPrank(policyAdmin);
        hook.setPaused(_v(), false);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.stopPrank();
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);
    }

    /// Final review (open-gaps): the mint calls the public settlement guard in the same Besu transaction, so a mint
    /// from the trading cutoff on reverts on Besu time (spec §5.11).
    function test_aMintFromTheTradingCutoffRevertsOnBesuTime() public {
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(
            address(guard), abi.encodeCall(SettlementDeadlineGuard.checkMint, (SERIES))
        );
        _mint(minter, custodian, AWARDED, TRANCHE);
        assertEq(hook.totalSupply(), AWARDED);
    }

    function test_noMintFromTheTradingCutoff() public {
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        _mint(minter, custodian, AWARDED, TRANCHE);
    }
}
