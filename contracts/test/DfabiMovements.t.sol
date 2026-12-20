// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {CashflowModule} from "../src/CashflowModule.sol";
import {CoreHook, IHookModule} from "../src/CoreHook.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {HookModule} from "../src/HookModule.sol";
import {
    AVAILABLE,
    BLOCKED,
    CORPORATE_ACTION,
    HOLD_TO_MATURITY,
    ISeriesModule,
    LOCK_DVP,
    LOCK_FOP,
    Payoff,
    RESTRICTED
} from "../src/ISeriesModule.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";

/// What a bank does with its units: transfer free of payment, lock them for a settlement, and take a lock back. And what BI
/// does with them, which is never to give them to anyone else.
contract DfabiMovementsTest is DfabiCoreHookBase {
    uint256 constant HELD = 10 * DENOMINATION;
    address atom;

    function setUp() public override {
        super.setUp();
        _deployTradable();
        _issue("award 1", bri, briRd, HELD);
        atom = _atom(SettlementDeadlineGuard.Kind.SECONDARY, "rd lock", DEADLINE);
    }

    function _refusedMovements(bytes4 err) internal {
        _refused(notary, _transferCall(bri, mandiri, DENOMINATION), _err(err));
        _refused(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP), _err(err));
    }

    function test_aBankMovesItsOwnAvailableUnits() public {
        _transition(notary, _transferCall(bri, mandiri, DENOMINATION));
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
        assertEq(hook.totalSupply(), HELD);
        _refused(notary, _transferCall(bri, mandiri, HELD), _err(DfabiCoreHook.InsufficientBalance.selector));
        _refused(
            notary, _transferCall(bri, mandiri, DENOMINATION + 1), _err(DfabiCoreHook.NotDenominationMultiple.selector)
        );
        _refused(notary, _transferCall(bri, bri, DENOMINATION), _err(CoreHook.InvalidRecipient.selector));
        _refused(notary, _transferCall(bri, servicer, DENOMINATION), _err(CoreHook.InvalidRecipient.selector));
        _refused(
            notary, _lockCall(LOCK, bri, mandiri, HELD, LOCK_DVP), _err(DfabiCoreHook.InsufficientBalance.selector)
        );
    }

    /// Nothing moves, locks or burns a bank's units but the bank's own Signing Identity, and BI only to redeem.
    function test_nobodyElseTakesABanksUnits() public {
        address[5] memory others = [minter, policyAdmin, redeemer, notary, mandiri];
        vm.startPrank(notary);
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.onTransfer(others[i], bri, mandiri, DENOMINATION, "", _prepared(NOTO_TRANSFER));
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.onCreateTransferLock(
                others[i],
                LOCK,
                bri,
                DENOMINATION,
                _to(mandiri, DENOMINATION),
                abi.encode(LOCK_DVP),
                _prepared(NOTO_CREATE_LOCK)
            );
            if (others[i] == redeemer) continue;
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.onBurn(others[i], bri, DENOMINATION, "", _prepared(NOTO_TRANSFER));
        }
        // Nor does the bank end its own: what it is owed comes with the burn.
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.onBurn(bri, bri, DENOMINATION, "", _prepared(NOTO_TRANSFER));
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onCreateBurnLock(bri, LOCK, bri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK));
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onLock(bri, LOCK, bri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK));
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onUnlock(bri, LOCK, _nobody(), "", _prepared(NOTO_TRANSFER));
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onPrepareBurnUnlock(bri, LOCK, bri, DENOMINATION, "", _prepared(NOTO_UPDATE_LOCK));
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onPrepareMintUnlock(minter, LOCK, _nobody(), "", _prepared(NOTO_UPDATE_LOCK));
        vm.stopPrank();
    }

    function test_movementsStopWithTheMarketTheSeriesAndTheWallets() public {
        _policy(abi.encodeCall(DfabiCoreHook.setMarketOpen, (_next(), INSTRUCTION, false)));
        _refusedMovements(DfabiCoreHook.MarketClosed.selector);
        _policy(abi.encodeCall(DfabiCoreHook.setMarketOpen, (_next(), INSTRUCTION, true)));
        _setPaused(true);
        _refusedMovements(DfabiCoreHook.SeriesPaused.selector);
        _setPaused(false);
        address[2] memory wallets = [bri, mandiri];
        for (uint256 i; i < 2; i++) {
            _setFrozen(wallets[i], true);
            _refusedMovements(DfabiCoreHook.WalletFrozen.selector);
            _setFrozen(wallets[i], false);
            _setEligible(wallets[i], false);
            _refusedMovements(DfabiCoreHook.NotEligible.selector);
            _setEligible(wallets[i], true);
        }
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        _refusedMovements(DfabiCoreHook.StatusForbids.selector);
    }

    function test_aFreeTransferAsksBesuForTheTimeAndTheLease() public {
        bytes memory call = _transferCall(bri, mandiri, DENOMINATION);
        vm.warp(lease.validUntil());
        _refused(notary, call, _err(LeaseGuard.LeaseLapsed.selector));
        vm.warp(FREEZE_START);
        _renew();
        _refused(notary, call, _err(SettlementDeadlineGuard.InsideFreezeWindow.selector));
        vm.warp(CUTOFF);
        _renew();
        _refused(notary, call, _err(SettlementDeadlineGuard.TradingCutoffPassed.selector));
        vm.warp(CUTOFF - 1);
        _transition(notary, call);
    }

    // ---- Locks ----

    function test_aLockSaysWhatItIsForAndTheModuleDecides() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        assertEq(hook.purposeOf(LOCK), LOCK_DVP);
        _transition(notary, _lockCall("second", bri, mandiri, DENOMINATION, LOCK_FOP));
        _refused(
            notary,
            _lockCall("third", bri, mandiri, DENOMINATION, "REPO_COLLATERAL"),
            _err(CashflowModule.UnknownPurpose.selector)
        );
        INotoHooks.UnlockRecipient[] memory two = new INotoHooks.UnlockRecipient[](2);
        (two[0], two[1]) = (_to(mandiri, DENOMINATION)[0], _to(mandiri, DENOMINATION)[0]);
        _refused(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onCreateTransferLock,
                (bri, "third", bri, 2 * DENOMINATION, two, abi.encode(LOCK_DVP), _prepared(NOTO_CREATE_LOCK))
            ),
            _err(CashflowModule.InvalidMovement.selector)
        );
        assertEq(hook.balanceOf(bri), HELD - 2 * DENOMINATION);
        assertEq(hook.lockedBalanceOf(bri), 2 * DENOMINATION);
        assertEq(hook.totalSupply(), HELD);
    }

    function test_aLockSettlesInAnAtomOfAnAdmittedFactoryOnly() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        _refused(
            notary,
            _delegateCall(bri, LOCK, mandiri),
            abi.encodeWithSelector(AssetRegistry.NotATradeContract.selector, mandiri)
        );
        // To itself the owner would run the prepared spend outside the atom.
        _refused(notary, _delegateCall(bri, LOCK, bri), _err(TransferLocks.NotRecovery.selector));
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _transition(notary, _settledCall(LOCK, _to(mandiri, DENOMINATION)));
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.purposeOf(LOCK), 0);
    }

    /// Two banks that agree cannot call their trade an issuance, whose atom knows no freeze window and no cutoff.
    function test_aBanksLockGoesOnlyToAnAtomForTrades() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        SettlementDeadlineGuard.Kind[2] memory others =
            [SettlementDeadlineGuard.Kind.PRIMARY, SettlementDeadlineGuard.Kind.REDEMPTION];
        for (uint256 i; i < 2; i++) {
            address other = _atom(others[i], "rd trade", DEADLINE);
            registry.requireSettlementContract(other);
            _refused(
                notary,
                _delegateCall(bri, LOCK, other),
                abi.encodeWithSelector(AssetRegistry.NotATradeContract.selector, other)
            );
        }
    }

    /// A suspended bank starts nothing new with its units. It still receives some, and a lock it made before settles.
    function test_aSuspendedWalletStartsNothingButReceives() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        _setSuspended(bri, true);
        bytes memory err = abi.encodeWithSelector(CashflowModule.WalletSuspended.selector, bri);
        _refused(notary, _transferCall(bri, mandiri, DENOMINATION), err);
        _refused(notary, _lockCall("second", bri, mandiri, DENOMINATION, LOCK_FOP), err);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _onNoto(LOCK, false);
        _transition(notary, _settledCall(LOCK, _to(mandiri, DENOMINATION)));
        uint256 before = hook.balanceOf(bri);
        _transition(notary, _transferCall(mandiri, bri, DENOMINATION));
        assertEq(hook.balanceOf(bri), before + DENOMINATION);
        _setSuspended(bri, false);
        _transition(notary, _transferCall(bri, mandiri, DENOMINATION));
    }

    /// One bank's lock that ended on Besu holds up that bank, until BI hears of it, and no other.
    function test_oneBanksUnlockStopsNoOtherBank() public {
        _issue("award of mandiri", mandiri, mandiriRd, DENOMINATION);
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _onNoto(LOCK, false);
        _transition(notary, _transferCall(mandiri, bri, DENOMINATION));
        _issue("another award", mandiri, mandiriRd, DENOMINATION);
        _refused(
            notary,
            _transferCall(bri, mandiri, DENOMINATION),
            abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK)
        );
    }

    function test_handingALockOverIsANewOperation() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        bytes memory call = _delegateCall(bri, LOCK, atom);
        _setPaused(true);
        _refused(notary, call, _err(DfabiCoreHook.SeriesPaused.selector));
        _setPaused(false);
        _setFrozen(bri, true);
        _refused(notary, call, _err(DfabiCoreHook.WalletFrozen.selector));
        _setFrozen(bri, false);
        vm.warp(lease.validUntil());
        _refused(notary, call, _err(LeaseGuard.LeaseLapsed.selector));
    }

    /// Nothing holds a bank's own units back: not policy, not the status, not the lease.
    function test_aLockAlwaysReturnsToItsOwner() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _setPaused(true);
        _setFrozen(bri, true);
        _setEligible(bri, false);
        vm.warp(lease.validUntil());
        _refused(notary, _backCall(bri, LOCK, mandiri, DENOMINATION), _err(CoreHook.Unsupported.selector));
        _transition(notary, _backCall(bri, LOCK, bri, DENOMINATION));
        assertEq(hook.purposeOf(LOCK), 0);
        _transition(notary, _delegateCall(bri, LOCK, bri));
        _transition(notary, _settledCall(LOCK, _to(bri, DENOMINATION)));
        assertEq(hook.balanceOf(bri), HELD);
    }

    function test_aDelegatedLegIsWatchedByTheBarrierUntilItsCallback() public {
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _onNoto(LOCK, false);
        bytes memory call = _transferCall(bri, mandiri, DENOMINATION);
        _refused(notary, call, abi.encodeWithSelector(LeaseGuard.UnprocessedUnlock.selector, LOCK));
        _transition(notary, _settledCall(LOCK, _to(mandiri, DENOMINATION)));
        _transition(notary, call);
    }

    function test_theLeaseCheckRunsBeforeTheNotoCall() public {
        bytes32[] memory none;
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(address(lease), abi.encodeCall(LeaseGuard.check, (noto, none)));
        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, _prepared(NOTO_TRANSFER).encodedCall);
        _transition(notary, _transferCall(bri, mandiri, DENOMINATION));
    }

    function test_onlyTheNotarysCallForTheBoundNotoPasses() public {
        _refused(bri, _transferCall(bri, mandiri, DENOMINATION), _err(KeyRing.Unauthorized.selector));
        _refused(bri, _settledCall(LOCK, _nobody()), _err(KeyRing.Unauthorized.selector));
        INotoHooks.PreparedTransaction memory rogue =
            INotoHooks.PreparedTransaction(makeAddr("second noto"), abi.encodePacked(NOTO_TRANSFER));
        _refused(
            notary,
            abi.encodeCall(DfabiCoreHook.onTransfer, (bri, bri, mandiri, DENOMINATION, "", rogue)),
            _err(CoreHook.WrongNoto.selector)
        );
        _refused(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onTransfer, (bri, bri, mandiri, DENOMINATION, "", _prepared(NOTO_CREATE_LOCK))
            ),
            _err(CoreHook.WrongNotoCall.selector)
        );
    }

    // ---- Containers ----

    function _held(address wallet) internal view returns (uint256) {
        return hook.balanceOf(wallet) + hook.lockedBalanceOf(wallet) + hook.containerOf(wallet, BLOCKED)
            + hook.containerOf(wallet, RESTRICTED) + hook.containerOf(wallet, HOLD_TO_MATURITY)
            + hook.containerOf(wallet, CORPORATE_ACTION);
    }

    function test_everyUnitIsInOneContainerAndOnlyAvailableOnesMove() public {
        bytes32[3] memory containers = [BLOCKED, RESTRICTED, HOLD_TO_MATURITY];
        for (uint256 i; i < 3; i++) {
            _moveUnits(bri, AVAILABLE, containers[i], 3 * DENOMINATION);
            assertEq(hook.containerOf(bri, containers[i]), 3 * DENOMINATION);
            assertEq(_held(bri), HELD);
        }
        _refusedMovements2();
        _moveUnits(bri, BLOCKED, AVAILABLE, 2 * DENOMINATION);
        assertEq(hook.containerOf(bri, BLOCKED), DENOMINATION);
        assertEq(_held(bri), HELD);
        assertEq(hook.holdingOf(bri), HELD);
        _transition(notary, _transferCall(bri, mandiri, 3 * DENOMINATION));
        assertEq(hook.totalSupply(), HELD);
    }

    function _refusedMovements2() internal {
        bytes memory short = _err(DfabiCoreHook.InsufficientBalance.selector);
        _refused(notary, _transferCall(bri, mandiri, 2 * DENOMINATION), short);
        _refused(notary, _lockCall(LOCK, bri, mandiri, 2 * DENOMINATION, LOCK_DVP), short);
    }

    function _moveRefused(address caller, bytes32 from, bytes32 to, uint256 amount, bytes memory err) internal {
        uint256 version = _next();
        vm.prank(caller);
        vm.expectRevert(err);
        hook.moveUnits(version, INSTRUCTION, bri, from, to, amount);
    }

    function test_biMovesUnitsOnlyBetweenTheContainersItMayUse() public {
        bytes memory forbidden = _err(DfabiCoreHook.ForbiddenContainer.selector);
        _moveRefused(policyAdmin, AVAILABLE, CORPORATE_ACTION, DENOMINATION, forbidden);
        _moveRefused(policyAdmin, CORPORATE_ACTION, AVAILABLE, DENOMINATION, forbidden);
        _moveRefused(policyAdmin, AVAILABLE, AVAILABLE, DENOMINATION, forbidden);
        forbidden = _err(CashflowModule.ForbiddenContainers.selector);
        _moveRefused(policyAdmin, AVAILABLE, "RESELLING", DENOMINATION, forbidden);
        _moveRefused(policyAdmin, BLOCKED, RESTRICTED, DENOMINATION, forbidden);
        _moveRefused(minter, AVAILABLE, BLOCKED, DENOMINATION, _err(KeyRing.Unauthorized.selector));
        _moveRefused(policyAdmin, AVAILABLE, BLOCKED, 1, _err(DfabiCoreHook.NotDenominationMultiple.selector));
        _moveRefused(
            policyAdmin, AVAILABLE, BLOCKED, HELD + DENOMINATION, _err(DfabiCoreHook.InsufficientBalance.selector)
        );
        vm.expectRevert(KeyRing.Unauthorized.selector);
        vm.prank(policyAdmin);
        hook.setAside(bri, AVAILABLE, DENOMINATION);
    }

    // ---- Mirror correction ----

    function _adjust(address a, int256 x, address b, int256 y)
        internal
        pure
        returns (TransferLocks.Adjustment[] memory l)
    {
        l = new TransferLocks.Adjustment[](2);
        (l[0], l[1]) = (TransferLocks.Adjustment(a, x), TransferLocks.Adjustment(b, y));
    }

    function test_correctionDropsALockNotoSettledWithoutItsCallback() public {
        int256 one = int256(1_000_000 * 10_000);
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        _onNoto(LOCK, true);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _onNoto(LOCK, false);
        bytes32[] memory locks = new bytes32[](1);
        locks[0] = LOCK;
        bytes memory call = abi.encodeCall(CoreHook.correctMirror, (locks, _adjust(mandiri, one, bri, 0), INSTRUCTION));
        _refused(policyAdmin, call, _err(KeyRing.Unauthorized.selector));
        _transition(recovery, call);
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.totalSupply(), HELD);
        assertEq(hook.purposeOf(LOCK), 0);
    }

    function test_correctionOfBalancesAloneNeedsTheSeriesStopped() public {
        int256 one = int256(1_000_000 * 10_000);
        bytes memory call =
            abi.encodeCall(CoreHook.correctMirror, (new bytes32[](0), _adjust(mandiri, one, bri, -one), INSTRUCTION));
        _refused(recovery, call, _err(CoreHook.NotInReconciliationOrPause.selector));
        _setPaused(true);
        _transition(recovery, call);
        assertEq(hook.balanceOf(mandiri), DENOMINATION);
        assertEq(hook.totalSupply(), HELD);
    }

    // ---- Policy ----

    function test_policyChangesAreVersionedAndAudited() public {
        uint256 version = hook.policyVersion();
        vm.startPrank(policyAdmin);
        vm.expectRevert(DfabiCoreHook.StalePolicyVersion.selector);
        hook.setPaused(version, INSTRUCTION, true);
        vm.expectRevert(DfabiCoreHook.StalePolicyVersion.selector);
        hook.setPaused(version + 2, INSTRUCTION, true);
        vm.expectRevert(DfabiCoreHook.AlreadyInitialized.selector);
        hook.initializePolicy(1);
        vm.expectEmit(address(hook));
        emit DfabiCoreHook.PolicyChanged(
            version + 1, abi.encodeCall(DfabiCoreHook.setPaused, (version + 1, INSTRUCTION, true))
        );
        hook.setPaused(version + 1, INSTRUCTION, true);
        vm.stopPrank();
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.setPaused(version + 2, INSTRUCTION, false);
    }
}

/// A later module: it also allows a lock for collateral, and brings nothing else along.
contract LaterSeriesModule is HookModule, ISeriesModule {
    address public immutable treasury;

    constructor(DfabiCoreHook core, address treasury_) HookModule(core, core.MODULE()) {
        treasury = treasury_;
    }

    function takeOver(address previous) external view override(HookModule, IHookModule) onlyHook {
        if (previous == address(0)) revert Unsupported();
    }

    function checkMovement(bytes32, address, uint256, INotoHooks.UnlockRecipient[] calldata, bytes calldata)
        external
        pure {}

    function checkContainers(bytes32, bytes32) external pure {}
    function reserveIssue(bytes32, uint256) external {}
    function settleIssue(bytes32, uint256, bool) external {}
    function redeem(bytes32, address, uint256) external returns (Payoff memory) {}
}

/// The module of a Series is replaced by two keys from a set time on, while the units and their locks stay where they are.
contract DfabiModuleReplacementTest is DfabiCoreHookBase {
    function test_aLaterModuleAllowsANewPurposeWithTheSameTokenAndLocks() public {
        _deployTradable();
        _issue("award 1", bri, briRd, 10 * DENOMINATION);
        _transition(notary, _lockCall(LOCK, bri, mandiri, DENOMINATION, LOCK_DVP));
        bytes memory collateral = _lockCall("collateral", bri, mandiri, DENOMINATION, "REPO_COLLATERAL");
        _refused(notary, collateral, _err(CashflowModule.UnknownPurpose.selector));

        bytes32 slot = hook.MODULE();
        address later = address(new LaterSeriesModule(hook, treasury));
        vm.prank(policyAdmin);
        hook.proposeModule(slot, later, NOW, INSTRUCTION);
        bytes memory replace = abi.encodeCall(CoreHook.replaceModule, (slot));
        _refused(policyAdmin, replace, _err(CoreHook.InvalidModule.selector));
        vm.prank(approver);
        hook.confirmModule(slot, later, NOW);
        _transition(policyAdmin, replace);

        _transition(notary, collateral);
        assertEq(hook.lockedBalanceOf(bri), 2 * DENOMINATION);
        assertEq(hook.totalSupply(), 10 * DENOMINATION);
        vm.prank(policyAdmin);
        vm.expectRevert(HookModule.NotInstalled.selector);
        module.approveTranche("T2", CAP, INSTRUCTION);
    }
}
