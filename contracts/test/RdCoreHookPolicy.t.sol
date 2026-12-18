// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Stands in for the lock paths that arrive with later tickets (#84, #87, #93): they write the locked and committed
/// incoming balances and call the redemption check.
contract RdCoreHookLocks is RdCoreHook {
    constructor(
        address notary_,
        address minter_,
        address registrar_,
        address policyAdmin_,
        address registry_,
        bytes32 id
    ) RdCoreHook(notary_, minter_, registrar_, policyAdmin_, registry_, id) {}

    function lock(address wallet, uint256 amount) external {
        balanceOf[wallet] -= amount;
        lockedOf[wallet] += amount;
    }

    function commitIncoming(address wallet, uint256 amount) external {
        incomingOf[wallet] += amount;
    }

    function checkRedemption(address wallet, uint256 amount) external view {
        _checkRedemption(wallet, amount);
    }
}

/// Garuda limits and RD policy administration (spec §6.2 to §6.4, FR-13, AC-13.1 to AC-13.3, T31 subset).
contract RdCoreHookPolicyTest is RdCoreHookBase {
    uint256 constant RP_1M = 10_000_000_000; // Rp1,000,000 at ledger scale 4

    uint256 refCount;

    RdCoreHookLocks locks;
    address bca = makeAddr("bca.rd.settlement");

    function setUp() public override {
        registry = new AssetRegistry(registrar);
        vm.prank(deployer);
        locks = new RdCoreHookLocks(notary, minter, conversionRegistrar, policyAdmin, address(registry), RD);
        hook = locks;
        _deployActive();
    }

    function _limits(uint256 perIssuance, uint256 perRedemption, uint256 perTransfer, uint256 max, uint256 min)
        internal
        pure
        returns (RdCoreHook.Limits memory)
    {
        return RdCoreHook.Limits(RP_10_TRILIUN, perIssuance, perRedemption, perTransfer, max, min);
    }

    function _setLimits(RdCoreHook.Limits memory l) internal {
        uint256 next = hook.policyVersion() + 1;
        vm.prank(policyAdmin);
        hook.setLimits(next, l);
    }

    function _set(bytes memory call) internal {
        vm.prank(policyAdmin);
        (bool ok, bytes memory ret) = address(hook).call(call);
        if (!ok) _bubble(ret);
    }

    function _next() internal view returns (uint256) {
        return hook.policyVersion() + 1;
    }

    function _issue(address to, uint256 amount) internal {
        bytes32 ref = keccak256(abi.encode(refCount++));
        _register(ref, to, amount);
        _mint(minter, to, amount, ref);
    }

    function _refusedIssue(address to, uint256 amount, bytes4 error) internal {
        bytes32 ref = keccak256(abi.encode(refCount++));
        _register(ref, to, amount);
        vm.expectRevert(error);
        _mint(minter, to, amount, ref);
    }

    function test_onlyTheCirculationCapIsActiveByDefault() public {
        RdCoreHook.Limits memory l = hook.limits();
        assertEq(l.totalCirculation, 100_000_000_000_000_000);
        assertEq(l.perIssuance + l.perRedemption + l.perTransfer + l.maximumBalance + l.minimumBalance, 0);
        assertTrue(hook.marketOpen());
        assertFalse(hook.paused());

        _issue(bri, RP_10_TRILIUN - 1);
        _refusedIssue(mandiri, 2, RdCoreHook.CirculationLimitExceeded.selector);
        _issue(mandiri, 1);
        assertEq(hook.totalSupply(), RP_10_TRILIUN);
    }

    function test_theIssuanceLimitRefusesALargerMint() public {
        _setLimits(_limits(RP_1M, 0, 0, 0, 0));
        _refusedIssue(bri, RP_1M + 100, RdCoreHook.IssuanceLimitExceeded.selector);
        _issue(bri, RP_1M);
    }

    function test_theTransferLimitRefusesALargerTransfer() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, 0, RP_1M, 0, 0));
        vm.expectRevert(RdCoreHook.TransferLimitExceeded.selector);
        _transfer(bri, bri, mandiri, RP_1M + 100);
        _transfer(bri, bri, mandiri, RP_1M);
        assertEq(hook.balanceOf(mandiri), RP_1M);
    }

    function test_maximumBalanceCountsLockedBalanceAndCommittedIncomingSettlements() public {
        _issue(bri, 5 * RP_1M);
        _issue(mandiri, 2 * RP_1M);
        _setLimits(_limits(0, 0, 0, 4 * RP_1M, 0));

        locks.lock(mandiri, RP_1M); // spendable RP_1M, locked RP_1M
        locks.commitIncoming(mandiri, RP_1M);
        // 1M spendable + 1M locked + 1M incoming + 1M = 4M: at the limit.
        _transfer(bri, bri, mandiri, RP_1M);
        vm.expectRevert(RdCoreHook.MaximumBalanceExceeded.selector);
        _transfer(bri, bri, mandiri, 100);
        _refusedIssue(mandiri, 100, RdCoreHook.MaximumBalanceExceeded.selector);
    }

    function test_minimumBalanceIsCheckedAgainstSpendableBalanceAfterTheOperation() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, 0, 0, 0, RP_1M));
        locks.lock(bri, 2 * RP_1M); // spendable 3M

        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        _transfer(bri, bri, mandiri, 2 * RP_1M + 100);
        _transfer(bri, bri, mandiri, 2 * RP_1M);
        assertEq(hook.balanceOf(bri), RP_1M);

        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        locks.checkRedemption(bri, 100);
    }

    function test_theRedemptionLimitRefusesALargerRedemption() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, RP_1M, 0, 0, 0));
        vm.expectRevert(RdCoreHook.RedemptionLimitExceeded.selector);
        locks.checkRedemption(bri, RP_1M + 100);
        locks.checkRedemption(bri, RP_1M);
    }

    function test_aMinimumAboveTheMaximumIsRefused() public {
        RdCoreHook.Limits memory l = _limits(0, 0, 0, RP_1M, RP_1M + 1);
        vm.prank(policyAdmin);
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        hook.setLimits(2, l);
    }

    function test_eachChangeIsVersionedAndAuditedAndAppliesProspectively() public {
        _issue(bri, 5 * RP_1M);
        RdCoreHook.Limits memory l = _limits(0, 0, RP_1M, 0, 0);
        bytes memory call = abi.encodeCall(RdCoreHook.setLimits, (2, l));

        vm.expectEmit(address(hook));
        emit RdCoreHook.PolicyChanged(2, call);
        _set(call);
        assertEq(hook.policyVersion(), 2);
        assertEq(hook.limits().perTransfer, RP_1M);
        // RD already above the new limit stays where it is; only the next operation is checked.
        assertEq(hook.balanceOf(bri), 5 * RP_1M);

        _set(abi.encodeCall(RdCoreHook.setPaused, (3, true)));
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (4, false)));
        _set(abi.encodeCall(RdCoreHook.setFrozen, (5, bri, true)));
        assertEq(hook.policyVersion(), 5);
        assertTrue(hook.paused());
        assertFalse(hook.marketOpen());
        assertTrue(hook.frozen(bri));
    }

    function test_aStaleOrSkippedVersionIsRefused() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setPaused(1, true);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setPaused(3, true);
        hook.setPaused(2, true);
        vm.stopPrank();
    }

    function test_noPolicyChangeBeforePolicyIsInitialized() public {
        vm.prank(deployer);
        RdCoreHook fresh = new RdCoreHook(notary, minter, conversionRegistrar, policyAdmin, address(registry), RD);
        vm.expectRevert(RdCoreHook.PolicyNotInitialized.selector);
        vm.prank(policyAdmin);
        fresh.setPaused(1, true);
    }

    /// T31 subset: an unauthorized policy modification is refused, including by every other BI identity.
    function test_onlyThePolicyAdminChangesPolicy() public {
        address[7] memory others = [deployer, notary, minter, conversionRegistrar, registrar, bri, group];
        RdCoreHook.Limits memory l = _limits(1, 1, 1, 1, 1);
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setLimits(2, l);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setPaused(2, true);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setMarketOpen(2, false);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setFrozen(2, bri, true);
            vm.stopPrank();
        }
        assertEq(hook.policyVersion(), 1);
    }

    function test_pauseMarketCloseAndFreezeBlockNewOperations() public {
        _issue(bri, 5 * RP_1M);

        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), true)));
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        _transfer(bri, bri, mandiri, RP_1M);
        _refusedIssue(mandiri, RP_1M, RdCoreHook.TokenPaused.selector);
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), false)));

        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (_next(), false)));
        vm.expectRevert(RdCoreHook.MarketClosed.selector);
        _transfer(bri, bri, mandiri, RP_1M);
        _refusedIssue(mandiri, RP_1M, RdCoreHook.MarketClosed.selector);
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (_next(), true)));

        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), mandiri, true)));
        vm.expectRevert(RdCoreHook.WalletFrozen.selector);
        _transfer(bri, bri, mandiri, RP_1M); // frozen recipient
        _refusedIssue(mandiri, RP_1M, RdCoreHook.WalletFrozen.selector);
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), bri, true)));
        vm.expectRevert(RdCoreHook.WalletFrozen.selector);
        _transfer(bri, bri, bca, RP_1M); // frozen sender

        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), bri, false)));
        _transfer(bri, bri, bca, RP_1M);
        assertEq(hook.balanceOf(bca), RP_1M);
    }

    /// AC-13.3 at S2: cancellation stays available under freeze, pause and market close. The RD hook's only
    /// cancellation so far is voiding a Conversion Reference; the lock paths (#84, #87) must not call `_requireOpen`.
    function test_cancellationStaysAvailableUnderFreezePauseAndMarketClose() public {
        bytes32 ref = keccak256("pending issuance");
        _register(ref, bri, RP_1M);
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), bri, true)));
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), true)));
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (_next(), false)));

        vm.prank(conversionRegistrar);
        hook.voidConversionReference(ref);
        assertEq(uint8(hook.conversionReference(ref).status), uint8(RdCoreHook.ReferenceStatus.VOIDED));
    }
}
