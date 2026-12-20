// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {GuardFixture} from "./GuardFixture.sol";

contract SettlementDeadlineGuardTest is GuardFixture {
    uint64 constant D_REDEMPTION = MATURITY + 7 days;

    function _redeem() internal view {
        guard.checkAtom(SettlementDeadlineGuard.Kind.REDEMPTION, SERIES, RD, D_REDEMPTION, MATURITY);
    }

    function _secondary(uint64 dTrade, uint64 createdAt) internal view {
        guard.checkAtom(SettlementDeadlineGuard.Kind.SECONDARY, SERIES, RD, dTrade, createdAt);
    }

    // T23: t_maturity ≤ t_exec < D_redemption.
    function test_T23_redemptionIsRefusedBeforeTheMaturityDate() public {
        vm.warp(MATURITY - 1);
        vm.expectRevert(SettlementDeadlineGuard.NotMatured.selector);
        guard.checkRedemption(SERIES, 0);
        vm.warp(MATURITY);
        guard.checkRedemption(SERIES, 0);
    }

    /// A call or a put has a date of its own, whatever the maturity date says.
    function test_anEarlyRedemptionRunsFromItsOwnDate() public {
        vm.warp(CUTOFF - 1);
        vm.expectRevert(SettlementDeadlineGuard.NotMatured.selector);
        guard.checkRedemption(SERIES, CUTOFF);
        vm.warp(CUTOFF);
        guard.checkRedemption(SERIES, CUTOFF);
    }

    function test_T23_redemptionPassesFromTheMaturityDateUntilItsDeadline() public {
        vm.warp(MATURITY);
        _redeem();
        vm.warp(D_REDEMPTION - 1);
        _redeem();
    }

    function test_T23_redemptionIsRefusedAtItsDeadline() public {
        vm.warp(D_REDEMPTION);
        vm.expectRevert(SettlementDeadlineGuard.DeadlinePassed.selector);
        _redeem();
    }

    function test_T23_redemptionIsNotBoundedByTheTradingCutoff() public {
        vm.warp(MATURITY + 1);
        assertGt(block.timestamp, CUTOFF);
        _redeem();
    }

    function test_T23_redemptionIsRefusedWhileNoMaturityDateIsSet() public {
        _setMetadata(
            AssetRegistry.Metadata({
                tradingCutoff: CUTOFF, maturityDate: 0, freezeWindowStart: 0, freezeWindowEnd: 0, suspended: false
            })
        );
        vm.warp(MATURITY);
        vm.expectRevert(SettlementDeadlineGuard.NotMatured.selector);
        guard.checkRedemption(SERIES, 0);
    }

    // Primary Award attempt deadline: t_exec < D_trade, and nothing else of the Series' dates.
    function test_primaryAwardRunsUntilItsAttemptDeadline() public {
        vm.warp(FREEZE_START + 1); // inside the freeze window: does not apply to a Primary Award
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, SERIES, RD, FREEZE_START + 2, FREEZE_START);
        vm.warp(FREEZE_START + 2);
        vm.expectRevert(SettlementDeadlineGuard.DeadlinePassed.selector);
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, SERIES, RD, FREEZE_START + 2, FREEZE_START);
    }

    // Secondary DvP: t_exec < D_effective = min(D_trade, D_cutoff, D_freeze).
    function test_secondaryIsRefusedAtTheTradeDeadline() public {
        uint64 created = FREEZE_END + 1;
        vm.warp(created + 10);
        _secondary(created + 11, created);
        vm.warp(created + 11);
        vm.expectRevert(SettlementDeadlineGuard.DeadlinePassed.selector);
        _secondary(created + 11, created);
    }

    function test_secondaryIsRefusedAtTheTradingCutoff() public {
        vm.warp(CUTOFF - 1);
        _secondary(CUTOFF + 1 days, FREEZE_END);
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        _secondary(CUTOFF + 1 days, FREEZE_END);
    }

    function test_secondaryIsRefusedInsideTheFreezeWindow() public {
        vm.warp(FREEZE_START);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        _secondary(CUTOFF, FREEZE_START);
        vm.warp(FREEZE_END - 1);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        _secondary(CUTOFF, FREEZE_START);
    }

    // AC-09.3: a trade priced cum-coupon (created before the Record Date checkpoint) never settles after it,
    // even once the freeze window has ended.
    function test_AC_09_3_aCumCouponTradeNeverSettlesAfterTheRecordDateCheckpoint() public {
        uint64 created = FREEZE_START - 100;
        vm.warp(FREEZE_START - 1);
        _secondary(CUTOFF, created);
        vm.warp(FREEZE_END + 1);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        _secondary(CUTOFF, created);
    }

    function test_aTradeCreatedAfterTheFreezeWindowSettles() public {
        vm.warp(FREEZE_END + 1);
        _secondary(CUTOFF, FREEZE_END);
    }

    function test_withoutAFreezeWindowDFreezeIsNotApplied() public {
        _setMetadata(
            AssetRegistry.Metadata({
                tradingCutoff: CUTOFF,
                maturityDate: MATURITY,
                freezeWindowStart: 0,
                freezeWindowEnd: 0,
                suspended: false
            })
        );
        vm.warp(FREEZE_START + 1);
        _secondary(CUTOFF, 1);
    }

    /// A suspension is BI's stop that can be lifted: it holds every settlement, but not what a Series owes its holders.
    function test_aSuspendedSeriesSettlesNothingButRedemptions() public {
        bytes memory suspended = abi.encodeWithSelector(SettlementDeadlineGuard.InstanceSuspended.selector, SERIES);
        _suspend(SERIES);
        vm.warp(FREEZE_END + 1);
        vm.expectRevert(suspended);
        _secondary(CUTOFF, FREEZE_END);
        vm.expectRevert(suspended);
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, SERIES, RD, CUTOFF, FREEZE_END);
        vm.expectRevert(suspended);
        guard.checkTransfer(SERIES);
        vm.expectRevert(suspended);
        guard.checkMint(SERIES, CUTOFF);
        vm.warp(MATURITY);
        _redeem();
        guard.checkRedemption(SERIES, 0);
        _suspend(RD);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceSuspended.selector, RD));
        _redeem();
    }

    // B-COMP: every atom of a COMPROMISED instance, on either leg, is refused.
    function test_B_COMP_everyAtomOfACompromisedInstanceIsRefused() public {
        vm.warp(MATURITY);
        _compromise(SERIES);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        _redeem();
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, SERIES, RD, MATURITY + 1, MATURITY);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        guard.checkRedemption(SERIES, 0);
    }

    function test_B_COMP_aCompromisedRdInstanceRefusesThePaymentLeg() public {
        vm.warp(FREEZE_END + 1);
        _compromise(RD);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, RD));
        _secondary(CUTOFF, FREEZE_END);
    }

    function test_anUnregisteredInstanceIsRefused() public {
        bytes32 unknown = keccak256("unknown");
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceNotRegistered.selector, unknown));
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, unknown, RD, 10, 1);
    }

    // FoP, from the DFABI hook: t_exec < D_cutoff and outside the freeze window.
    function test_fopIsRefusedAtTheTradingCutoffAndInsideTheFreezeWindow() public {
        vm.warp(FREEZE_START - 1);
        guard.checkTransfer(SERIES);
        vm.warp(FREEZE_START);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        guard.checkTransfer(SERIES);
        vm.warp(FREEZE_END);
        guard.checkTransfer(SERIES);
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        guard.checkTransfer(SERIES);
    }

    function test_fopIsRefusedForAnUnregisteredOrCompromisedSeries() public {
        bytes32 unknown = keccak256("unknown");
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceNotRegistered.selector, unknown));
        guard.checkTransfer(unknown);
        _compromise(SERIES);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        guard.checkTransfer(SERIES);
    }

    /// Final review (open-gaps): a RETIRED Series is at its business end of life (spec §5.11): no atom and no FoP.
    function test_aRetiredSeriesRefusesEveryAtomAndEveryTransfer() public {
        _compromise(SERIES);
        vm.prank(registrar);
        registry.setStatus(SERIES, AssetRegistry.Status.RETIRED);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceRetired.selector, SERIES));
        guard.checkAtom(SettlementDeadlineGuard.Kind.PRIMARY, SERIES, RD, 10, 1);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceRetired.selector, SERIES));
        guard.checkTransfer(SERIES);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceRetired.selector, SERIES));
        guard.checkMint(SERIES, CUTOFF + 1);
    }

    /// Final review (open-gaps): the DFABI mint checks Besu time too: no mint from the trading cutoff on (spec
    /// §5.11), whatever BI's scheduler thinks. A freeze window does not stop it.
    function test_aMintIsRefusedFromTheTradingCutoffOnBesuTime() public {
        vm.warp(FREEZE_START);
        guard.checkMint(SERIES, CUTOFF + 1);
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        guard.checkMint(SERIES, CUTOFF + 1);
        _compromise(SERIES);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        guard.checkMint(SERIES, CUTOFF + 1);
    }

    /// An Award is issued only before its deadline, the one its atom has too.
    function test_aMintIsRefusedFromTheDeadlineOfItsAward() public {
        vm.warp(FREEZE_START);
        guard.checkMint(SERIES, FREEZE_START + 1);
        vm.expectRevert(SettlementDeadlineGuard.DeadlinePassed.selector);
        guard.checkMint(SERIES, FREEZE_START);
    }
}
