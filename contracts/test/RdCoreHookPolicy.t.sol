// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Exposes the redemption check that the RD Redemption burn-lock path (#84) will call; the hook has no burn-lock yet.
contract RdCoreHookRedemptionCheck is RdCoreHook {
    constructor(
        address notary_,
        address minter_,
        address registrar_,
        address policyAdmin_,
        address registry_,
        address lease_,
        bytes32 id
    ) RdCoreHook(notary_, minter_, registrar_, policyAdmin_, registry_, lease_, id) {}

    function checkRedemption(address wallet, uint256 amount) external view {
        _checkRedemption(wallet, amount);
    }
}

/// Garuda limits and RD policy administration (spec §6.2 to §6.4, FR-13, AC-13.1 to AC-13.3, T31 subset).
contract RdCoreHookPolicyTest is RdCoreHookBase {
    uint256 constant RP_1M = 10_000_000_000; // Rp1,000,000 at ledger scale 4

    uint256 refCount;

    RdCoreHookRedemptionCheck redemption;
    address bca = makeAddr("bca.rd.settlement");
    address atom = makeAddr("atom");

    function setUp() public override {
        registry = new AssetRegistry(registrar);
        lease = new LeaseGuard(leaseKeeper);
        vm.prank(leaseKeeper);
        lease.renew(600);
        vm.prank(deployer);
        redemption = new RdCoreHookRedemptionCheck(
            notary, minter, conversionRegistrar, policyAdmin, address(registry), address(lease), RD
        );
        hook = redemption;
        _deployActive();
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _lock(bytes32 id, address owner, uint256 amount) internal {
        vm.prank(notary);
        hook.onLock(owner, id, owner, amount, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _prepare(bytes32 id, address owner, address to, uint256 amount) internal {
        vm.prank(notary);
        hook.onPrepareUnlock(owner, id, _to(to, amount), "", _prepared(NOTO_UPDATE_LOCK));
    }

    function _delegate(bytes32 id, address owner, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(owner, id, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(bytes32 id, address spender, address to, uint256 amount) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, id, _to(to, amount), "");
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

        _lock("mandiri lock", mandiri, RP_1M); // Mandiri: 1M spendable, 1M locked
        _lock("dvp", bri, RP_1M);
        _prepare("dvp", bri, mandiri, RP_1M); // Mandiri: 1M committed incoming
        assertEq(hook.incomingOf(mandiri), RP_1M);
        // 1M spendable + 1M locked + 1M incoming + 1M = 4M: at the limit.
        _transfer(bri, bri, mandiri, RP_1M);
        vm.expectRevert(RdCoreHook.MaximumBalanceExceeded.selector);
        _transfer(bri, bri, mandiri, 100);
        _refusedIssue(mandiri, 100, RdCoreHook.MaximumBalanceExceeded.selector);
        _lock("second dvp", bri, 100);
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.MaximumBalanceExceeded.selector);
        hook.onPrepareUnlock(bri, "second dvp", _to(mandiri, 100), "", _prepared(NOTO_UPDATE_LOCK));

        // The settled spend leaves incoming and joins the spendable balance: still 4M.
        _delegate("dvp", bri, atom);
        _unlocked("dvp", atom, mandiri, RP_1M);
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(hook.balanceOf(mandiri), 3 * RP_1M);
    }

    function test_aCancelledSpendIsNoLongerCommittedIncoming() public {
        _issue(bri, 5 * RP_1M);
        _lock("dvp", bri, RP_1M);
        _prepare("dvp", bri, mandiri, RP_1M);
        _prepare("dvp", bri, bca, RP_1M); // prepared again: the earlier spend is replaced
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(hook.incomingOf(bca), RP_1M);

        _delegate("dvp", bri, atom);
        _unlocked("dvp", atom, bri, RP_1M); // cancelled: back to its owner
        assertEq(hook.incomingOf(bca), 0);
        assertEq(hook.balanceOf(bri), 5 * RP_1M);
    }

    function test_theTransferLimitAppliesToAPreparedSpend() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, 0, RP_1M, 0, 0));
        _lock("dvp", bri, 2 * RP_1M);
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.TransferLimitExceeded.selector);
        hook.onPrepareUnlock(bri, "dvp", _to(mandiri, 2 * RP_1M), "", _prepared(NOTO_UPDATE_LOCK));
        _prepare("dvp", bri, bri, 2 * RP_1M); // a recovery to its owner is no transfer
    }

    function test_minimumBalanceIsCheckedAgainstSpendableBalanceAfterTheOperation() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, 0, 0, 0, RP_1M));
        _lock("dvp", bri, 2 * RP_1M); // spendable 3M

        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        _transfer(bri, bri, mandiri, 2 * RP_1M + 100);
        _transfer(bri, bri, mandiri, 2 * RP_1M);
        assertEq(hook.balanceOf(bri), RP_1M);

        vm.prank(notary);
        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        hook.onLock(bri, "second", bri, 100, "", _prepared(NOTO_CREATE_LOCK));
        vm.expectRevert(RdCoreHook.BelowMinimumBalance.selector);
        redemption.checkRedemption(bri, 100);
    }

    function test_theRedemptionLimitRefusesALargerRedemption() public {
        _issue(bri, 5 * RP_1M);
        _setLimits(_limits(0, RP_1M, 0, 0, 0));
        vm.expectRevert(RdCoreHook.RedemptionLimitExceeded.selector);
        redemption.checkRedemption(bri, RP_1M + 100);
        redemption.checkRedemption(bri, RP_1M);
    }

    function test_aMinimumAboveTheMaximumIsRefused() public {
        RdCoreHook.Limits memory l = _limits(0, 0, 0, RP_1M, RP_1M + 1);
        vm.prank(policyAdmin);
        vm.expectRevert(RdCoreHook.InvalidConfiguration.selector);
        hook.setLimits(4, l);
    }

    function test_eachChangeIsVersionedAndAuditedAndAppliesProspectively() public {
        _issue(bri, 5 * RP_1M);
        RdCoreHook.Limits memory l = _limits(0, 0, RP_1M, 0, 0);
        bytes memory call = abi.encodeCall(RdCoreHook.setLimits, (4, l));

        vm.expectEmit(address(hook));
        emit RdCoreHook.PolicyChanged(4, call);
        _set(call);
        assertEq(hook.policyVersion(), 4);
        assertEq(hook.limits().perTransfer, RP_1M);
        // RD already above the new limit stays where it is; only the next operation is checked.
        assertEq(hook.balanceOf(bri), 5 * RP_1M);

        _set(abi.encodeCall(RdCoreHook.setPaused, (5, true)));
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (6, false)));
        _set(abi.encodeCall(RdCoreHook.setFrozen, (7, bri, true)));
        assertEq(hook.policyVersion(), 7);
        assertTrue(hook.paused());
        assertFalse(hook.marketOpen());
        assertTrue(hook.frozen(bri));
    }

    function test_aStaleOrSkippedVersionIsRefused() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setPaused(3, true);
        vm.expectRevert(RdCoreHook.StalePolicyVersion.selector);
        hook.setPaused(5, true);
        hook.setPaused(4, true);
        vm.stopPrank();
    }

    function test_noPolicyChangeBeforePolicyIsInitialized() public {
        vm.prank(deployer);
        RdCoreHook fresh =
            new RdCoreHook(notary, minter, conversionRegistrar, policyAdmin, address(registry), address(lease), RD);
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
            hook.setLimits(4, l);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setPaused(4, true);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setMarketOpen(4, false);
            vm.expectRevert(RdCoreHook.Unauthorized.selector);
            hook.setFrozen(4, bri, true);
            vm.stopPrank();
        }
        assertEq(hook.policyVersion(), 3);
    }

    function test_pauseMarketCloseAndFreezeBlockNewOperations() public {
        _issue(bri, 5 * RP_1M);
        _makeEligible(bca);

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

    function test_pauseMarketCloseAndFreezeBlockANewLockAndItsDelegation() public {
        _issue(bri, 5 * RP_1M);
        _lock("dvp", bri, RP_1M);
        _prepare("dvp", bri, mandiri, RP_1M);
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), true)));

        vm.startPrank(notary);
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        hook.onLock(bri, "new", bri, RP_1M, "", _prepared(NOTO_CREATE_LOCK));
        vm.expectRevert(RdCoreHook.TokenPaused.selector);
        hook.onDelegateLock(bri, "dvp", atom, _prepared(NOTO_DELEGATE_LOCK));
        vm.stopPrank();

        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), false)));
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), mandiri, true)));
        vm.prank(notary);
        vm.expectRevert(RdCoreHook.WalletFrozen.selector);
        hook.onPrepareUnlock(bri, "dvp", _to(mandiri, RP_1M), "", _prepared(NOTO_UPDATE_LOCK));
    }

    /// AC-13.3 at S2: under freeze, pause and market close, a delegated lock still returns to its owner, an undelegated
    /// one is recovered by its owner (prepare and delegate to itself), and a Conversion Reference can still be voided.
    function test_cancellationAndTheReturnOfALockStayAvailableUnderFreezePauseAndMarketClose() public {
        _issue(bri, 5 * RP_1M);
        _lock("delegated", bri, RP_1M);
        _prepare("delegated", bri, mandiri, RP_1M);
        _delegate("delegated", bri, atom);
        _lock("undelegated", bri, RP_1M);
        _prepare("undelegated", bri, mandiri, RP_1M);
        bytes32 ref = keccak256("pending issuance");
        _register(ref, bri, RP_1M);

        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), bri, true)));
        _set(abi.encodeCall(RdCoreHook.setFrozen, (_next(), mandiri, true)));
        _set(abi.encodeCall(RdCoreHook.setPaused, (_next(), true)));
        _set(abi.encodeCall(RdCoreHook.setMarketOpen, (_next(), false)));

        _unlocked("delegated", atom, bri, RP_1M);
        _prepare("undelegated", bri, bri, RP_1M);
        _delegate("undelegated", bri, bri);
        _unlocked("undelegated", bri, bri, RP_1M);
        assertEq(hook.balanceOf(bri), 5 * RP_1M);
        assertEq(hook.lockedBalanceOf(bri) + hook.incomingOf(mandiri), 0);

        vm.prank(conversionRegistrar);
        hook.voidConversionReference(ref);
        assertEq(uint8(hook.conversionReference(ref).status), uint8(RdCoreHook.ReferenceStatus.VOIDED));
    }
}
