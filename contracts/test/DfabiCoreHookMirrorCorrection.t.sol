// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// Amounts here are small constants: their int256 casts never truncate.
// forge-lint: disable-start(unsafe-typecast)

import {Vm} from "forge-std/Test.sol";
import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// Mirror correction (spec §9.7, AC-14.3) in a DFABI core hook: as in the RD core hook, only the recovery identity, only
/// while the Series is in reconciliation or paused, never a Noto call.
contract DfabiCoreHookMirrorCorrectionTest is DfabiCoreHookBase {
    bytes4 constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant LOCK = keccak256("lock 1");
    uint256 constant AWARDED = 10 * DENOMINATION;
    address atom = makeAddr("atom");

    function setUp() public override {
        super.setUp();
        vm.warp(500_000); // trading time
        _deployTradable(TRANCHE, AWARDED);
        _mint(minter, custodian, AWARDED, TRANCHE);
        _distribute(bri, DENOMINATION);
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(true));
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _transferCall() internal view returns (bytes memory) {
        return abi.encodeCall(DfabiCoreHook.onTransfer, (bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_TRANSFER)));
    }

    /// One Denomination locked by bi.custodian, prepared to Bank BRI, delegated to an atom that executes; the callback fails.
    function _executedLegWithFailedCallback() internal {
        _transition(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onLock, (custodian, LOCK, custodian, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK))
            )
        );
        _transition(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onPrepareUnlock,
                (custodian, LOCK, _to(bri, DENOMINATION), "", _prepared(NOTO_UPDATE_LOCK))
            )
        );
        _transition(
            notary, abi.encodeCall(DfabiCoreHook.onDelegateLock, (custodian, LOCK, atom, _prepared(NOTO_DELEGATE_LOCK)))
        );
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(false));
    }

    function _correction(bool withLock, address wallet, int256 amount) internal pure returns (bytes memory) {
        bytes32[] memory locks = new bytes32[](withLock ? 1 : 0);
        if (withLock) locks[0] = LOCK;
        TransferLocks.Adjustment[] memory a = new TransferLocks.Adjustment[](1);
        a[0] = TransferLocks.Adjustment(wallet, amount);
        return abi.encodeCall(DfabiCoreHook.correctMirror, (locks, a));
    }

    function test_aFailedCallbackHaltsTheSeriesUntilTheRecoveryIdentityCorrectsTheMirror() public {
        _executedLegWithFailedCallback();
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        this.transition(notary, _transferCall());

        vm.expectRevert(DfabiCoreHook.Unauthorized.selector);
        this.transition(policyAdmin, _correction(true, bri, int256(DENOMINATION)));

        vm.recordLogs();
        _transition(recovery, _correction(true, bri, int256(DENOMINATION)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == IPenteExternalCall.PenteExternalCall.selector) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(lease)); // never the Noto
            }
        }

        assertEq(hook.delegatedLocks().length, 0);
        assertEq(hook.lockedBalanceOf(custodian), 0);
        assertEq(hook.balanceOf(bri), 2 * DENOMINATION, "the distributed Denomination and the corrected leg");
        assertEq(hook.totalSupply(), AWARDED);
        _transition(notary, _transferCall()); // the barrier is open again
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
    }

    function test_withoutAnUnappliedUnlockItNeedsTheSeriesPaused() public {
        vm.expectRevert(DfabiCoreHook.NotInReconciliationOrPause.selector);
        this.transition(recovery, _correction(false, custodian, -int256(DENOMINATION)));
        vm.prank(policyAdmin);
        hook.setPaused(_v(), true);
        _transition(recovery, _correction(false, custodian, -int256(DENOMINATION)));
        assertEq(hook.balanceOf(custodian), AWARDED - 2 * DENOMINATION);
        assertEq(hook.totalSupply(), AWARDED - DENOMINATION);
    }

    function test_aLockStillActiveOnNotoIsNeverDropped() public {
        _executedLegWithFailedCallback();
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (LOCK)), abi.encode(true));
        vm.expectRevert(abi.encodeWithSelector(LeaseGuard.LockStillActive.selector, LOCK));
        this.transition(recovery, _correction(true, bri, int256(DENOMINATION)));
        assertEq(hook.delegatedLocks().length, 1);
    }

    /// Final review c4: a COMPROMISED Series is reconciled for evidence and never corrected (spec §9.7, #105), on chain as
    /// well as in BI's backend.
    function test_aCompromisedSeriesIsNeverCorrected() public {
        vm.startPrank(policyAdmin);
        hook.setPaused(_v(), true);
        hook.setStatus(AssetRegistry.Status.COMPROMISED);
        vm.stopPrank();
        vm.expectRevert(DfabiCoreHook.StatusForbids.selector);
        this.transition(recovery, _correction(false, custodian, -int256(DENOMINATION)));
    }
}

// forge-lint: disable-end(unsafe-typecast)
