// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {CoreHook} from "../src/CoreHook.sol";
import {HookModule} from "../src/HookModule.sol";
import {Movement} from "../src/IRdModules.sol";
import {
    AWARD_PAYMENT,
    COUPON,
    DVP_CASH,
    FEE,
    ISSUANCE,
    NETTING,
    PRINCIPAL,
    PROCEEDS_SWEEP,
    PUAB_DISBURSE,
    PUAB_REPAY,
    REDEMPTION,
    ROUND_IN,
    ROUND_OUT,
    ROUND_REFUND,
    TRANSFER
} from "../src/RdKinds.sol";
import {IAcceptances, RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// A policy module takes over from the one in use while RD circulates, and the clearing Wallet it brings.
contract RdPolicyReplacementTest is RdCoreHookBase {
    uint256 constant M = 1_000_000 * RP;
    address clearing = makeAddr("bi.rd.clearing");
    address never = makeAddr("never-eligible.rd.settlement");
    bytes32 slot;

    function setUp() public override {
        super.setUp();
        slot = hook.POLICY();
    }

    /// The module version that ran before this one, in place of the current one.
    function _deployActiveWithTheFirstPolicy() internal {
        policy = RdPolicy(deployCode("test/deployed/RdPolicy.json", abi.encode(hook)));
        _deployActive();
    }

    function _carried() internal view returns (address[] memory w) {
        w = new address[](5);
        (w[0], w[1], w[2], w[3], w[4]) = (treasury, bri, mandiri, bca, never);
    }

    function _agree(RdPolicy next) internal {
        vm.prank(policyAdmin);
        hook.proposeModule(slot, address(next), 0, INSTRUCTION);
        vm.prank(approver);
        hook.confirmModule(slot, address(next), 0);
    }

    function _replace(RdPolicy next) internal {
        _agree(next);
        _transition(policyAdmin, abi.encodeCall(CoreHook.replaceModule, (slot)));
        policy = next;
    }

    function _own(address wallet, RdPolicy.LimitType t, uint256 min, uint256 max) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setWalletLimit(version, INSTRUCTION, wallet, t, true, RdPolicy.Limit(min, max));
    }

    function _setClearing(address wallet) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setClearing(version, INSTRUCTION, wallet);
    }

    /// Something of everything: each kind of status, common and own limits.
    function _fill() internal {
        _fund(bri, 10 * M);
        _setLimit(RdPolicy.LimitType.ISSUANCE, M, 20 * M);
        _setLimit(RdPolicy.LimitType.REDEMPTION, 2 * M, 21 * M);
        _setLimit(RdPolicy.LimitType.HOLDING, 3 * M, 22 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, 4 * M, 23 * M);
        _own(bri, RdPolicy.LimitType.HOLDING, 0, 50 * M);
        _own(mandiri, RdPolicy.LimitType.TRANSFER, M, 0);
        _setFrozen(never, true);
        _setSuspended(mandiri, true);
        _setEligible(bca, false);
        _setConversionPaused(true);
        _setMarketOpen(false);
    }

    function _assertSame(RdPolicy a, RdPolicy b) internal view {
        assertEq(a.policyVersion(), b.policyVersion());
        assertEq(a.paused(), b.paused());
        assertEq(a.conversionPaused(), b.conversionPaused());
        assertEq(a.marketOpen(), b.marketOpen());
        address[] memory w = _carried();
        for (uint256 i; i <= w.length; i++) {
            address wallet = i == w.length ? address(0) : w[i];
            assertEq(a.frozen(wallet), b.frozen(wallet));
            assertEq(a.suspended(wallet), b.suspended(wallet));
            assertEq(a.eligible(wallet), b.eligible(wallet));
            assertEq(a.registered(wallet), b.registered(wallet));
            assertEq(a.biWallet(wallet), b.biWallet(wallet));
            for (uint256 t; t < 5; t++) {
                RdPolicy.Limit memory x = a.limitOf(wallet, RdPolicy.LimitType(t));
                RdPolicy.Limit memory y = b.limitOf(wallet, RdPolicy.LimitType(t));
                assertEq(x.min, y.min);
                assertEq(x.max, y.max);
            }
        }
    }

    // ---- Taking over ----

    function test_everyValueOfTheFirstPolicyIsCarriedOver() public {
        _deployActiveWithTheFirstPolicy();
        _fill();
        (RdPolicy first, uint256 supply) = (policy, hook.totalSupply());
        _replace(new RdPolicy(hook, _carried()));

        _assertSame(first, policy);
        assertEq(hook.totalSupply(), supply);
        assertTrue(policy.hasOwnLimit(bri, RdPolicy.LimitType.HOLDING));
        assertFalse(policy.hasOwnLimit(bca, RdPolicy.LimitType.HOLDING));
        assertEq(policy.clearing(), address(0));
        // A later change of the common limit reaches who has none of their own, and the next version goes on from here.
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 60 * M);
        assertEq(policy.limitOf(bca, RdPolicy.LimitType.HOLDING).max, 60 * M);
        assertEq(policy.limitOf(bri, RdPolicy.LimitType.HOLDING).max, 50 * M);
        // The replaced one changes no more.
        vm.prank(policyAdmin);
        vm.expectRevert(HookModule.NotInstalled.selector);
        first.setPaused(100, INSTRUCTION, true);
    }

    /// The values are read as the module is installed, not as it is deployed or confirmed.
    function test_aChangeWhileTheReplacementWaitsIsCarriedOver() public {
        _deployActiveWithTheFirstPolicy();
        RdPolicy next = new RdPolicy(hook, _carried());
        _agree(next);
        _setFrozen(bri, true);
        _setPaused(true);
        uint256 version = policy.policyVersion();
        _transition(policyAdmin, abi.encodeCall(CoreHook.replaceModule, (slot)));
        assertTrue(next.frozen(bri));
        assertTrue(next.paused());
        assertEq(next.policyVersion(), version);
    }

    /// Nothing about it is known, so it does nothing: the first module does not say which Wallets it knows.
    function test_aWalletLeftOutMayDoNothing() public {
        _deployActiveWithTheFirstPolicy();
        _fund(bri, 10 * M);
        _setFrozen(bri, true);
        address[] memory some = new address[](3);
        (some[0], some[1], some[2]) = (treasury, mandiri, bca);
        _replace(new RdPolicy(hook, some));
        bytes memory err = abi.encodeWithSelector(RdPolicy.NotRegistered.selector, bri);
        _refused(notary, _burnLockCall(LOCK, bri, M), err);
        _refused(notary, _transferCall(bri, bri, mandiri, M, ""), err);
        vm.expectRevert(err);
        policy.check(Movement(PRINCIPAL, treasury, bri, M, M, M, M, M));
    }

    function test_aLaterPolicyCarriesEveryWalletOfTheOneBefore() public {
        _deployActive();
        _fill();
        _own(bca, RdPolicy.LimitType.TRANSFER, 4 * M, 23 * M); // the same as the common one, and still its own
        _setClearing(clearing);
        RdPolicy before = policy;

        address[] memory w = _carried();
        _agree(new RdPolicy(hook, w)); // without the clearing Wallet
        _refused(policyAdmin, abi.encodeCall(CoreHook.replaceModule, (slot)), _err(RdPolicy.NotCarriedOver.selector));
        assertEq(hook.moduleOf(slot), address(before));

        _replace(new RdPolicy(hook, before.wallets()));
        _assertSame(before, policy);
        assertEq(policy.clearing(), clearing);
        assertTrue(policy.hasOwnLimit(bca, RdPolicy.LimitType.TRANSFER));
    }

    function test_theFirstPolicyCarriesNothing() public {
        policy = new RdPolicy(hook, _carried());
        vm.startPrank(deployer);
        hook.bindNoto(noto);
        vm.expectRevert(RdPolicy.NotCarriedOver.selector);
        hook.installModules(address(policy), address(obligations), address(servicing));
        vm.stopPrank();
    }

    function test_onlyTheHookInstallsAPolicy() public {
        _deployActive();
        RdPolicy next = new RdPolicy(hook, _carried());
        vm.prank(policyAdmin);
        vm.expectRevert(HookModule.Unauthorized.selector);
        next.takeOver(address(policy));
    }

    // ---- BI's Wallets ----

    function test_aWalletOfBiIsAddedWhileRdCirculates() public {
        _deployActive();
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, M);
        address fees = makeAddr("bi.rd.fees");
        _fund(bri, 10 * M);
        uint256 version = _next();
        vm.startPrank(policyAdmin);
        policy.setBiWallet(version, INSTRUCTION, fees, true);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setBiWallet(version + 1, INSTRUCTION, minter, true);
        vm.stopPrank();
        _transition(notary, _transferCall(bri, bri, fees, 2 * M, ""));
        vm.prank(policyAdmin);
        policy.setBiWallet(version + 1, INSTRUCTION, fees, false);
        _refused(
            notary,
            _transferCall(bri, bri, fees, 2 * M, ""),
            abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.TRANSFER)
        );
    }

    function test_theClearingWalletIsNobodyElsesAndChangesOnlyEmpty() public {
        _deployActive();
        uint256 version = _next();
        address[4] memory taken = [address(0), bri, treasury, operator];
        for (uint256 i; i < taken.length; i++) {
            vm.prank(policyAdmin);
            vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
            policy.setClearing(version, INSTRUCTION, taken[i]);
        }
        _setClearing(clearing);
        version = _next();
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdPolicy.ClearingOnly.selector);
        policy.setEligible(version, INSTRUCTION, clearing, true);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setBiWallet(version, INSTRUCTION, clearing, true);
        vm.stopPrank();
        vm.mockCall(address(hook), abi.encodeCall(CoreHook.holdingOf, (clearing)), abi.encode(M));
        vm.prank(policyAdmin);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setClearing(version, INSTRUCTION, makeAddr("another"));
        vm.clearMockedCalls();
        _setClearing(makeAddr("another"));
    }

    function test_theClearingWalletTakesPartInARoundOnly() public {
        _deployActive();
        _setClearing(clearing);
        bytes32[12] memory others = [
            ISSUANCE,
            REDEMPTION,
            PROCEEDS_SWEEP,
            COUPON,
            PRINCIPAL,
            TRANSFER,
            PUAB_DISBURSE,
            PUAB_REPAY,
            FEE,
            DVP_CASH,
            AWARD_PAYMENT,
            NETTING
        ];
        for (uint256 i; i < others.length; i++) {
            bool mint = others[i] == ISSUANCE;
            bool burn = others[i] == REDEMPTION || others[i] == PROCEEDS_SWEEP;
            if (!burn) _clearingOnly(others[i], mint ? address(0) : bri, clearing);
            if (!mint) _clearingOnly(others[i], clearing, burn ? address(0) : bri);
        }
        // A round pays nobody but through the clearing Wallet.
        _clearingOnly(ROUND_IN, bri, mandiri);
        _clearingOnly(ROUND_IN, clearing, mandiri);
        _clearingOnly(ROUND_OUT, bri, mandiri);
        _clearingOnly(ROUND_OUT, bri, clearing);
        _clearingOnly(ROUND_REFUND, bri, mandiri);
        policy.check(Movement(ROUND_IN, bri, clearing, M, M, M, M, M));
        policy.check(Movement(ROUND_OUT, clearing, bri, M, M, M, M, M));
        policy.check(Movement(ROUND_REFUND, clearing, bri, M, M, M, M, M));
        // Nobody else ever holds a lock of it.
        vm.expectRevert(RdPolicy.ClearingOnly.selector);
        policy.checkDelegation(ROUND_OUT, clearing);
    }

    function _clearingOnly(bytes32 kind, address from, address to) internal {
        vm.expectRevert(RdPolicy.ClearingOnly.selector);
        policy.check(Movement(kind, from, to, M, M, M, M, M));
    }

    function test_noRoundWithoutAClearingWallet() public {
        _deployActive();
        _clearingOnly(ROUND_IN, bri, mandiri);
        _clearingOnly(ROUND_OUT, bri, mandiri);
        _clearingOnly(ROUND_REFUND, bri, mandiri);
    }

    /// The net result answers to the holding limits; what comes back answers to none.
    function test_theRulesOfARound() public {
        _deployActive();
        _setClearing(clearing);
        _setLimit(RdPolicy.LimitType.HOLDING, M, 10 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, M); // met by each entry as it was queued
        Movement memory m = Movement(ROUND_IN, bri, clearing, 2 * M, 2 * M, M, M, 100 * M);
        policy.check(m);
        m.fromAfter = M - SEN;
        _asked(m, abi.encodeWithSelector(RdPolicy.BelowMinimum.selector, RdPolicy.LimitType.HOLDING));
        m.fromAfter = M;
        _setSuspended(bri, true);
        _asked(m, abi.encodeWithSelector(RdPolicy.WalletSuspended.selector, bri));
        _setSuspended(bri, false);
        _setMarketOpen(false);
        _asked(m, _err(RdPolicy.MarketClosed.selector));

        // Once the RD is collected a closed market ends neither the payout nor the return.
        m = Movement(ROUND_OUT, clearing, bri, 2 * M, 2 * M, M, 0, 10 * M);
        policy.check(m);
        m.toAfter = 10 * M + SEN;
        _asked(m, abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.HOLDING));
        m.kind = ROUND_REFUND;
        policy.check(m);
        _setEligible(bri, false);
        _setSuspended(bri, true);
        policy.check(m);
        m.kind = ROUND_OUT;
        _asked(m, abi.encodeWithSelector(RdPolicy.NotEligible.selector, bri));
        m.kind = ROUND_REFUND;
        _setFrozen(bri, true);
        _asked(m, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, bri));
    }

    function _asked(Movement memory m, bytes memory err) internal {
        vm.expectRevert(err);
        policy.check(m);
    }

    // ---- What a payee no longer expects ----

    function test_aWithdrawnAcceptanceFreesItsRoomAndHoldsBackItsPayer() public {
        _deployActive();
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 10 * M);
        Movement memory m = Movement(TRANSFER, mandiri, bri, M, M, M, M, 12 * M);
        _asked(m, abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.HOLDING));
        vm.mockCall(address(obligations), abi.encodeCall(IAcceptances.withdrawnOf, (bri)), abi.encode(2 * M));
        policy.check(m);
        m.toAfter += SEN;
        _asked(m, abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.HOLDING));

        policy.checkDelegation(DVP_CASH, bca);
        vm.mockCall(address(obligations), abi.encodeCall(IAcceptances.knowsAcceptances, ()), abi.encode(true));
        vm.mockCall(address(obligations), abi.encodeCall(IAcceptances.heldBack, (bca)), abi.encode(true));
        vm.mockCall(address(obligations), abi.encodeCall(IAcceptances.heldBack, (mandiri)), abi.encode(false));
        vm.expectRevert(abi.encodeWithSelector(RdPolicy.AcceptanceWithdrawn.selector, bca));
        policy.checkDelegation(DVP_CASH, bca);
        policy.checkDelegation(AWARD_PAYMENT, bca);
        policy.checkDelegation(DVP_CASH, mandiri);
        // One that knows acceptances and does not say whether this payer is held back.
        vm.mockCallRevert(address(obligations), abi.encodeCall(IAcceptances.heldBack, (mandiri)), "no answer");
        vm.expectRevert("no answer");
        policy.checkDelegation(DVP_CASH, mandiri);
    }

    function test_theCommonLimitIsNoWalletsOwn() public {
        _deployActive();
        uint256 version = _next();
        vm.prank(policyAdmin);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setWalletLimit(
            version, INSTRUCTION, address(0), RdPolicy.LimitType.HOLDING, true, RdPolicy.Limit(0, 9 * M)
        );
    }

    /// RD in an open burn-lock stays with its bank and is burned under the new rules.
    function test_anOpenRedemptionGoesOn() public {
        _deployActiveWithTheFirstPolicy();
        _fund(bri, 10 * M);
        _transition(notary, _burnLockCall(LOCK, bri, M));
        _replace(new RdPolicy(hook, _carried()));
        assertEq(hook.pendingBurn(), M);
        _transition(notary, _transferCall(bri, bri, mandiri, M, ""));
        assertEq(hook.balanceOf(bri), 8 * M);
    }
}
