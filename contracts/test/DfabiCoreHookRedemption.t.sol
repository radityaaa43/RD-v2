// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// The Redemption atom's DFABI leg (spec §5.10, §5.11, FR-11, AC-11.1 and T21 at S2): the holder burn-locks its own
/// holding with its own Signing Identity once the Series is `TRADING_CLOSED` or `MATURED`, delegates it to the atom, and
/// the atom's spend burns it; `handleDelegateUnlock` drops the mirror's holding and supply. Nobody else burns a holding.
contract DfabiCoreHookRedemptionTest is DfabiCoreHookBase {
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant LOCK = keccak256("burn lock 1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    uint256 constant HELD = 4 * DENOMINATION;
    address atom = makeAddr("redemption atom");

    function setUp() public override {
        super.setUp();
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _transfer(custodian, custodian, bri, HELD);
    }

    function _none() internal pure returns (INotoHooks.UnlockRecipient[] memory) {
        return new INotoHooks.UnlockRecipient[](0);
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _setStatus(AssetRegistry.Status to) internal {
        vm.startPrank(policyAdmin);
        // The lifecycle runs in order (spec §5.11): MATURED only from TRADING_CLOSED.
        if (to == AssetRegistry.Status.MATURED && hook.status() == AssetRegistry.Status.ACTIVE) {
            hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
        }
        hook.setStatus(to);
        vm.stopPrank();
    }

    function _burnLock(address sender, address from, uint256 amount) internal {
        vm.prank(notary);
        hook.onCreateBurnLock(sender, LOCK, from, amount, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _delegate(address sender, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(sender, LOCK, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(address spender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, LOCK, recipients, "");
    }

    /// T21 at S2: the atom's spend of the holder's burn-lock burns it; the mirror's holding and supply drop.
    function test_theAtomBurnsTheHoldersOwnBurnLockAndSupplyDrops() public {
        _setStatus(AssetRegistry.Status.MATURED);
        _burnLock(bri, bri, HELD);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(hook.lockedBalanceOf(bri), HELD);
        assertEq(hook.totalSupply(), AWARDED, "a burn-locked holding is still supply");

        _delegate(bri, atom);
        _unlocked(atom, _none());
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(hook.totalSupply(), AWARDED - HELD);
        assertEq(hook.circulatingSupply(), 0, "only issuer inventory is left");
        assertEq(hook.lockOf(LOCK).owner, address(0));
    }

    /// The §5.11 table: Redemption burn-locks from `TRADING_CLOSED`, never while `ACTIVE`, `RETIRED` or `COMPROMISED`.
    function test_aBurnLockNeedsTheSeriesTradingClosedOrMatured() public {
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _burnLock(bri, bri, HELD);

        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        _burnLock(bri, bri, HELD);
        _setStatus(AssetRegistry.Status.MATURED);
        _delegate(bri, atom);

        _setStatus(AssetRegistry.Status.COMPROMISED);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        vm.prank(notary);
        hook.onCreateBurnLock(mandiri, keccak256("other"), mandiri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK));
        // Cancellation and recovery stay open on a COMPROMISED Series: the atom's release returns the holding.
        _unlocked(atom, _to(bri, HELD));
        assertEq(hook.balanceOf(bri), HELD);
    }

    /// AC-11.1: no path burns a bank's holding without the bank's own Signing Identity: not BI's custodian, minter or
    /// policy administrator, not the notary, not another bank.
    function test_onlyTheHoldersOwnSigningIdentityBurnLocksItsHolding() public {
        _setStatus(AssetRegistry.Status.MATURED);
        address[5] memory others = [custodian, minter, policyAdmin, notary, mandiri];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
            _burnLock(others[i], bri, HELD);
        }
        // Nor more than its spendable holding, nor outside the Denomination.
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _burnLock(bri, bri, HELD + DENOMINATION);
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _burnLock(bri, bri, DENOMINATION / 2);
        // Only the owner delegates its burn-lock.
        _burnLock(bri, bri, HELD);
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _delegate(mandiri, atom);
    }

    /// A burn-lock never becomes a transfer: prepared again only back to its owner, which ends it as a burn-lock.
    function test_aBurnLockIsNeverPreparedToAnotherWallet() public {
        _setStatus(AssetRegistry.Status.MATURED);
        _burnLock(bri, bri, HELD);
        vm.expectRevert(DfabiCoreHook.InvalidRecipient.selector);
        vm.prank(notary);
        hook.onPrepareUnlock(bri, LOCK, _to(mandiri, HELD), "", _prepared(NOTO_UPDATE_LOCK));

        // Recovery (spec §9.4): back to the owner, delegated to itself and cancelled; the holding returns, supply unchanged.
        vm.prank(notary);
        hook.onPrepareUnlock(bri, LOCK, _to(bri, HELD), "", _prepared(NOTO_UPDATE_LOCK));
        _delegate(bri, bri);
        _unlocked(bri, _to(bri, HELD));
        assertEq(hook.balanceOf(bri), HELD);
        assertEq(hook.totalSupply(), AWARDED);
    }

    /// A frozen holder or a paused Series takes no new Redemption step; the burn-lock already delegated still returns.
    function test_aFrozenHolderOrPausedSeriesStartsNoRedemption() public {
        _setStatus(AssetRegistry.Status.MATURED);
        _burnLock(bri, bri, HELD);
        vm.prank(policyAdmin);
        hook.setFrozen(bri, true);
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _delegate(bri, atom);
        vm.prank(policyAdmin);
        hook.setFrozen(bri, false);
        _delegate(bri, atom);
        vm.prank(policyAdmin);
        hook.setPaused(true);
        _unlocked(atom, _to(bri, HELD));
        vm.expectRevert(DfabiCoreHook.SeriesPaused.selector);
        vm.prank(notary);
        hook.onCreateBurnLock(bri, keccak256("again"), bri, HELD, "", _prepared(NOTO_CREATE_LOCK));
    }
}
