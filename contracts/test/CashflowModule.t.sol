// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {CashflowModule} from "../src/CashflowModule.sol";
import {EntitlementBatch} from "../src/EntitlementBatch.sol";
import {CORPORATE_ACTION} from "../src/ISeriesModule.sol";
import {HookModule} from "../src/HookModule.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// What a Series pays (spec §5.9, §5.10), for every kind of security: interest, instalments, capitalised interest,
/// write-downs and redemptions. BRI holds 6 units and Mandiri 4.
contract CashflowModuleTest is DfabiCoreHookBase {
    uint256 constant A = 6 * DENOMINATION;
    uint256 constant B = 4 * DENOMINATION;
    bytes32 constant EVENT = "event 1";

    EntitlementBatch.Entitlement[] nobody;
    CashflowModule.Holding[] none;

    function setUp() public override {
        super.setUp();
        _deployTradable();
        _issue("award 1", bri, briRd, A);
        _issue("award 2", mandiri, mandiriRd, B);
    }

    function _registerRefused(
        address caller,
        CashflowModule.CashflowEvent memory ev,
        EntitlementBatch.Entitlement[] memory list,
        CashflowModule.Holding[] memory holdings,
        bytes4 err
    ) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        module.registerEvent(ev, list, holdings, INSTRUCTION);
    }

    /// Interest of any amount, per holder: the module knows no rate.
    function _interest(bytes32 id, uint256 a, uint256 b)
        internal
        view
        returns (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list)
    {
        list = _list(briRd, a, mandiriRd, b);
        ev = _event(id, CashflowModule.Kind.INTEREST, module.factor(), list);
    }

    function _instalment(bytes32 id, uint256 factorAfter, uint256 a, uint256 b)
        internal
        view
        returns (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list)
    {
        list = _list(briRd, a, mandiriRd, b);
        ev = _event(id, CashflowModule.Kind.PRINCIPAL, factorAfter, list);
    }

    function _record(bytes32 id, uint256 entitlement) internal {
        vm.prank(servicer);
        module.recordEntitlementPayment(id, bytes32(entitlement));
    }

    function test_interestOfAnyAmountIsRegisteredAndPaidOnce() public {
        uint256[3] memory bps = [uint256(150), 162, 141];
        for (uint256 i; i < 3; i++) {
            bytes32 id = bytes32(i + 1);
            (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
                _interest(id, A * bps[i] / 10_000, B * bps[i] / 10_000);
            _registerAs(servicer, ev, list, none);
            _record(id, 1);
            assertTrue(module.entitlementOf(id, bytes32(uint256(1))).paid);
            assertEq(module.eventOf(id).paid, A * bps[i] / 10_000);
            vm.expectRevert(CashflowModule.EntitlementAlreadyPaid.selector);
            vm.prank(servicer);
            module.recordEntitlementPayment(id, bytes32(uint256(1)));
        }
        assertEq(module.factor(), ONE);
        vm.expectRevert(CashflowModule.UnknownEntitlement.selector);
        vm.prank(servicer);
        module.recordEntitlementPayment(bytes32(uint256(1)), "unknown");
        vm.expectRevert(KeyRing.Unauthorized.selector);
        module.recordEntitlementPayment(bytes32(uint256(1)), bytes32(uint256(2)));
    }

    function test_onlyTheServicerRegistersAndOnlyWhatTheListProduces() public {
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _interest(EVENT, RP, RP);
        _registerRefused(policyAdmin, ev, list, none, KeyRing.Unauthorized.selector);
        _registerRefused(approver, ev, list, none, KeyRing.Unauthorized.selector);
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.InvalidHoldings.selector);
        ev.commitment = "wrong";
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidCommitment.selector);
        _registerRefused(servicer, ev, nobody, none, CashflowModule.InvalidEntitlements.selector);
        list[1].entitlementId = list[0].entitlementId;
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidEntitlements.selector);
        (ev, list) = _interest(EVENT, 0, RP);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidEntitlements.selector);
        (ev, list) = _interest(0, RP, RP);
        _registerRefused(servicer, ev, list, none, CashflowModule.StaleBatchVersion.selector);
        (ev, list) = _interest(EVENT, RP, RP);
        list[0].beneficiary = address(0);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidEntitlements.selector);
    }

    /// The servicer decides when and how much, another key to whom.
    function test_onlyTheRegisteredWalletOfAHolderIsPaid() public {
        address stranger = makeAddr("a wallet of the servicer");
        EntitlementBatch.Entitlement[] memory list = _list(briRd, 4 * RP, stranger, 5 * RP);
        CashflowModule.CashflowEvent memory ev = _event(EVENT, CashflowModule.Kind.INTEREST, module.factor(), list);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidEntitlements.selector);

        // A redemption pays each holder's own Wallet, not another registered one.
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        list = _list(mandiriRd, A, briRd, B);
        ev = _event(EVENT, CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.InvalidPayee.selector);
    }

    function test_aReplacedWalletIsPaidNoMore() public {
        address replacement = makeAddr("mandiri.rd.new");
        _setPayee(mandiri, replacement);
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
            _interest(EVENT, 4 * RP, 5 * RP);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidEntitlements.selector);
        // A Wallet that is paid for two holders stays while one of them has it.
        _setPayee(bri, replacement);
        _setPayee(bri, address(0));
        list = _list(replacement, 4 * RP, replacement, 5 * RP);
        ev = _event(EVENT, CashflowModule.Kind.INTEREST, module.factor(), list);
        _registerAs(servicer, ev, list, none);
    }

    function test_onlyThePolicyAdminSaysWhoIsPaidOrSuspended() public {
        address[4] memory others = [servicer, approver, minter, bri];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(HookModule.Unauthorized.selector);
            module.setPayee(bri, others[i], INSTRUCTION);
            vm.expectRevert(HookModule.Unauthorized.selector);
            module.setSuspended(bri, false, INSTRUCTION);
            vm.stopPrank();
        }
        address[2] memory refused = [treasury, servicer];
        vm.startPrank(policyAdmin);
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(CashflowModule.InvalidPayee.selector);
            module.setPayee(bri, refused[i], INSTRUCTION);
        }
        vm.expectRevert(CashflowModule.InvalidPayee.selector);
        module.setPayee(address(0), briRd, INSTRUCTION);
        vm.stopPrank();
    }

    /// A suspended bank starts nothing, and loses nothing it is owed.
    function test_aSuspendedHolderIsStillPaidAndRedeemed() public {
        _setSuspended(bri, true);
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
            _interest(EVENT, 4 * RP, 5 * RP);
        _registerAs(servicer, ev, list, none);
        _record(EVENT, 1);
        _closeAndList(A, B);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
    }

    function test_interestChangesNoPrincipalAndHasNoDateOfItsOwn() public {
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _interest(EVENT, RP, RP);
        ev.factorAfter = ONE - 1;
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidFactor.selector);
        ev.factorAfter = ONE;
        ev.due = NOW;
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidDate.selector);
        ev.due = 0;
        ev.kind = CashflowModule.Kind.NONE;
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidFactor.selector);
    }

    function test_aCorrectionKeepsTheEventAndListsOnlyWhatIsUnpaid() public {
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _interest(EVENT, RP, RP);
        _registerAs(servicer, ev, list, none);
        _record(EVENT, 1);
        ev.batchVersion = 2;
        _registerRefused(servicer, ev, list, none, CashflowModule.EntitlementAlreadyPaid.selector);

        EntitlementBatch.Entitlement[] memory rest = new EntitlementBatch.Entitlement[](1);
        rest[0] = EntitlementBatch.Entitlement(bytes32(uint256(3)), mandiriRd, 2 * RP);
        ev.commitment = this.commitmentOf(EVENT, rest);
        ev.batchVersion = 3;
        _registerRefused(servicer, ev, rest, none, CashflowModule.StaleBatchVersion.selector);
        ev.batchVersion = 2;
        ev.checkpoint = 43;
        _registerRefused(servicer, ev, rest, none, CashflowModule.EventBindingMismatch.selector);
        ev.checkpoint = 42;
        ev.termsReference = "other terms";
        _registerRefused(servicer, ev, rest, none, CashflowModule.EventBindingMismatch.selector);
        ev.termsReference = "terms";
        _registerAs(servicer, ev, rest, none);
        // The entitlement the correction left out is no longer payable; the new one is.
        vm.expectRevert(CashflowModule.UnknownEntitlement.selector);
        vm.prank(servicer);
        module.recordEntitlementPayment(EVENT, bytes32(uint256(2)));
        _record(EVENT, 3);
        assertEq(module.eventOf(EVENT).paid, 3 * RP);
    }

    function test_instalmentsAddUpToWhatTheFactorLost() public {
        uint256 after_ = ONE * 3 / 4;
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
            _instalment(EVENT, after_, A / 4, B / 2);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidAmount.selector);
        (ev, list) = _instalment(EVENT, after_, A / 4, B / 8);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidAmount.selector);
        (ev, list) = _instalment(EVENT, ONE, A / 4, B / 4);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidFactor.selector);
        // The last of the principal is a redemption, so that no unit stays behind.
        (ev, list) = _instalment(EVENT, 0, A, B);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidFactor.selector);
        (ev, list) = _instalment(EVENT, after_, A / 4 + RP, B / 4); // rounded per bank
        _registerAs(servicer, ev, list, none);
        assertEq(module.factor(), after_);
        (ev, list) = _instalment("event 2", ONE / 2, A / 4, B / 4);
        _registerAs(servicer, ev, list, none);
        assertEq(module.factor(), ONE / 2);
    }

    function test_aCorrectedInstalmentCountsWhatWasPaidAndLowersTheFactorOnce() public {
        uint256 after_ = ONE * 3 / 4;
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
            _instalment(EVENT, after_, A / 4, B / 4);
        _registerAs(servicer, ev, list, none);
        _record(EVENT, 1);
        EntitlementBatch.Entitlement[] memory rest = new EntitlementBatch.Entitlement[](1);
        rest[0] = EntitlementBatch.Entitlement(bytes32(uint256(2)), mandiriRd, B / 8);
        ev.batchVersion = 2;
        ev.commitment = this.commitmentOf(EVENT, rest);
        _registerRefused(servicer, ev, rest, none, CashflowModule.InvalidAmount.selector);
        rest[0].amount = B / 4;
        ev.commitment = this.commitmentOf(EVENT, rest);
        ev.factorAfter = ONE / 2;
        _registerRefused(servicer, ev, rest, none, CashflowModule.EventBindingMismatch.selector);
        ev.factorAfter = after_;
        _registerAs(servicer, ev, rest, none);
        assertEq(module.factor(), after_);
    }

    function test_capitalisedInterestRaisesThePrincipalAndPaysNobody() public {
        CashflowModule.CashflowEvent memory ev =
            _event(EVENT, CashflowModule.Kind.CAPITALISATION, ONE * 105 / 100, nobody);
        _registerRefused(
            servicer, ev, _list(briRd, RP, mandiriRd, RP), none, CashflowModule.InvalidEntitlements.selector
        );
        _registerRefused(servicer, ev, nobody, _holdings(A, B), CashflowModule.InvalidEntitlements.selector);
        ev.factorAfter = ONE;
        _registerRefused(servicer, ev, nobody, none, CashflowModule.InvalidFactor.selector);
        ev.factorAfter = ONE * 105 / 100;
        _registerAs(servicer, ev, nobody, none);
        assertEq(module.factor(), ONE * 105 / 100);
        ev.batchVersion = 2;
        _registerRefused(servicer, ev, nobody, none, CashflowModule.StaleBatchVersion.selector);
    }

    function test_aWriteDownNeedsTwoKeysOnTheSameTerms() public {
        CashflowModule.CashflowEvent memory ev = _event(EVENT, CashflowModule.Kind.WRITE_DOWN, ONE / 2, nobody);
        _registerRefused(approver, ev, nobody, none, CashflowModule.NotProposed.selector);
        _registerRefused(minter, ev, nobody, none, KeyRing.Unauthorized.selector);
        _registerAs(servicer, ev, nobody, none);
        assertEq(module.factor(), ONE); // proposed only
        CashflowModule.CashflowEvent memory other = _event(EVENT, CashflowModule.Kind.WRITE_DOWN, ONE / 4, nobody);
        _registerRefused(approver, other, nobody, none, CashflowModule.NotProposed.selector);
        _registerAs(approver, ev, nobody, none);
        assertEq(module.factor(), ONE / 2);
        assertEq(module.proposals(EVENT), 0);
        other = _event("event 2", CashflowModule.Kind.WRITE_DOWN, 0, nobody);
        _registerAs(servicer, other, nobody, none);
        _registerRefused(approver, other, nobody, none, CashflowModule.InvalidFactor.selector);
    }

    // ---- Redemptions ----

    function _maturity(uint256 payA, uint256 payB)
        internal
        view
        returns (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list)
    {
        list = _list(briRd, payA, mandiriRd, payB);
        ev = _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, module.factor(), list);
        ev.price = ONE;
    }

    function test_theMaturityListHoldsEachHolderOnceWhenTradingIsClosed() public {
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _maturity(A, B);
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.StatusForbids.selector);
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        _registerRefused(servicer, ev, list, none, CashflowModule.InvalidHoldings.selector);
        _registerRefused(servicer, ev, list, _holdings(A, 0), CashflowModule.InvalidHoldings.selector);
        CashflowModule.Holding[] memory twice = _holdings(A, B);
        twice[1].holder = bri;
        (CashflowModule.CashflowEvent memory same, EntitlementBatch.Entitlement[] memory paidTwice) = _maturity(A, B);
        paidTwice[1].beneficiary = briRd;
        same.commitment = this.commitmentOf(MATURITY_EVENT, paidTwice);
        _registerRefused(servicer, same, paidTwice, twice, CashflowModule.InvalidHoldings.selector);
        _registerAs(servicer, ev, list, _holdings(A, B));
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(module.redemptionOf(MATURITY_EVENT, mandiri).nominal, B);
    }

    function test_aHolderIsOwedItsOutstandingPrincipalAtTheEventsPrice() public {
        (CashflowModule.CashflowEvent memory half, EntitlementBatch.Entitlement[] memory part) =
            _instalment(EVENT, ONE / 2, A / 2, B / 2);
        _registerAs(servicer, half, part, none);
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _maturity(A, B);
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.InvalidAmount.selector);
        ev.price = 2 * ONE; // an index doubled the principal
        _registerAs(servicer, ev, list, _holdings(A, B));
        _registerAs(approver, ev, list, _holdings(A, B));
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
    }

    /// The servicer alone redeems at par only: at any other price the holders would get what one key says.
    function test_aRedemptionOffParNeedsTwoKeys() public {
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) =
            _maturity(A / 100, B / 100);
        ev.price = ONE / 100;
        _registerRefused(approver, ev, list, _holdings(A, B), CashflowModule.NotProposed.selector);
        _registerAs(servicer, ev, list, _holdings(A, B));
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), 0); // proposed only
        vm.expectRevert();
        vm.prank(address(hook));
        module.redeem(MATURITY_EVENT, bri, A);
        ev.price = ONE / 50; // not what was proposed
        _registerRefused(approver, ev, list, _holdings(A, B), CashflowModule.NotProposed.selector);
        ev.price = ONE / 100;
        _registerAs(approver, ev, list, _holdings(A, B));
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), A);
    }

    function test_aRedemptionIsCorrectedInWhoIsPaidNeverInWhatIsRedeemed() public {
        _closeAndList(A, B);
        address other = makeAddr("mandiri.rd.new");
        EntitlementBatch.Entitlement[] memory list = _list(briRd, A, other, B);
        CashflowModule.CashflowEvent memory ev = _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        ev.batchVersion = 2;
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.InvalidEntitlements.selector);
        _setPayee(mandiri, other);
        _registerRefused(servicer, ev, list, _holdings(B, A), CashflowModule.InvalidHoldings.selector);
        _registerAs(servicer, ev, list, _holdings(A, B));
        assertEq(hook.containerOf(mandiri, CORPORATE_ACTION), B); // set aside once
        assertEq(module.entitlementOf(MATURITY_EVENT, bytes32(uint256(2))).beneficiary, other);
        // What ends a holding is recorded by the burn, never by hand.
        vm.expectRevert(CashflowModule.UnknownEntitlement.selector);
        vm.prank(servicer);
        module.recordEntitlementPayment(MATURITY_EVENT, bytes32(uint256(1)));
    }

    function test_aRedeemedHolderIsNotListedAgainUnderAnotherEntitlement() public {
        _closeAndList(A, B);
        vm.prank(address(hook));
        module.redeem(MATURITY_EVENT, bri, A);
        EntitlementBatch.Entitlement[] memory list = _list(briRd, A, mandiriRd, B);
        (list[0].entitlementId, list[1].entitlementId) = (bytes32(uint256(3)), bytes32(uint256(4)));
        CashflowModule.CashflowEvent memory ev = _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, ONE, list);
        ev.price = ONE;
        ev.batchVersion = 2;
        _registerRefused(servicer, ev, list, _holdings(A, B), CashflowModule.InvalidHoldings.selector);
    }

    function _put(uint64 due)
        internal
        view
        returns (
            CashflowModule.CashflowEvent memory ev,
            EntitlementBatch.Entitlement[] memory list,
            CashflowModule.Holding[] memory holdings
        )
    {
        list = new EntitlementBatch.Entitlement[](1);
        list[0] = EntitlementBatch.Entitlement(bytes32(uint256(1)), briRd, DENOMINATION);
        holdings = new CashflowModule.Holding[](1);
        holdings[0] = CashflowModule.Holding(bri, DENOMINATION);
        ev = _event("put", CashflowModule.Kind.EARLY_REDEMPTION, ONE, list);
        (ev.price, ev.due) = (ONE, due);
    }

    function test_anEarlyRedemptionNeedsTwoKeysAndADateAndLeavesTheSeriesTrading() public {
        (
            CashflowModule.CashflowEvent memory ev,
            EntitlementBatch.Entitlement[] memory list,
            CashflowModule.Holding[] memory holdings
        ) = _put(0);
        _registerAs(servicer, ev, list, holdings);
        _registerRefused(approver, ev, list, holdings, CashflowModule.InvalidDate.selector);
        (ev, list, holdings) = _put(NOW + 60);
        _registerAs(servicer, ev, list, holdings);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), 0); // proposed only
        _registerAs(approver, ev, list, holdings);
        assertEq(hook.containerOf(bri, CORPORATE_ACTION), DENOMINATION);
        _transition(notary, _transferCall(bri, mandiri, A - DENOMINATION));
    }

    function test_nothingIsRegisteredBeforeActivationOrAfterTheEnd() public {
        (CashflowModule.CashflowEvent memory ev, EntitlementBatch.Entitlement[] memory list) = _interest(EVENT, RP, RP);
        _registerAs(servicer, ev, list, none);
        _setPaused(true); // a suspended Series still pays
        (CashflowModule.CashflowEvent memory second, EntitlementBatch.Entitlement[] memory more) =
            _interest("event 2", RP, RP);
        _registerAs(servicer, second, more, none);
        vm.prank(approver);
        hook.setStatus(AssetRegistry.Status.COMPROMISED, INSTRUCTION);
        (ev, list) = _interest("event 3", RP, RP);
        _registerRefused(servicer, ev, list, none, CashflowModule.StatusForbids.selector);
        _record(EVENT, 1); // a payment that settled is never lost
        vm.prank(approver);
        hook.setStatus(AssetRegistry.Status.RETIRED, INSTRUCTION);
        vm.expectRevert(CashflowModule.StatusForbids.selector);
        vm.prank(servicer);
        module.recordEntitlementPayment(EVENT, bytes32(uint256(2)));
    }

    function test_theModuleNeedsItsTreasuryAndChain() public {
        vm.expectRevert(CashflowModule.InvalidTreasury.selector);
        new CashflowModule(hook, address(0), 1337);
        vm.expectRevert(CashflowModule.InvalidTreasury.selector);
        new CashflowModule(hook, minter, 1337);
        vm.expectRevert(CashflowModule.InvalidChainId.selector);
        new CashflowModule(hook, treasury, 0);
    }
}
