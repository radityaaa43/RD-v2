// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Test.sol";
import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {awardFingerprint} from "../src/AwardPayments.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {DebitApproval, IRdObligation} from "../src/IRdModules.sol";
import {DVP_CASH} from "../src/RdKinds.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {AWARD_PAYMENT} from "../src/RdKinds.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// A Wallet's own transfers and the RD leg of a DvP (spec §5.0, §5.3), the lease (§9.6) and mirror correction (§9.7).
contract RdPaymentTest is RdCoreHookBase {
    uint256 constant AMOUNT = 1_000_000 * RP;
    uint256 constant HALF = AMOUNT / 2;
    int256 constant INT_HALF = 5_000_000_000;
    int256 constant INT_SEN = 100;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _fund(bri, AMOUNT);
    }

    // ---- Transfers ----

    function test_anEligibleBankPaysAnotherEligibleBank() public {
        _transition(notary, _transferCall(bri, bri, mandiri, SEN, ""));
        assertEq(hook.balanceOf(bri), AMOUNT - SEN);
        assertEq(hook.balanceOf(mandiri), SEN);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    function test_aTransferGoesToAnotherHolderInWholeSen() public {
        address[6] memory signers = [notary, minter, operator, recovery, deployer, keyRecovery];
        for (uint256 i; i < signers.length; i++) {
            _refused(notary, _transferCall(bri, bri, signers[i], SEN, ""), _err(CoreHook.InvalidRecipient.selector));
        }
        _refused(notary, _transferCall(bri, bri, bri, SEN, ""), _err(CoreHook.InvalidRecipient.selector));
        _refused(notary, _transferCall(bri, bri, address(0), SEN, ""), _err(CoreHook.InvalidRecipient.selector));
        _refused(notary, _transferCall(bri, bri, mandiri, SEN + 1, ""), _err(RdCoreHook.NotWholeSen.selector));
        _refused(notary, _transferCall(bri, bri, mandiri, 0, ""), _err(RdCoreHook.NotWholeSen.selector));
    }

    function test_nobodyElseMovesABanksRd() public {
        address[3] memory others = [mandiri, minter, policyAdmin];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(); // the obligation module finds no entry, whoever asks
            this.transitionThroughPente(
                address(hook), notary, _transferCall(others[i], bri, mandiri, SEN, abi.encode("entry"))
            );
        }
    }

    function test_pauseMarketFreezeAndEligibilityStopATransferAndALock() public {
        bytes[2] memory calls = [
            _transferCall(bri, bri, mandiri, SEN, ""), _lockCall(LOCK, bri, mandiri, SEN, _accepted(bri, mandiri, SEN))
        ];
        for (uint256 i; i < calls.length; i++) {
            _setPaused(true);
            _refused(notary, calls[i], _err(RdPolicy.TokenPaused.selector));
            _setPaused(false);
            _setMarketOpen(false);
            _refused(notary, calls[i], _err(RdPolicy.MarketClosed.selector));
            _setMarketOpen(true);
            address[2] memory sides = [bri, mandiri];
            for (uint256 j; j < sides.length; j++) {
                _setFrozen(sides[j], true);
                _refused(notary, calls[i], abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, sides[j]));
                _setFrozen(sides[j], false);
                _setEligible(sides[j], false);
                _refused(notary, calls[i], abi.encodeWithSelector(RdPolicy.NotEligible.selector, sides[j]));
                _setEligible(sides[j], true);
            }
            _setConversionPaused(true); // conversions only
            _transition(notary, calls[i]);
            _setConversionPaused(false);
        }
    }

    // ---- Locks ----

    function test_aDelegatedLockIsSpentToItsPreparedRecipient() public {
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        assertEq(hook.balanceOf(bri), HALF);
        assertEq(hook.lockedBalanceOf(bri), HALF);
        assertEq(hook.incomingOf(mandiri), HALF);
        assertEq(hook.delegatedLocks().length, 1);
        _settle(LOCK, mandiri, HALF);
        assertEq(hook.balanceOf(mandiri), HALF);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(hook.delegatedLocks().length, 0);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    function test_aCancelledLockReturnsToItsOwnerWhateverThePolicy() public {
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        _setPaused(true);
        _setFrozen(bri, true);
        _settle(LOCK, bri, HALF);
        assertEq(hook.balanceOf(bri), AMOUNT);
        assertEq(hook.incomingOf(mandiri), 0);
    }

    function test_theOwnerTakesBackALockWhateverThePolicy() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        _refused(notary, _delegateCall(bri, LOCK, bri), _err(TransferLocks.NotRecovery.selector));
        _setPaused(true);
        _setFrozen(bri, true);
        _setMarketOpen(false);
        vm.warp(block.timestamp + 601); // and without a lease
        _transition(notary, _backCall(bri, LOCK, bri, HALF));
        assertEq(hook.incomingOf(mandiri), 0);
        _transition(notary, _delegateCall(bri, LOCK, bri));
        _transition(notary, _settledCall(LOCK, _to(bri, HALF)));
        assertEq(hook.balanceOf(bri), AMOUNT);
    }

    function test_aLockIsPreparedAgainOnlyBackToItsOwner() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        _refused(notary, _backCall(bri, LOCK, bca, HALF), _err(CoreHook.Unsupported.selector));
        _refused(notary, _backCall(bri, LOCK, bri, HALF - SEN), _err(TransferLocks.AmountMismatch.selector));
        _refused(notary, _backCall(mandiri, LOCK, bri, HALF), _err(TransferLocks.NotLockOwner.selector));
        // In two parts it would not settle as a return.
        INotoHooks.UnlockRecipient[] memory parts = new INotoHooks.UnlockRecipient[](2);
        (parts[0], parts[1]) = (INotoHooks.UnlockRecipient(bri, HALF - SEN), INotoHooks.UnlockRecipient(bri, SEN));
        _refused(
            notary,
            abi.encodeCall(CoreHook.onPrepareUnlock, (bri, LOCK, parts, "", _prepared(NOTO_UPDATE_LOCK))),
            _err(CoreHook.Unsupported.selector)
        );
        _refused(notary, _delegateCall(mandiri, LOCK, atom), _err(TransferLocks.NotLockOwner.selector));
    }

    function test_aLockIsTheOwnersForExactlyItsAmountAndWithinItsBalance() public {
        _refused(
            notary,
            abi.encodeCall(
                RdCoreHook.onCreateTransferLock,
                (mandiri, LOCK, bri, SEN, _to(mandiri, SEN), "", _prepared(NOTO_CREATE_LOCK))
            ),
            _err(KeyRing.Unauthorized.selector)
        );
        _refused(
            notary,
            abi.encodeCall(
                RdCoreHook.onCreateTransferLock,
                (bri, LOCK, bri, HALF, _to(mandiri, SEN), "", _prepared(NOTO_CREATE_LOCK))
            ),
            _err(TransferLocks.AmountMismatch.selector)
        );
        bytes memory tooMuch = _lockCall(LOCK, bri, mandiri, AMOUNT + SEN, _accepted(bri, mandiri, AMOUNT + SEN));
        vm.expectRevert(); // arithmetic underflow
        this.transitionThroughPente(address(hook), notary, tooMuch);
        _refused(
            notary,
            _lockCall(LOCK, bri, recovery, SEN, _accepted(bri, recovery, SEN)),
            _err(CoreHook.InvalidRecipient.selector)
        );
        _transition(notary, _lockCall(LOCK, bri, mandiri, SEN, _accepted(bri, mandiri, SEN)));
        _refused(
            notary,
            _lockCall(LOCK, bri, mandiri, SEN, _accepted(bri, mandiri, SEN)),
            _err(TransferLocks.DuplicateLock.selector)
        );
    }

    function test_aLockWithAnUnknownPurposeIsRefused() public {
        bytes memory err = _err(RdObligation.UnknownPurpose.selector);
        _refused(notary, _lockCall(LOCK, bri, mandiri, SEN, abi.encode("COLLATERAL")), err);
        _refused(notary, _lockCall(LOCK, bri, mandiri, SEN, abi.encode(AWARD_PAYMENT)), err);
    }

    function test_anUnlockThatIsNeitherThePreparedSpendNorTheReturnIsRefused() public {
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        bytes memory err = _err(TransferLocks.UnexpectedUnlock.selector);
        _refused(notary, _settledCall(LOCK, _to(bca, HALF)), err);
        _refused(notary, _settledCall(LOCK, _to(mandiri, SEN)), err);
        _refused(notary, _settledCall(LOCK, new INotoHooks.UnlockRecipient[](0)), err);
        _refused(notary, _settledCall("another lock", _to(bri, HALF)), _err(TransferLocks.UnknownLock.selector));
    }

    /// A lock that pays two Wallets: both count it as incoming, and both are paid.
    /// No module agrees to one yet.
    function test_aLockMayPaySeveralWallets() public {
        vm.mockCall(
            address(obligations),
            abi.encodeWithSelector(IRdObligation.authorizeDebit.selector),
            abi.encode(DebitApproval(DVP_CASH, 0, 0, 0))
        );
        INotoHooks.UnlockRecipient[] memory to = new INotoHooks.UnlockRecipient[](2);
        (to[0], to[1]) = (INotoHooks.UnlockRecipient(mandiri, SEN), INotoHooks.UnlockRecipient(bca, 2 * SEN));
        _transition(
            notary,
            abi.encodeCall(
                RdCoreHook.onCreateTransferLock, (bri, LOCK, bri, 3 * SEN, to, "", _prepared(NOTO_CREATE_LOCK))
            )
        );
        assertEq(hook.incomingOf(bca), 2 * SEN);
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _transition(notary, _settledCall(LOCK, to));
        assertEq(hook.balanceOf(mandiri), SEN);
        assertEq(hook.balanceOf(bca), 2 * SEN);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    // ---- The hand-over ----

    /// No plain key and no atom of an unknown factory ever holds a lock.
    function test_aLockGoesOnlyToAnAtomOfAnAdmittedFactory() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        _onNoto(LOCK, true);
        address[3] memory others = [mandiri, makeAddr("another factory's atom"), group];
        for (uint256 i; i < others.length; i++) {
            _refused(
                notary,
                _delegateCall(bri, LOCK, others[i]),
                abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, others[i])
            );
        }
        _transition(notary, _delegateCall(bri, LOCK, atom));
    }

    function test_pauseMarketAndFreezeStopTheHandOver() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        bytes memory delegate = _delegateCall(bri, LOCK, atom);
        _setPaused(true);
        _refused(notary, delegate, _err(RdPolicy.TokenPaused.selector));
        _setPaused(false);
        _setMarketOpen(false);
        _refused(notary, delegate, _err(RdPolicy.MarketClosed.selector));
        _setMarketOpen(true);
        _setFrozen(bri, true);
        _refused(notary, delegate, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, bri));
    }

    bytes32 constant AWARD = keccak256("award 1");
    bytes32 constant SALT = keccak256("salt");

    function _award(address token) internal pure returns (bytes memory) {
        return abi.encode(AWARD_PAYMENT, token, AWARD, SALT);
    }

    function test_anAwardsPaymentIsRecordedOnBesuAsItsLockIsHandedOver() public {
        address token = makeAddr("series noto");
        bytes32 fingerprint = awardFingerprint(bri, treasury, HALF, token, AWARD, SALT);
        _transition(notary, _lockCall(LOCK, bri, treasury, HALF, _award(token)));
        assertEq(payments.payments(RD, fingerprint), 0); // not before the hand-over
        _onNoto(LOCK, true);
        _refused(
            notary,
            _delegateCall(bri, LOCK, mandiri),
            abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, mandiri)
        );
        _transition(notary, _delegateCall(bri, LOCK, atom));
        assertEq(payments.payments(RD, fingerprint), LOCK);
    }

    function test_aLockTakenBackPaysNoAwardAnyMore() public {
        address token = makeAddr("series noto");
        _transition(notary, _lockCall(LOCK, bri, treasury, HALF, _award(token)));
        _transition(notary, _backCall(bri, LOCK, bri, HALF));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        assertEq(payments.payments(RD, awardFingerprint(bri, treasury, HALF, token, AWARD, SALT)), 0);
    }

    function test_anAwardIsPaidToOnePayee() public {
        INotoHooks.UnlockRecipient[] memory to = new INotoHooks.UnlockRecipient[](2);
        (to[0], to[1]) = (INotoHooks.UnlockRecipient(treasury, SEN), INotoHooks.UnlockRecipient(treasury, SEN));
        _refused(
            notary,
            abi.encodeCall(
                RdCoreHook.onCreateTransferLock,
                (bri, LOCK, bri, 2 * SEN, to, _award(noto), _prepared(NOTO_CREATE_LOCK))
            ),
            _err(CoreHook.InvalidRecipient.selector)
        );
    }

    // ---- The lease and the startup barrier ----

    function test_onceTheLeaseLapsesEveryNewOperationReverts() public {
        _transition(notary, _lockCall("open", bri, mandiri, SEN, _accepted(bri, mandiri, SEN)));
        vm.warp(block.timestamp + 601);
        bytes memory err = _err(LeaseGuard.LeaseLapsed.selector);
        _refused(notary, _transferCall(bri, bri, mandiri, SEN, ""), err);
        _refused(notary, _lockCall(LOCK, bri, mandiri, SEN, _accepted(bri, mandiri, SEN)), err);
        _refused(notary, _burnLockCall(LOCK, bri, SEN), err);
        _refused(notary, _delegateCall(bri, "open", atom), err);
    }

    function test_theLeaseIsCheckedBeforeTheNotoCall() public {
        vm.recordLogs();
        vm.prank(notary);
        hook.onTransfer(bri, bri, mandiri, SEN, "", _prepared(NOTO_TRANSFER));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2);
        assertEq(address(uint160(uint256(logs[0].topics[1]))), address(lease));
        assertEq(address(uint160(uint256(logs[1].topics[1]))), noto);
    }

    function test_aDelegatedLockIsWatchedUntilItsCallback() public {
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        _onNoto(LOCK, false); // the atom ran while BI was away
        bytes memory transfer = _transferCall(bri, bri, mandiri, SEN, "");
        _refused(notary, transfer, abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        _transition(notary, _settledCall(LOCK, _to(mandiri, HALF)));
        _transition(notary, transfer);
    }

    /// Any bank ends its own lock on Besu when it likes: until BI hears of it that bank waits, and nobody else does.
    function test_oneBanksUnlockStopsNoOtherBankAndNoMint() public {
        _fund(bca, AMOUNT);
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        _lockAndDelegate("bca 1", bca, mandiri, SEN, _accepted(bca, mandiri, SEN));
        bytes32 second = "bca 2";
        _lockAndDelegate(second, bca, mandiri, SEN, _accepted(bca, mandiri, SEN));
        _onNoto(LOCK, false);
        _transition(notary, _transferCall(bca, bca, mandiri, SEN, ""));
        _transition(notary, _lockCall("bca 3", bca, mandiri, SEN, _accepted(bca, mandiri, SEN)));
        _fund(mandiri, SEN);
        assertEq(hook.delegatedLocks().length, 3); // BI's own check after a restart still sees every one
        // Each owner's list keeps the rest as one of them ends.
        _onNoto(second, false);
        _settle("bca 1", mandiri, SEN);
        _refused(
            notary,
            _transferCall(bca, bca, mandiri, SEN, ""),
            abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, second)
        );
        _settle(second, mandiri, SEN);
        _transition(notary, _transferCall(bca, bca, mandiri, SEN, ""));
        assertEq(hook.delegatedLocks().length, 1);
    }

    // ---- Mirror correction ----

    function _locks(bytes32 id) internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](1);
        ids[0] = id;
    }

    function _adjust(address wallet, int256 amount) internal pure returns (TransferLocks.Adjustment[] memory a) {
        a = new TransferLocks.Adjustment[](1);
        a[0] = TransferLocks.Adjustment(wallet, amount);
    }

    function _correction(bytes32[] memory locks, TransferLocks.Adjustment[] memory a)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(CoreHook.correctMirror, (locks, a, INSTRUCTION));
    }

    function test_aFailedCallbackIsCorrectedByTheRecoveryIdentityOnly() public {
        _lockAndDelegate(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF));
        bytes memory correction = _correction(_locks(LOCK), _adjust(mandiri, INT_HALF));
        _refused(recovery, correction, abi.encodeWithSelector(LeaseGuard.LockStillActive.selector, LOCK));
        _onNoto(LOCK, false);
        address[4] memory others = [notary, policyAdmin, keyRecovery, operator];
        for (uint256 i; i < others.length; i++) {
            _refused(others[i], correction, _err(KeyRing.Unauthorized.selector));
        }

        vm.expectEmit(address(hook));
        emit CoreHook.MirrorCorrected(_locks(LOCK), _adjust(mandiri, INT_HALF), INSTRUCTION);
        _transition(recovery, correction);
        assertEq(hook.delegatedLocks().length, 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.balanceOf(mandiri), HALF);
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(hook.totalSupply(), AMOUNT);
        _transition(notary, _transferCall(bri, bri, mandiri, SEN, "")); // the barrier is open again
    }

    function test_aCorrectionWithoutAnUnappliedUnlockNeedsAPause() public {
        bytes memory correction = _correction(new bytes32[](0), _adjust(bri, -INT_SEN));
        _refused(recovery, correction, _err(CoreHook.NotInReconciliationOrPause.selector));
        _setConversionPaused(true);
        _transition(recovery, correction);
        _setConversionPaused(false);
        _setPaused(true);
        _transition(recovery, correction);
        assertEq(hook.balanceOf(bri), AMOUNT - 2 * SEN);
        assertEq(hook.totalSupply(), AMOUNT - 2 * SEN);
        vm.expectRevert(); // arithmetic underflow: never more than the mirror holds
        this.transitionThroughPente(address(hook), recovery, _correction(new bytes32[](0), _adjust(mandiri, -INT_SEN)));
    }

    function test_onlyADelegatedLockIsDropped() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        _onNoto(LOCK, false);
        _refused(recovery, _correction(_locks(LOCK), _adjust(bri, INT_HALF)), _err(TransferLocks.NotDelegated.selector));
    }

    /// Nobody but the obligation module spends a lock the group still holds (its use is tested with a later module).
    function test_onlyTheObligationModuleSpendsAHeldLock() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, HALF, _accepted(bri, mandiri, HALF)));
        bytes memory spend = abi.encodeCall(ILockableCapability.spendLock, (LOCK, "", ""));
        address[3] memory others = [operator, notary, address(policy)];
        for (uint256 i; i < others.length; i++) {
            _refused(
                others[i],
                abi.encodeCall(RdCoreHook.spendHeldLock, (LOCK, _to(mandiri, HALF), spend)),
                _err(KeyRing.Unauthorized.selector)
            );
        }
    }
}
