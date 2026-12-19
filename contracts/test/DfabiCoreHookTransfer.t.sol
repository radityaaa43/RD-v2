// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Distribution and secondary transfer through the hook (spec §4.3, §5.7, §6.1): eligibility, freeze, pause,
/// Denomination, lifecycle and market status, ownership and spendability, the public settlement guard, and the mirror.
contract DfabiCoreHookTransferTest is DfabiCoreHookBase {
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    /// Before the freeze window, the trading cutoff and the maturity date.
    uint64 constant TRADING_TIME = 500_000;

    function setUp() public override {
        super.setUp();
        vm.warp(TRADING_TIME);
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, 4 * DENOMINATION);
    }

    function test_theMirrorSeparatesCustodianInventoryFromCirculatingSupply() public view {
        assertEq(hook.totalSupply(), AWARDED);
        assertEq(hook.custodianInventory(), 6 * DENOMINATION);
        assertEq(hook.circulatingSupply(), 4 * DENOMINATION);
    }

    function test_aBankTransfersItsOwnDfabiAfterTheGuardCheck() public {
        INotoHooks.PreparedTransaction memory prepared = _prepared(NOTO_TRANSFER);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(
            address(guard), abi.encodeCall(SettlementDeadlineGuard.checkTransfer, (SERIES))
        );
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, prepared.encodedCall);
        _transfer(bri, bri, mandiri, DENOMINATION);

        assertEq(hook.balanceOf(bri), 3 * DENOMINATION);
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
        assertEq(hook.circulatingSupply(), 4 * DENOMINATION);
    }

    function test_aTransferPastTheTradingCutoffRevertsInTheSameTransaction() public {
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);
        assertEq(hook.balanceOf(bri), 4 * DENOMINATION);
    }

    function test_aTransferInsideAFreezeWindowRevertsInTheSameTransaction() public {
        vm.warp(FREEZE_START);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);

        vm.warp(FREEZE_END);
        _transfer(bri, bri, mandiri, DENOMINATION);
    }

    function test_aForgedSenderCannotMoveAnotherWalletsHolding() public {
        address[5] memory forgers = [mandiri, custodian, minter, notary, policyAdmin];
        for (uint256 i; i < forgers.length; i++) {
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            _transfer(forgers[i], bri, mandiri, DENOMINATION);
        }
    }

    function test_aWalletMovesOnlyWhatItHolds() public {
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _transfer(bri, bri, mandiri, 5 * DENOMINATION);
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _transfer(mandiri, mandiri, bri, DENOMINATION);
    }

    function test_transfersMoveDenominationMultiplesOnly() public {
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _transfer(bri, bri, mandiri, DENOMINATION / 2);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _transfer(bri, bri, mandiri, DENOMINATION + 1);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _transfer(bri, bri, mandiri, 0);
    }

    function test_sellerAndBuyerMustBeEligible() public {
        address bca = makeAddr("bca.dfabi.holding");
        vm.expectRevert(DfabiCoreHook.NotEligible.selector);
        _transfer(bri, bri, bca, DENOMINATION);

        vm.prank(policyAdmin);
        hook.setEligible(_v(), bri, false);
        vm.expectRevert(DfabiCoreHook.NotEligible.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);
    }

    function test_aFrozenWalletNeitherSendsNorReceives() public {
        vm.prank(policyAdmin);
        hook.setFrozen(_v(), mandiri, true);
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);

        vm.prank(policyAdmin);
        hook.setFrozen(_v(), bri, true);
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _transfer(bri, bri, custodian, DENOMINATION);
    }

    function test_aPausedSeriesRefusesTransfers() public {
        vm.prank(policyAdmin);
        hook.setPaused(_v(), true);
        vm.expectRevert(DfabiCoreHook.SeriesPaused.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);
    }

    function test_aClosedMarketRefusesTransfers() public {
        vm.prank(policyAdmin);
        hook.setMarketOpen(_v(), false);
        vm.expectRevert(DfabiCoreHook.MarketClosed.selector);
        _transfer(bri, bri, mandiri, DENOMINATION);
    }

    /// `RETIRED` needs zero supply; SeriesLifecycle.t.sol covers it.
    function test_transfersNeedTheActiveStatus() public {
        AssetRegistry.Status[3] memory closed =
            [AssetRegistry.Status.TRADING_CLOSED, AssetRegistry.Status.MATURED, AssetRegistry.Status.COMPROMISED];
        for (uint256 i; i < closed.length; i++) {
            vm.prank(policyAdmin);
            hook.setStatus(closed[i]);
            vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
            _transfer(bri, bri, mandiri, DENOMINATION);
        }
    }

    function test_theLifecycleNeverReturnsToActiveAndRetirementIsFinal() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.InvalidStatus.selector);
        hook.setStatus(AssetRegistry.Status.ACTIVE);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.expectRevert(DfabiCoreHook.InvalidStatus.selector);
        hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
        // Supply is outstanding: a COMPROMISED Series retires only once it is zero (SeriesLifecycle.t.sol).
        vm.expectRevert(DfabiCoreHook.SupplyOutstanding.selector);
        hook.setStatus(AssetRegistry.Status.RETIRED);
        vm.expectRevert(DfabiCoreHook.InvalidStatus.selector);
        hook.setStatus(AssetRegistry.Status.MATURED);
        vm.stopPrank();
    }

    function test_onlyThePolicyAdminChangesPolicy() public {
        address[5] memory others = [minter, notary, deployer, custodian, bri];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.setEligible(_v(), others[i], true);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.setFrozen(_v(), bri, false);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.setPaused(_v(), false);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.setMarketOpen(_v(), true);
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
            vm.stopPrank();
        }
    }

    /// Final review (final-spec-dfabi-primary (c)2): `bi.custodian` never sends DFABI with a plain transfer, which has no
    /// RD leg. Its inventory leaves only as a Primary Award leg, so M = N_s + N_b holds (spec §5.6).
    function test_theCustodianNeverSendsWithoutAnRdLeg() public {
        vm.expectRevert(DfabiCoreHook.InventoryTransfer.selector);
        _transfer(custodian, custodian, mandiri, DENOMINATION);
    }

    /// Final review (c)5: a locked Award leg is still issuer inventory, never circulating supply (spec §5.6).
    function test_aLockedAwardLegIsNotCirculatingSupply() public {
        vm.prank(notary);
        hook.onLock(
            custodian,
            keccak256("award leg"),
            custodian,
            2 * DENOMINATION,
            "",
            _prepared(bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)")))
        );
        assertEq(hook.circulatingSupply(), 4 * DENOMINATION);
        assertEq(hook.custodianInventory(), 4 * DENOMINATION, "the spendable inventory");
    }
}
