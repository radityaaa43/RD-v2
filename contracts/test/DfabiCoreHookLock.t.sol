// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// The DFABI leg's transfer-lock lifecycle (spec §5.0): policy gates the new operations, never the return of a lock.
contract DfabiCoreHookLockTest is DfabiCoreHookBase {
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    uint256 constant NOMINAL = 4 * DENOMINATION;
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _lock(address from, uint256 amount) internal {
        vm.prank(notary);
        hook.onLock(from, LOCK, from, amount, "", _prepared(NOTO_CREATE_LOCK));
    }

    function _prepare(address sender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.onPrepareUnlock(sender, LOCK, recipients, "", _prepared(NOTO_UPDATE_LOCK));
    }

    function _delegate(address sender, address delegate) internal {
        vm.prank(notary);
        hook.onDelegateLock(sender, LOCK, delegate, _prepared(NOTO_DELEGATE_LOCK));
    }

    function _unlocked(address spender, INotoHooks.UnlockRecipient[] memory recipients) internal {
        vm.prank(notary);
        hook.handleDelegateUnlock(spender, LOCK, recipients, "");
    }

    /// Freeze the owner, pause the Series and withdraw the owner's eligibility.
    function _restrict(address owner) internal {
        vm.startPrank(policyAdmin);
        hook.setFrozen(_v(), owner, true);
        hook.setPaused(_v(), true);
        hook.setEligible(_v(), owner, false);
        vm.stopPrank();
    }

    function test_theCustodianLegIsSpentToTheBanksHoldingWallet() public {
        _lock(custodian, NOMINAL);
        assertEq(hook.balanceOf(custodian), AWARDED - NOMINAL);
        assertEq(hook.lockedBalanceOf(custodian), NOMINAL);
        _prepare(custodian, _to(bri, NOMINAL));
        _delegate(custodian, atom);
        _unlocked(atom, _to(bri, NOMINAL));

        assertEq(hook.balanceOf(bri), NOMINAL);
        assertEq(hook.lockedBalanceOf(custodian), 0);
        assertEq(hook.custodianInventory(), AWARDED - NOMINAL);
        assertEq(hook.circulatingSupply(), NOMINAL);
    }

    /// AC-13.3 at S2: a delegated lock returns to its owner whatever freeze, pause, eligibility or status say.
    function test_aDelegatedLockReturnsToItsOwnerUnderFreezePauseIneligibilityAndCompromise() public {
        _lock(custodian, NOMINAL);
        _prepare(custodian, _to(bri, NOMINAL));
        _delegate(custodian, atom);
        _restrict(custodian);
        vm.prank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);

        _unlocked(atom, _to(custodian, NOMINAL));
        assertEq(hook.balanceOf(custodian), AWARDED);
        assertEq(hook.lockedBalanceOf(custodian), 0);
    }

    /// AC-13.3 and T16-A-U at S2: the owner recovers a prepared, undelegated lock under the same restrictions.
    function test_theOwnerRecoversAnUndelegatedLockUnderFreezePauseAndIneligibility() public {
        _lock(custodian, NOMINAL);
        _prepare(custodian, _to(bri, NOMINAL));
        _restrict(custodian);

        vm.expectRevert(TransferLocks.NotRecovery.selector); // checkpoint 2: never while the spend pays someone else
        _delegate(custodian, custodian);
        _prepare(custodian, _to(custodian, NOMINAL));
        _delegate(custodian, custodian);
        _unlocked(custodian, _to(custodian, NOMINAL));
        assertEq(hook.balanceOf(custodian), AWARDED);
    }

    function test_aLockedButUnpreparedLegIsPreparedBackToItsOwnerUnderRestrictions() public {
        _lock(custodian, NOMINAL);
        _restrict(custodian);
        _prepare(custodian, _to(custodian, NOMINAL));
        _delegate(custodian, custodian);
        _unlocked(custodian, _to(custodian, NOMINAL));
        assertEq(hook.balanceOf(custodian), AWARDED);
    }

    function test_freezePauseAndIneligibilityRefuseANewLock() public {
        vm.prank(policyAdmin);
        hook.setPaused(_v(), true);
        vm.expectRevert(DfabiCoreHook.SeriesPaused.selector);
        _lock(custodian, NOMINAL);
        vm.startPrank(policyAdmin);
        hook.setPaused(_v(), false);
        hook.setFrozen(_v(), custodian, true);
        vm.stopPrank();
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _lock(custodian, NOMINAL);
        vm.startPrank(policyAdmin);
        hook.setFrozen(_v(), custodian, false);
        hook.setEligible(_v(), custodian, false);
        vm.stopPrank();
        vm.expectRevert(DfabiCoreHook.NotEligible.selector);
        _lock(custodian, NOMINAL);
    }

    /// Spec §5.8: a bank's DvP leg is a new secondary operation, refused while the Series' market is closed; the
    /// custodian's Primary Award leg is issuer inventory and is not.
    function test_aClosedMarketRefusesABanksLockButNotTheCustodians() public {
        _distribute(bri, NOMINAL);
        vm.prank(policyAdmin);
        hook.setMarketOpen(_v(), false);
        vm.expectRevert(DfabiCoreHook.MarketClosed.selector);
        _lock(bri, NOMINAL);
        _lock(custodian, NOMINAL);
    }

    function test_aLockIsADenominationMultipleOfTheOwnersSpendableHolding() public {
        vm.expectRevert(DfabiCoreHook.NotDenominationMultiple.selector);
        _lock(custodian, NOMINAL + 1);
        vm.expectRevert(DfabiCoreHook.InsufficientBalance.selector);
        _lock(custodian, AWARDED + DENOMINATION);
    }

    function test_onlyAnActiveSeriesTakesANewLock() public {
        vm.prank(policyAdmin);
        hook.setStatus(AssetRegistry.Status.TRADING_CLOSED);
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        _lock(custodian, NOMINAL);
    }

    function test_aSpendIsPreparedOnlyToAnEligibleUnfrozenWallet() public {
        _lock(custodian, NOMINAL);
        address outsider = makeAddr("ineligible.holding");
        vm.expectRevert(DfabiCoreHook.NotEligible.selector);
        _prepare(custodian, _to(outsider, NOMINAL));
        vm.prank(policyAdmin);
        hook.setFrozen(_v(), bri, true);
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _prepare(custodian, _to(bri, NOMINAL));
        vm.expectRevert(DfabiCoreHook.InvalidRecipient.selector);
        _prepare(custodian, _to(minter, NOMINAL));
    }

    function test_aPausedSeriesRefusesANewSpendAndADelegationToAnAtom() public {
        _lock(custodian, NOMINAL);
        vm.prank(policyAdmin);
        hook.setPaused(_v(), true);
        vm.expectRevert(DfabiCoreHook.SeriesPaused.selector);
        _prepare(custodian, _to(bri, NOMINAL));
        vm.prank(policyAdmin);
        hook.setPaused(_v(), false);
        _prepare(custodian, _to(bri, NOMINAL));
        vm.prank(policyAdmin);
        hook.setFrozen(_v(), custodian, true);
        vm.expectRevert(DfabiCoreHook.WalletFrozen.selector);
        _delegate(custodian, atom);
    }

    function test_onlyTheOwnerPreparesAndDelegates() public {
        _lock(custodian, NOMINAL);
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _prepare(bri, _to(bri, NOMINAL));
        _prepare(custodian, _to(bri, NOMINAL));
        vm.expectRevert(TransferLocks.NotLockOwner.selector);
        _delegate(bri, bri);
    }

    function test_aRecoveryNeverRedirectsTheLockToAnotherParty() public {
        _lock(custodian, NOMINAL);
        _prepare(custodian, _to(custodian, NOMINAL));
        _delegate(custodian, custodian);
        vm.expectRevert(TransferLocks.UnexpectedUnlock.selector);
        _unlocked(custodian, _to(mandiri, NOMINAL));
    }
}
