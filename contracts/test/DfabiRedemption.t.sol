// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {AwardPayments} from "../src/AwardPayments.sol";
import {CashflowModule} from "../src/CashflowModule.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {EntitlementBatch} from "../src/EntitlementBatch.sol";
import {AVAILABLE, BLOCKED, CORPORATE_ACTION, HOLD_TO_MATURITY, LOCK_DVP, RESTRICTED} from "../src/ISeriesModule.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Redemption: BI burns what the list holds and pays the holder in one Besu transaction, and takes units for no other
/// reason. BRI holds 6 units and Mandiri 4.
contract DfabiRedemptionTest is DfabiCoreHookBase {
    uint256 constant A = 6 * DENOMINATION;
    uint256 constant B = 4 * DENOMINATION;
    bytes32 constant RD_LOCK = "principal lock";
    bytes32 constant FIRST = bytes32(uint256(1));

    function setUp() public override {
        super.setUp();
        _deployTradable();
        _issue("award 1", bri, briRd, A);
        _issue("award 2", mandiri, mandiriRd, B);
    }

    function _paidAtom(address payer, address payee, uint256 amount, bytes32 entitlement)
        internal
        returns (address atom)
    {
        atom = _atom(SettlementDeadlineGuard.Kind.REDEMPTION, RD_LOCK, MATURITY + 7 days);
        _pay(atom, RD_LOCK, payer, payee, amount, entitlement);
    }

    function _mature() internal {
        vm.warp(MATURITY);
        _renew();
    }

    function test_theBurnAndThePaymentAreOneTransaction() public {
        _closeAndList(A, B);
        _mature();
        address atom = _paidAtom(treasury, briRd, A, FIRST);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(atom, abi.encodeCall(RestrictedAtom.execute, ()));
        _transition(notary, _redeemCall(bri, A, MATURITY_EVENT, atom));
        assertTrue(rdNoto.spent(RD_LOCK));
        assertEq(hook.totalSupply(), B);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), 0);
        assertTrue(module.entitlementOf(MATURITY_EVENT, FIRST).paid);
        assertEq(module.eventOf(MATURITY_EVENT).paid, A);
        _refused(
            notary, _redeemCall(bri, A, MATURITY_EVENT, atom), _err(CashflowModule.EntitlementAlreadyPaid.selector)
        );
    }

    function test_withoutThePaymentOfThisHolderNothingIsBurned() public {
        _closeAndList(A, B);
        _mature();
        bytes memory notPaid = _err(AwardPayments.NotPaid.selector);
        uint256 snapshot = vm.snapshotState();
        _refused(
            notary,
            _redeemCall(bri, A, MATURITY_EVENT, _atom(SettlementDeadlineGuard.Kind.REDEMPTION, RD_LOCK, MATURITY + 1)),
            notPaid
        );
        address[4] memory payers = [treasury, treasury, treasury, mandiriRd];
        address[4] memory payees = [briRd, mandiriRd, briRd, briRd];
        uint256[4] memory amounts = [A - 100, A, A, A];
        bytes32[4] memory ids = [FIRST, FIRST, bytes32(uint256(2)), FIRST];
        for (uint256 i; i < 4; i++) {
            vm.revertToState(snapshot);
            address wrong = _paidAtom(payers[i], payees[i], amounts[i], ids[i]);
            _refused(notary, _redeemCall(bri, A, MATURITY_EVENT, wrong), notPaid);
        }
    }

    function test_onlyTheRedeemerAndOnlyWhatTheListSays() public {
        bytes memory invalid = _err(CashflowModule.InvalidHoldings.selector);
        _refused(notary, _redeemCall(bri, A, MATURITY_EVENT, address(1)), invalid); // no list yet
        _closeAndList(A, B);
        _mature();
        address atom = _paidAtom(treasury, briRd, A, FIRST);
        _refused(notary, _redeemCall(bri, A - DENOMINATION, MATURITY_EVENT, atom), invalid);
        _refused(notary, _redeemCall(bri, 0, MATURITY_EVENT, atom), invalid);
        _refused(notary, _redeemCall(makeAddr("bca"), A, MATURITY_EVENT, atom), invalid);
        _refused(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onBurn,
                (servicer, bri, A, abi.encode(MATURITY_EVENT, atom, SALT), _prepared(NOTO_TRANSFER))
            ),
            _err(KeyRing.Unauthorized.selector)
        );
        vm.expectRevert(KeyRing.Unauthorized.selector);
        module.redeem(MATURITY_EVENT, bri, A);
    }

    function test_notBeforeTheMaturityDateOnBesu() public {
        _closeAndList(A, B);
        address atom = _paidAtom(treasury, briRd, A, FIRST);
        vm.warp(MATURITY - 1);
        _renew();
        _refused(notary, _redeemCall(bri, A, MATURITY_EVENT, atom), _err(SettlementDeadlineGuard.NotMatured.selector));
    }

    /// What a Series owes does not wait for an incident, for trading or for the bank's permission to trade.
    function test_aSuspendedSeriesStillRedeemsAnIneligibleHolder() public {
        _closeAndList(A, B);
        _mature();
        _setPaused(true);
        _setEligible(bri, false);
        _suspend(SERIES);
        _transition(notary, _redeemCall(bri, A, MATURITY_EVENT, _paidAtom(treasury, briRd, A, FIRST)));
        assertEq(hook.totalSupply(), B);
    }

    function test_aFrozenWalletWaitsAndACompromisedSeriesBurnsNothing() public {
        _closeAndList(A, B);
        _mature();
        address atom = _paidAtom(treasury, briRd, A, FIRST);
        _setFrozen(bri, true);
        _refused(notary, _redeemCall(bri, A, MATURITY_EVENT, atom), _err(DfabiCoreHook.WalletFrozen.selector));
        _setFrozen(bri, false);
        _setPaused(true);
        vm.prank(approver);
        hook.setStatus(AssetRegistry.Status.COMPROMISED, INSTRUCTION);
        _refused(notary, _redeemCall(bri, A, MATURITY_EVENT, atom), _err(DfabiCoreHook.StatusForbids.selector));
    }

    function test_atMaturityUnitsAreTakenFromEveryContainer() public {
        _moveUnits(bri, AVAILABLE, BLOCKED, DENOMINATION);
        _moveUnits(bri, AVAILABLE, RESTRICTED, DENOMINATION);
        _moveUnits(bri, AVAILABLE, HOLD_TO_MATURITY, 2 * DENOMINATION);
        assertEq(hook.holdingOf(bri), A);
        _closeAndList(A, B);
        assertEq(hook.holdingOf(bri), A);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(
            hook.containerOf(bri, BLOCKED) + hook.containerOf(bri, RESTRICTED)
                + hook.containerOf(bri, HOLD_TO_MATURITY),
            0
        );
    }

    /// A unit in an open lock cannot be set aside. It holds up nobody else: it is redeemed by an event of its own.
    function test_aUnitInAnOpenLockIsRedeemedByALaterEvent() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        EntitlementBatch.Entitlement[] memory list = _list(briRd, A, mandiriRd, B);
        CashflowModule.CashflowEvent memory ev = _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        CashflowModule.Holding[] memory holdings = _holdings(A, B);
        vm.prank(servicer);
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        module.registerEvent(ev, list, holdings, INSTRUCTION);

        list = _list(briRd, A - DENOMINATION, mandiriRd, B);
        ev = _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        _registerAs(servicer, ev, list, _holdings(A - DENOMINATION, B));

        _transition(notary, _backCall(bri, LOCK, bri, DENOMINATION));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, bri));
        _transition(notary, _settledCall(LOCK, _to(bri, DENOMINATION)));
        list = new EntitlementBatch.Entitlement[](1);
        list[0] = EntitlementBatch.Entitlement(FIRST, briRd, DENOMINATION);
        ev = _event("later", CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        holdings = new CashflowModule.Holding[](1);
        holdings[0] = CashflowModule.Holding(bri, DENOMINATION);
        _registerAs(servicer, ev, list, holdings);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
    }

    function test_anEarlyRedemptionRunsFromItsDateAndTakesAvailableUnitsOnly() public {
        EntitlementBatch.Entitlement[] memory list = new EntitlementBatch.Entitlement[](1);
        list[0] = EntitlementBatch.Entitlement(FIRST, briRd, DENOMINATION);
        CashflowModule.Holding[] memory holdings = new CashflowModule.Holding[](1);
        holdings[0] = CashflowModule.Holding(bri, DENOMINATION);
        CashflowModule.CashflowEvent memory ev = _event("put", CashflowModule.Kind.EARLY_REDEMPTION, ONE, list);
        (ev.price, ev.due) = (ONE, NOW + 60);
        _registerAs(servicer, ev, list, holdings);
        _moveUnits(bri, AVAILABLE, BLOCKED, A);
        vm.prank(approver);
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        module.registerEvent(ev, list, holdings, INSTRUCTION);
        _moveUnits(bri, BLOCKED, AVAILABLE, A);
        _registerAs(approver, ev, list, holdings);

        address atom = _paidAtom(treasury, briRd, DENOMINATION, FIRST);
        bytes memory call = _redeemCall(bri, DENOMINATION, "put", atom);
        _refused(notary, call, _err(SettlementDeadlineGuard.NotMatured.selector));
        vm.warp(NOW + 60);
        _transition(notary, call);
        assertEq(hook.totalSupply(), A + B - DENOMINATION);
        assertEq(uint8(hook.status()), uint8(AssetRegistry.Status.ACTIVE));
    }
}
