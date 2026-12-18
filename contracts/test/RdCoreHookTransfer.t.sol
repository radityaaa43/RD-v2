// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Test.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// RD transfer between banks (spec §5.3, FR-04, AC-04.1, T5 at S2): a native Noto transfer the RD hook checks against
/// eligibility, freeze, pause, BI's per-transfer limit, minimum and maximum balance and sen precision.
contract RdCoreHookTransferTest is RdCoreHookBase {
    uint256 constant RP_1M = 10_000_000_000; // Rp1,000,000 at ledger scale 4
    address bca = makeAddr("bca.rd.settlement");

    function setUp() public override {
        super.setUp();
        _deployActive();
        bytes32 ref = keccak256("issuance");
        _register(ref, bri, 10 * RP_1M);
        _mint(minter, bri, 10 * RP_1M, ref);
    }

    function _set(bytes memory call) internal {
        vm.prank(policyAdmin);
        (bool ok, bytes memory ret) = address(hook).call(call);
        if (!ok) _bubble(ret);
    }

    function _next() internal view returns (uint256) {
        return hook.policyVersion() + 1;
    }

    /// T5 at S2: the refused transfer reverts as a whole: no Noto call is passed on and the mirror is unchanged.
    function _refused(address from, address to, uint256 amount, bytes4 error) internal {
        uint256 fromBefore = hook.balanceOf(from);
        uint256 toBefore = hook.balanceOf(to);
        vm.recordLogs();
        vm.expectRevert(error);
        _transfer(from, from, to, amount);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            assertTrue(
                logs[i].topics[0] != IPenteExternalCall.PenteExternalCall.selector, "a refused transfer reached Noto"
            );
        }
        assertEq(hook.balanceOf(from), fromBefore);
        assertEq(hook.balanceOf(to), toBefore);
    }

    function test_anEligibleBankPaysAnotherEligibleBank() public {
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _transfer(bri, bri, mandiri, 3 * RP_1M);
        assertEq(hook.balanceOf(bri), 7 * RP_1M);
        assertEq(hook.balanceOf(mandiri), 3 * RP_1M);
    }

    function test_anIneligibleRecipientOrSenderIsRefused() public {
        _refused(bri, bca, RP_1M, RdCoreHook.NotEligible.selector);
        _set(abi.encodeCall(RdCoreHook.setEligible, (_next(), bca, true)));
        _transfer(bri, bri, bca, RP_1M);

        _set(abi.encodeCall(RdCoreHook.setEligible, (_next(), bri, false)));
        _refused(bri, mandiri, RP_1M, RdCoreHook.NotEligible.selector);
        assertFalse(hook.eligible(bri));
    }

    function test_eligibilityChangesOnlyThroughThePolicyAdministratorAtTheNextVersion() public {
        uint256 version = hook.policyVersion();
        vm.prank(minter);
        vm.expectRevert(RdCoreHook.Unauthorized.selector);
        hook.setEligible(version + 1, bca, true);
        vm.prank(policyAdmin);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setEligible(version, bca, true);
        assertFalse(hook.eligible(bca));
    }

    function test_anAmountThatIsNotWholeSenIsRefused() public {
        _refused(bri, mandiri, RP_1M + 1, RdCoreHook.NotWholeSen.selector);
        _refused(bri, mandiri, 50, RdCoreHook.NotWholeSen.selector);
        _transfer(bri, bri, mandiri, 100);
    }

    function test_freezePauseAndMarketCloseRefuseATransfer() public {
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), mandiri, true)));
        _refused(bri, mandiri, RP_1M, RdCoreHook.WalletFrozen.selector);
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), mandiri, false)));
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), true)));
        _refused(bri, mandiri, RP_1M, RdCoreHook.TokenPaused.selector);
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), false)));
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (_next(), false)));
        _refused(bri, mandiri, RP_1M, RdCoreHook.MarketClosed.selector);
    }

    function test_bisLimitsRefuseATransfer() public {
        RdCoreHook.Limits memory l = _defaultLimits();
        l.perTransfer = 2 * RP_1M;
        _set(abi.encodeCall(RdCoreHook.setLimits, (_next(), l)));
        _refused(bri, mandiri, 2 * RP_1M + 100, RdCoreHook.TransferLimitExceeded.selector);

        l.perTransfer = 0;
        l.maximumBalance = 4 * RP_1M;
        _set(abi.encodeCall(RdCoreHook.setLimits, (_next(), l)));
        _transfer(bri, bri, mandiri, 4 * RP_1M);
        _refused(bri, mandiri, 100, RdCoreHook.MaximumBalanceExceeded.selector);

        l.maximumBalance = 0;
        l.minimumBalance = RP_1M;
        _set(abi.encodeCall(RdCoreHook.setLimits, (_next(), l)));
        _refused(bri, mandiri, 5 * RP_1M + 100, RdCoreHook.BelowMinimumBalance.selector);
        _transfer(bri, bri, mandiri, 5 * RP_1M);
        assertEq(hook.balanceOf(bri), RP_1M);
    }
}
