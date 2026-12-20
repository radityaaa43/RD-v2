// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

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
    TRANSFER
} from "../src/RdKinds.sol";
import {HookModule} from "../src/HookModule.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Limits for all and for one, and which of them each kind of movement answers to (spec §6.1, §6.2, §6.3).
contract RdPolicyTest is RdCoreHookBase {
    bytes32 constant COLLATERAL = "COLLATERAL";
    bytes32 constant SWEEP = "sweep";
    uint256 constant M = 1_000_000 * RP;

    function setUp() public override {
        super.setUp();
        _deployActive();
    }

    function _below(RdPolicy.LimitType t) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(RdPolicy.BelowMinimum.selector, t);
    }

    function _above(RdPolicy.LimitType t) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, t);
    }

    function _transfer(uint256 amount) internal view returns (bytes memory) {
        return _transferCall(bri, bri, mandiri, amount, "");
    }

    function _own(address wallet, RdPolicy.LimitType t, bool own, uint256 min, uint256 max) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setWalletLimit(version, INSTRUCTION, wallet, t, own, RdPolicy.Limit(min, max));
    }

    // ---- Limits ----

    function test_onlyTheCirculationCapIsActiveByDefault() public {
        for (uint256 i; i < 5; i++) {
            RdPolicy.Limit memory l = policy.limitOf(bri, RdPolicy.LimitType(i));
            assertEq(l.min, 0);
            assertEq(l.max, i == 0 ? 100_000_000_000_000_000 : 0);
        }
        assertTrue(policy.marketOpen());
        _fund(bri, RP_10_TRILIUN - SEN);
        _register("over", ISSUANCE, mandiri, 2 * SEN, 0);
        _refused(notary, _mintCall(minter, mandiri, 2 * SEN, "over"), _above(RdPolicy.LimitType.CIRCULATION));
        _fund(mandiri, SEN);
        assertEq(hook.totalSupply(), RP_10_TRILIUN);
    }

    function test_eachOperationHasAMinimumAndAMaximum() public {
        _fund(bri, 10 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, M, 2 * M);
        _refused(notary, _transfer(M - SEN), _below(RdPolicy.LimitType.TRANSFER));
        _refused(notary, _transfer(2 * M + SEN), _above(RdPolicy.LimitType.TRANSFER));
        _transition(notary, _transfer(M));
        _transition(notary, _transfer(2 * M));

        _setLimit(RdPolicy.LimitType.REDEMPTION, M, 2 * M);
        _refused(notary, _burnLockCall(LOCK, bri, M - SEN), _below(RdPolicy.LimitType.REDEMPTION));
        _refused(notary, _burnLockCall(LOCK, bri, 2 * M + SEN), _above(RdPolicy.LimitType.REDEMPTION));
        _transition(notary, _burnLockCall(LOCK, bri, 2 * M));

        _setLimit(RdPolicy.LimitType.ISSUANCE, M, 2 * M);
        _register("small", ISSUANCE, bri, M - SEN, 0);
        _register("large", ISSUANCE, bri, 2 * M + SEN, 0);
        _refused(notary, _mintCall(minter, bri, M - SEN, "small"), _below(RdPolicy.LimitType.ISSUANCE));
        _refused(notary, _mintCall(minter, bri, 2 * M + SEN, "large"), _above(RdPolicy.LimitType.ISSUANCE));
        _fund(bri, 2 * M);
    }

    function test_theCirculationMinimumHoldsForARedemptionAsItsRdIsLocked() public {
        _fund(bri, 10 * M);
        _setLimit(RdPolicy.LimitType.CIRCULATION, 9 * M, RP_10_TRILIUN);
        _refused(notary, _burnLockCall(LOCK, bri, M + SEN), _below(RdPolicy.LimitType.CIRCULATION));
        _transition(notary, _burnLockCall(LOCK, bri, M));
    }

    function test_theHoldingMaximumCountsLockedAndIncomingRd() public {
        _fund(bri, 10 * M);
        _fund(mandiri, 2 * M);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 4 * M);
        _transition(notary, _lockCall("mandiri lock", mandiri, bca, M, _accepted(mandiri, bca, M))); // 1M free, 1M locked
        _transition(notary, _lockCall(LOCK, bri, mandiri, M, _accepted(bri, mandiri, M))); // 1M incoming
        _transition(notary, _transfer(M)); // 4M: at the limit
        _refused(notary, _transfer(SEN), _above(RdPolicy.LimitType.HOLDING));
        _refused(
            notary,
            _lockCall("lock 2", bri, mandiri, SEN, _accepted(bri, mandiri, SEN)),
            _above(RdPolicy.LimitType.HOLDING)
        );
        _register("over", ISSUANCE, mandiri, SEN, 0);
        _refused(notary, _mintCall(minter, mandiri, SEN, "over"), _above(RdPolicy.LimitType.HOLDING));

        _transition(notary, _backCall(bri, LOCK, bri, M)); // taken back: no longer incoming
        _transition(notary, _transfer(SEN));
    }

    function test_theHoldingMinimumCountsWhatThePayerMaySpendAfterwards() public {
        _fund(bri, 5 * M);
        _setLimit(RdPolicy.LimitType.HOLDING, M, 0);
        _refused(notary, _transfer(4 * M + SEN), _below(RdPolicy.LimitType.HOLDING));
        _transition(notary, _transfer(2 * M));
        _refused(
            notary,
            _lockCall(LOCK, bri, bca, 2 * M + SEN, _accepted(bri, bca, 2 * M + SEN)),
            _below(RdPolicy.LimitType.HOLDING)
        );
        _transition(notary, _lockCall(LOCK, bri, bca, 2 * M, _accepted(bri, bca, 2 * M)));
        _refused(notary, _burnLockCall("burn", bri, SEN), _below(RdPolicy.LimitType.HOLDING));
    }

    /// RD set aside for an event is not the payer's to spend, so it does not help it above the minimum.
    function test_theHoldingMinimumCountsNoReservedRd() public {
        _fund(bri, 2 * M);
        _register("funding", COUPON, bri, 5 * M, "event");
        _transition(notary, _mintCall(minter, bri, 5 * M, "funding"));
        _setLimit(RdPolicy.LimitType.HOLDING, M, 0);
        _refused(notary, _transfer(M + SEN), _below(RdPolicy.LimitType.HOLDING));
        _transition(notary, _transfer(M));
    }

    /// The circulation minimum is for what banks redeem, never for the issuer's proceeds.
    function test_theCirculationMinimumHoldsUpNoSweep() public {
        _fund(bri, 5 * M);
        _transition(notary, _transferCall(bri, bri, treasury, M, ""));
        _setLimit(RdPolicy.LimitType.CIRCULATION, 5 * M, RP_10_TRILIUN);
        vm.prank(conversionRegistrar);
        hook.registerConversionReference("sweep", PROCEEDS_SWEEP, treasury, M, 0, 0);
        _transition(notary, _burnCall(treasury, treasury, M, abi.encode(SWEEP)));
        assertEq(hook.totalSupply(), 4 * M);
    }

    /// A DvP leg with a Wallet of BI meets no holding limit on BI's side.
    function test_aWalletOfBiHasNoHoldingLimit() public {
        _setLimit(RdPolicy.LimitType.HOLDING, M, 2 * M);
        policy.check(Movement(DVP_CASH, bri, treasury, M, M, 9 * M, M, 9 * M));
        _asked(Movement(DVP_CASH, treasury, bri, M, M, 9 * M, 0, 2 * M), "");
        _asked(Movement(DVP_CASH, treasury, bri, M, M, 9 * M, 0, 2 * M + 1), _above(RdPolicy.LimitType.HOLDING));
    }

    /// A bank without a limit of its own answers to the common one; removing its own brings the common one back.
    function test_aWalletsOwnLimitReplacesTheCommonOne() public {
        _fund(bri, 10 * M);
        _fund(bca, 10 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, M);
        _own(bri, RdPolicy.LimitType.TRANSFER, true, 0, 3 * M);
        _transition(notary, _transfer(3 * M));
        _refused(notary, _transfer(3 * M + SEN), _above(RdPolicy.LimitType.TRANSFER));
        _refused(notary, _transferCall(bca, bca, mandiri, 3 * M, ""), _above(RdPolicy.LimitType.TRANSFER));
        _own(bri, RdPolicy.LimitType.TRANSFER, true, 0, 0); // its own "no limit"
        _transition(notary, _transfer(4 * M));
        _own(bri, RdPolicy.LimitType.TRANSFER, false, 0, 0);
        _refused(notary, _transfer(M + SEN), _above(RdPolicy.LimitType.TRANSFER));
    }

    function test_aLimitIsOrderedAndCirculationHasNoOwnValue() public {
        uint256 version = _next();
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setLimit(version, INSTRUCTION, RdPolicy.LimitType.HOLDING, RdPolicy.Limit(2, 1));
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setWalletLimit(version, INSTRUCTION, bri, RdPolicy.LimitType.HOLDING, true, RdPolicy.Limit(2, 1));
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.setWalletLimit(version, INSTRUCTION, bri, RdPolicy.LimitType.CIRCULATION, true, RdPolicy.Limit(1, 2));
        vm.stopPrank();
    }

    function test_noLimitStopsATransferWithAWalletOfBi() public {
        _fund(bri, 5 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, M);
        _setLimit(RdPolicy.LimitType.HOLDING, M, 2 * M);
        _transition(notary, _transferCall(bri, bri, treasury, 5 * M, ""));
        assertEq(hook.balanceOf(treasury), 5 * M);
    }

    // ---- Which rules each kind answers to ----

    struct Row {
        bytes32 kind;
        bool conversion;
        bool market;
        bool ownStart;
        bool payerEligible;
        bool payeeEligible;
        bool sized;
        bool payerMinimum;
        bool payeeMaximum;
    }

    /// Asks the policy directly, as the hook: one rule broken at a time.
    function test_theRulesOfEachKind() public {
        Row[12] memory rows = [
            Row(ISSUANCE, true, true, true, false, true, true, false, true),
            Row(REDEMPTION, true, true, true, false, false, true, true, false),
            Row(TRANSFER, false, true, true, true, true, true, true, true),
            Row(PUAB_DISBURSE, false, true, true, true, true, true, true, true),
            Row(DVP_CASH, false, true, true, true, true, false, true, true),
            Row(AWARD_PAYMENT, false, true, true, true, true, false, true, true),
            Row(NETTING, false, true, true, true, true, false, true, true),
            Row(PROCEEDS_SWEEP, true, false, false, false, false, false, false, false),
            Row(COUPON, false, false, false, false, true, false, false, false),
            Row(PRINCIPAL, false, false, false, false, false, false, false, false),
            Row(PUAB_REPAY, false, false, false, false, false, false, false, false),
            Row(FEE, false, false, false, false, false, false, false, false)
        ];
        _setLimit(RdPolicy.LimitType.HOLDING, M, 10 * M);
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, 2 * M);
        _setLimit(RdPolicy.LimitType.ISSUANCE, 0, 2 * M);
        _setLimit(RdPolicy.LimitType.REDEMPTION, 0, 2 * M);
        for (uint256 i; i < rows.length; i++) {
            Row memory r = rows[i];
            Movement memory m = Movement(r.kind, bri, mandiri, M, M, 5 * M, 5 * M, 5 * M);
            if (r.kind == ISSUANCE) m.from = address(0);
            if (r.kind == REDEMPTION || r.kind == PROCEEDS_SWEEP) m.to = address(0);
            _asked(m, "");

            _setPaused(true);
            _asked(m, _err(RdPolicy.TokenPaused.selector));
            _setPaused(false);
            _setConversionPaused(true);
            _asked(m, r.conversion ? _err(RdPolicy.ConversionPaused.selector) : bytes(""));
            _setConversionPaused(false);
            _setMarketOpen(false);
            _asked(m, r.market ? _err(RdPolicy.MarketClosed.selector) : bytes(""));
            _setMarketOpen(true);
            if (m.from != address(0)) {
                _setFrozen(bri, true);
                _asked(m, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, bri));
                _setFrozen(bri, false);
                _setEligible(bri, false);
                _asked(m, r.payerEligible ? abi.encodeWithSelector(RdPolicy.NotEligible.selector, bri) : bytes(""));
                _setEligible(bri, true);
            }
            if (m.to != address(0)) {
                _setFrozen(mandiri, true);
                _asked(m, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, mandiri));
                _setFrozen(mandiri, false);
                _setEligible(mandiri, false);
                _asked(m, r.payeeEligible ? abi.encodeWithSelector(RdPolicy.NotEligible.selector, mandiri) : bytes(""));
                _setEligible(mandiri, true);
            }
            // A suspended bank starts nothing. It is paid, also by a trade another bank started, and pays what it owes.
            (address starts, address other) = m.from == address(0) ? (mandiri, bri) : (bri, mandiri);
            _setSuspended(other, true);
            _asked(m, "");
            _setSuspended(starts, true);
            _asked(m, r.ownStart ? abi.encodeWithSelector(RdPolicy.WalletSuspended.selector, starts) : bytes(""));
            if (m.from != address(0) && r.kind != REDEMPTION) policy.checkDelegation(r.kind, starts); // asked already
            _setSuspended(starts, false);
            _setSuspended(other, false);
            m.total = 2 * M + SEN;
            RdPolicy.LimitType size = r.kind == ISSUANCE
                ? RdPolicy.LimitType.ISSUANCE
                : r.kind == REDEMPTION ? RdPolicy.LimitType.REDEMPTION : RdPolicy.LimitType.TRANSFER;
            _asked(m, r.sized ? _above(size) : bytes(""));
            (m.total, m.fromAfter) = (M, M - SEN);
            _asked(m, r.payerMinimum ? _below(RdPolicy.LimitType.HOLDING) : bytes(""));
            (m.fromAfter, m.toAfter) = (5 * M, 10 * M + SEN);
            _asked(m, r.payeeMaximum ? _above(RdPolicy.LimitType.HOLDING) : bytes(""));
        }
    }

    /// What BI issues to a Wallet of its own answers to the maximum in circulation, not to the banks' limit.
    function test_theIssuanceLimitIsForBanksOnly() public {
        _setLimit(RdPolicy.LimitType.ISSUANCE, 0, M);
        _setLimit(RdPolicy.LimitType.CIRCULATION, 0, 5 * M);
        Movement memory m = Movement(ISSUANCE, address(0), treasury, 5 * M, 5 * M, 0, 5 * M, 5 * M);
        _asked(m, "");
        m.supplyAfter = 5 * M + SEN;
        _asked(m, _above(RdPolicy.LimitType.CIRCULATION));
        (m.to, m.supplyAfter) = (bri, 5 * M);
        _asked(m, _above(RdPolicy.LimitType.ISSUANCE));
    }

    function _asked(Movement memory m, bytes memory err) internal {
        if (err.length > 0) vm.expectRevert(err);
        policy.check(m);
    }

    function test_anUnknownKindMovesNothing() public {
        bytes memory err = abi.encodeWithSelector(RdPolicy.UnknownKind.selector, COLLATERAL);
        _asked(Movement(COLLATERAL, bri, mandiri, M, M, M, M, M), err);
        vm.expectRevert(err);
        policy.checkDelegation(COLLATERAL, bri);
    }

    // ---- Changes ----

    function test_eachChangeTakesExactlyTheNextVersionAndIsAudited() public {
        uint256 version = _next();
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdPolicy.StalePolicyVersion.selector);
        policy.setPaused(version - 1, INSTRUCTION, true);
        vm.expectRevert(RdPolicy.StalePolicyVersion.selector);
        policy.setPaused(version + 1, INSTRUCTION, true);
        vm.expectEmit(address(policy));
        emit RdPolicy.PolicyChanged(
            version, INSTRUCTION, abi.encodeCall(RdPolicy.setPaused, (version, INSTRUCTION, true))
        );
        policy.setPaused(version, INSTRUCTION, true);
        vm.stopPrank();
        assertEq(policy.policyVersion(), version);
        assertTrue(policy.paused());
    }

    function test_onlyThePolicyAdminChangesPolicy() public {
        address[5] memory others = [deployer, approver, minter, recovery, bri];
        RdPolicy.Limit memory l;
        uint256 v = _next();
        for (uint256 i; i < others.length; i++) {
            bytes[8] memory calls = [
                abi.encodeCall(RdPolicy.setLimit, (v, INSTRUCTION, RdPolicy.LimitType.TRANSFER, l)),
                abi.encodeCall(RdPolicy.setWalletLimit, (v, INSTRUCTION, bri, RdPolicy.LimitType.TRANSFER, true, l)),
                abi.encodeCall(RdPolicy.setPaused, (v, INSTRUCTION, true)),
                abi.encodeCall(RdPolicy.setConversionPaused, (v, INSTRUCTION, true)),
                abi.encodeCall(RdPolicy.setMarketOpen, (v, INSTRUCTION, false)),
                abi.encodeCall(RdPolicy.setFrozen, (v, INSTRUCTION, bri, true)),
                abi.encodeCall(RdPolicy.setSuspended, (v, INSTRUCTION, bri, false)),
                abi.encodeCall(RdPolicy.setEligible, (v, INSTRUCTION, bri, false))
            ];
            for (uint256 j; j < calls.length; j++) {
                vm.expectRevert(HookModule.Unauthorized.selector);
                this.transitionThroughPente(address(policy), others[i], calls[j]);
            }
        }
        assertEq(policy.policyVersion(), v - 1);
    }

    function test_policyIsInitializedOnceWithANonZeroVersion() public {
        RdPolicy.Limit[5] memory limits;
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdPolicy.AlreadyInitialized.selector);
        policy.initializePolicy(9, limits, new address[](0));
        vm.stopPrank();

        super.setUp();
        _bindAndRegister();
        vm.expectRevert(HookModule.Unauthorized.selector);
        policy.initializePolicy(1, limits, new address[](0));
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.initializePolicy(0, limits, new address[](0));
        limits[1] = RdPolicy.Limit(2, 1);
        vm.expectRevert(RdPolicy.InvalidConfiguration.selector);
        policy.initializePolicy(1, limits, new address[](0));
        vm.stopPrank();
    }
}
