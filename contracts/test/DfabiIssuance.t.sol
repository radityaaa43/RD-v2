// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {AwardPayments} from "../src/AwardPayments.sol";
import {CashflowModule} from "../src/CashflowModule.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {MandateGuard} from "../src/MandateGuard.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {DfabiCoreHookBase} from "./DfabiCoreHookBase.sol";
import {LockLedger} from "./RestrictedAtomBase.sol";

/// Issuance: units come into being only for an Award that two officers approved, and only in the atom that pays for it.
contract DfabiIssuanceTest is DfabiCoreHookBase {
    bytes32 constant AWARD = "award 1";
    bytes32 constant OTHER_AWARD = "award 2";
    bytes32 constant RD_LOCK = "rd lock";
    uint256 constant NOMINAL = 10 * DENOMINATION;
    DfabiCoreHook.AwardTerms terms;

    function setUp() public override {
        super.setUp();
        _deployTradable();
        terms = _terms(bri, briRd, NOMINAL);
    }

    function _state(bytes32 id) internal view returns (uint8) {
        return uint8(hook.award(id).state);
    }

    function _badState(DfabiCoreHook.AwardState state) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(DfabiCoreHook.InvalidAwardState.selector, state);
    }

    function _locked() internal {
        _approvedAward(AWARD, terms);
        _transition(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL));
        _onNoto(LOCK, true);
    }

    function _paidAtom(uint256 cash, address payer, address payee, bytes32 id) internal returns (address atom) {
        atom = _atom(SettlementDeadlineGuard.Kind.PRIMARY, RD_LOCK, DEADLINE);
        _pay(atom, RD_LOCK, payer, payee, cash, id);
    }

    function _expireCall(bytes32 lockId) internal pure returns (bytes memory) {
        return abi.encodeCall(
            DfabiCoreHook.expireAward, (lockId, abi.encodeCall(ILockableCapability.cancelLock, (lockId, "", "")))
        );
    }

    function test_unitsComeIntoBeingAsTheAtomPaysForThem() public {
        _locked();
        assertEq(hook.totalSupply(), 0);
        assertEq(hook.lockedBalanceOf(minter), 0); // what is not issued belongs to nobody
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        assertEq(hook.delegatedLocks().length, 1);
        _transition(notary, _settledCall(LOCK, _to(bri, NOMINAL)));
        assertEq(hook.totalSupply(), NOMINAL);
        assertEq(hook.balanceOf(bri), NOMINAL);
        assertEq(hook.delegatedLocks().length, 0);
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.ISSUED));
        assertEq(module.tranche(TRANCHE).issued, NOMINAL);
        _refused(notary, _mintLockCall("again", AWARD, bri, NOMINAL), _badState(DfabiCoreHook.AwardState.ISSUED));
    }

    function test_aSeriesDoesNotRetireWhileAnIssueIsNotYetMirrored() public {
        _locked();
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        _onNoto(LOCK, false); // the atom has run: the units exist on Noto, and the hook does not know yet
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        _setStatus(AssetRegistry.Status.MATURED);
        vm.startPrank(registrar);
        registry.setStatus(SERIES, AssetRegistry.Status.TRADING_CLOSED);
        registry.setStatus(SERIES, AssetRegistry.Status.MATURED);
        vm.stopPrank();
        assertEq(hook.totalSupply(), 0);
        _refused(
            policyAdmin,
            abi.encodeCall(hook.setStatus, (AssetRegistry.Status.RETIRED, INSTRUCTION)),
            _err(DfabiCoreHook.SupplyOutstanding.selector)
        );
    }

    function test_nothingIsMintedDirectly() public {
        vm.prank(notary);
        vm.expectRevert(CoreHook.Unsupported.selector);
        hook.onMint(minter, bri, NOMINAL, abi.encode(AWARD), _prepared(NOTO_CREATE_LOCK));
    }

    function test_anAwardNeedsTwoOfficersAndTheMinterIsNeither() public {
        address[4] memory others = [minter, approver, servicer, deployer];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.proposeAward(AWARD, terms, INSTRUCTION);
        }
        vm.prank(policyAdmin);
        hook.proposeAward(AWARD, terms, INSTRUCTION);
        _refused(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL), _badState(DfabiCoreHook.AwardState.PROPOSED));
        others = [minter, policyAdmin, servicer, deployer];
        bytes32 hash = keccak256(abi.encode(terms));
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.approveAward(AWARD, hash, INSTRUCTION);
            vm.prank(others[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.rejectAward(AWARD, INSTRUCTION);
        }
    }

    function test_theSecondOfficerApprovesExactlyTheTermsItSaw() public {
        vm.prank(policyAdmin);
        hook.proposeAward(AWARD, terms, INSTRUCTION);
        vm.prank(approver);
        vm.expectRevert(DfabiCoreHook.InvalidAward.selector);
        hook.approveAward(AWARD, "other terms", INSTRUCTION);
        // A wrong one is refused and recorded again; one that is approved no longer is.
        vm.prank(approver);
        hook.rejectAward(AWARD, INSTRUCTION);
        terms.cash += 100;
        _approvedAward(AWARD, terms);
        vm.prank(approver);
        vm.expectRevert(_badState(DfabiCoreHook.AwardState.APPROVED));
        hook.rejectAward(AWARD, INSTRUCTION);
        vm.prank(policyAdmin);
        vm.expectRevert(_badState(DfabiCoreHook.AwardState.APPROVED));
        hook.proposeAward(AWARD, terms, INSTRUCTION);
    }

    function _invalid(DfabiCoreHook.AwardTerms memory t, bytes32 id, bytes4 err) internal {
        vm.prank(policyAdmin);
        vm.expectRevert(err);
        hook.proposeAward(id, t, INSTRUCTION);
    }

    function test_anAwardIsComplete() public {
        bytes4 invalid = DfabiCoreHook.InvalidAward.selector;
        _invalid(terms, 0, invalid);
        DfabiCoreHook.AwardTerms memory t = terms;
        t.cash = 0;
        _invalid(t, AWARD, invalid);
        t = terms;
        t.winner = address(0);
        _invalid(t, AWARD, invalid);
        t.winner = servicer; // a Signing Identity never holds a unit
        _invalid(t, AWARD, invalid);
        t = terms;
        t.payer = address(0);
        _invalid(t, AWARD, invalid);
        t = terms;
        t.salt = 0;
        _invalid(t, AWARD, invalid);
        t = terms;
        t.deadline = 0;
        _invalid(t, AWARD, invalid);
        t = terms;
        t.nominal += 1;
        _invalid(t, AWARD, DfabiCoreHook.NotDenominationMultiple.selector);
    }

    function test_theMintLockIsExactlyTheAward() public {
        _approvedAward(AWARD, terms);
        bytes memory notAsAwarded = _err(DfabiCoreHook.NotAsAwarded.selector);
        _refused(notary, _mintLockCall(LOCK, AWARD, mandiri, NOMINAL), notAsAwarded);
        _refused(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL - DENOMINATION), notAsAwarded);
        INotoHooks.UnlockRecipient[] memory two = new INotoHooks.UnlockRecipient[](2);
        (two[0], two[1]) = (_to(bri, NOMINAL)[0], _to(mandiri, NOMINAL)[0]);
        _refused(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onCreateMintLock, (minter, LOCK, two, abi.encode(AWARD), _prepared(NOTO_CREATE_LOCK))
            ),
            notAsAwarded
        );
        _refused(
            notary,
            abi.encodeCall(
                DfabiCoreHook.onCreateMintLock,
                (policyAdmin, LOCK, _to(bri, NOMINAL), abi.encode(AWARD), _prepared(NOTO_CREATE_LOCK))
            ),
            _err(KeyRing.Unauthorized.selector)
        );
        _refused(notary, _mintLockCall(LOCK, "unknown", bri, NOMINAL), _badState(DfabiCoreHook.AwardState.NONE));
        _transition(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL));
        _refused(notary, _mintLockCall("second", AWARD, bri, NOMINAL), _badState(DfabiCoreHook.AwardState.LOCKED));
    }

    function test_aTrancheNeverIssuesMoreThanItsCapCountingOpenMintLocks() public {
        _locked();
        DfabiCoreHook.AwardTerms memory rest = _terms(mandiri, mandiriRd, CAP - NOMINAL + DENOMINATION);
        _approvedAward(OTHER_AWARD, rest);
        bytes memory tooMuch = _mintLockCall("second", OTHER_AWARD, mandiri, rest.nominal);
        _refused(notary, tooMuch, _err(CashflowModule.CapExceeded.selector));
        // The first one expires, so its room is free again.
        vm.warp(DEADLINE);
        _transition(minter, _expireCall(LOCK));
        assertEq(module.tranche(TRANCHE).used, 0);
    }

    function test_anUnknownTrancheIssuesNothing() public {
        terms.trancheReference = "unknown";
        _approvedAward(AWARD, terms);
        _refused(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL), _err(CashflowModule.InvalidTranche.selector));
    }

    function test_aSecondTrancheReopensTheSeries() public {
        _issue(AWARD, bri, briRd, CAP);
        vm.prank(policyAdmin);
        module.approveTranche("T2", NOMINAL, INSTRUCTION);
        DfabiCoreHook.AwardTerms memory t = _terms(mandiri, mandiriRd, NOMINAL);
        t.trancheReference = "T2";
        _approvedAward(OTHER_AWARD, t);
        _transition(notary, _mintLockCall(LOCK, OTHER_AWARD, mandiri, NOMINAL));
        assertEq(module.tranche("T2").used, NOMINAL);
    }

    function test_theMintLockGoesOnlyToTheAtomThatPaysThisAward() public {
        _locked();
        bytes memory notPaid = _err(AwardPayments.NotPaid.selector);
        address unpaid = _atom(SettlementDeadlineGuard.Kind.PRIMARY, RD_LOCK, DEADLINE);
        _refused(notary, _delegateCall(minter, LOCK, unpaid), notPaid);
        address wallet = makeAddr("wallet");
        _refused(
            notary,
            _delegateCall(minter, LOCK, wallet),
            abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, wallet)
        );
        // Not to the minter itself, which could spend it without payment.
        _refused(notary, _delegateCall(minter, LOCK, minter), _err(TransferLocks.NotRecovery.selector));

        uint256 snapshot = vm.snapshotState();
        address[4] memory payers = [briRd, mandiriRd, briRd, briRd];
        address[4] memory payees = [treasury, treasury, briRd, treasury];
        uint256[4] memory amounts = [terms.cash - 100, terms.cash, terms.cash, terms.cash];
        bytes32[4] memory ids = [AWARD, AWARD, AWARD, OTHER_AWARD];
        for (uint256 i; i < 4; i++) {
            address wrong = _paidAtom(amounts[i], payers[i], payees[i], ids[i]);
            _refused(notary, _delegateCall(minter, LOCK, wrong), notPaid);
            vm.revertToState(snapshot);
        }
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
    }

    function test_nothingIsLockedOrHandedOverFromTheDeadline() public {
        _approvedAward(AWARD, terms);
        _approvedAward(OTHER_AWARD, terms);
        _transition(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL));
        _onNoto(LOCK, true);
        address atom = _paidAtom(terms.cash, briRd, treasury, AWARD);
        vm.warp(DEADLINE);
        bytes memory passed = _err(SettlementDeadlineGuard.DeadlinePassed.selector);
        _refused(notary, _mintLockCall("second", OTHER_AWARD, bri, NOMINAL), passed);
        _refused(notary, _delegateCall(minter, LOCK, atom), passed);
    }

    function test_afterTheDeadlineOneKeyEndsAnUnpaidAwardAndNotBefore() public {
        _locked();
        _refused(minter, _expireCall(LOCK), _err(MandateGuard.NotYetValid.selector));
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.LOCKED));
        vm.warp(DEADLINE);
        _refused(approver, _expireCall(LOCK), _err(KeyRing.Unauthorized.selector));
        // Only the cancellation of this very lock is passed on to Noto.
        bytes memory other = abi.encodeCall(
            DfabiCoreHook.expireAward, (LOCK, abi.encodeCall(ILockableCapability.cancelLock, ("other", "", "")))
        );
        _refused(minter, other, _err(CoreHook.WrongNotoCall.selector));
        other = abi.encodeCall(
            DfabiCoreHook.expireAward, (LOCK, abi.encodeCall(ILockableCapability.spendLock, (LOCK, "", "")))
        );
        _refused(minter, other, _err(CoreHook.WrongNotoCall.selector));

        vm.expectEmit(address(hook));
        emit IPenteExternalCall.PenteExternalCall(noto, abi.encodeCall(ILockableCapability.cancelLock, (LOCK, "", "")));
        _transition(minter, _expireCall(LOCK));
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.DEAD));
        assertEq(hook.totalSupply(), 0);
        _refused(notary, _mintLockCall("second", AWARD, bri, NOMINAL), _badState(DfabiCoreHook.AwardState.DEAD));
        _refused(minter, _expireCall(LOCK), _err(CoreHook.InvalidDelegate.selector));
    }

    function test_aLockInAnAtomIsNotBisToCancel() public {
        _locked();
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        vm.warp(DEADLINE);
        _refused(minter, _expireCall(LOCK), _err(CoreHook.InvalidDelegate.selector));
    }

    function test_aCancelledAtomLeavesTheAwardToBeTriedAgain() public {
        _locked();
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        _transition(notary, _settledCall(LOCK, _nobody()));
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.APPROVED));
        assertEq(hook.totalSupply(), 0);
        assertEq(hook.balanceOf(bri), 0);
        assertEq(module.tranche(TRANCHE).used, 0);
        assertEq(hook.delegatedLocks().length, 0);
        _transition(notary, _mintLockCall("second", AWARD, bri, NOMINAL));
    }

    /// Prepared back to the minter, the lock would issue units nobody paid for.
    function test_theMinterNeverTakesAMintLockBack() public {
        _locked();
        _refused(notary, _backCall(minter, LOCK, minter, NOMINAL), _err(CoreHook.Unsupported.selector));
        _refused(notary, _delegateCall(minter, LOCK, minter), _err(TransferLocks.NotRecovery.selector));
    }

    /// The atom of one bank, run or cancelled on Besu before BI hears of it, holds up no other bank's Award.
    function test_oneBanksAtomStopsNoOtherAward() public {
        _locked();
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        _onNoto(LOCK, false);
        _issue(OTHER_AWARD, mandiri, mandiriRd, NOMINAL);
        assertEq(hook.balanceOf(mandiri), NOMINAL);
    }

    function test_onlyThePreparedIssueIsAccepted() public {
        _locked();
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        bytes memory unexpected = _err(TransferLocks.UnexpectedUnlock.selector);
        _refused(notary, _settledCall(LOCK, _to(mandiri, NOMINAL)), unexpected);
        _refused(notary, _settledCall(LOCK, _to(bri, NOMINAL + DENOMINATION)), unexpected);
    }

    /// The atom shares the Award's deadline: complete but late, it issues nothing, and the bank's RD is free again.
    function test_aCompleteAtomIsRefusedFromTheDeadlineAndGivesTheRdBack() public {
        _locked();
        address atom = _paidAtom(terms.cash, briRd, treasury, AWARD);
        _transition(notary, _delegateCall(minter, LOCK, atom));
        vm.warp(DEADLINE);
        vm.prank(makeAddr("bi.atom.0"));
        (bool ok, bytes memory ret) = atom.call(abi.encodeWithSignature("execute()"));
        assertFalse(ok);
        assertEq(ret, _err(SettlementDeadlineGuard.DeadlinePassed.selector));
        assertFalse(rdNoto.spent(RD_LOCK));
        vm.prank(atom);
        rdNoto.cancelLock(RD_LOCK, "", ""); // what the atom's cancellation does
        _transition(notary, _settledCall(LOCK, _nobody()));
        assertEq(hook.totalSupply(), 0);
    }

    function test_issuanceStopsWithTheSeriesTheWalletAndTheLease() public {
        _approvedAward(AWARD, terms);
        bytes memory call = _mintLockCall(LOCK, AWARD, bri, NOMINAL);
        _setPaused(true);
        _refused(notary, call, _err(DfabiCoreHook.SeriesPaused.selector));
        _setPaused(false);
        _setFrozen(bri, true);
        _refused(notary, call, _err(DfabiCoreHook.WalletFrozen.selector));
        _setFrozen(bri, false);
        _setEligible(bri, false);
        _refused(notary, call, _err(DfabiCoreHook.NotEligible.selector));
        _setEligible(bri, true);
        // The market is for trading; an Award settles without it.
        _policy(abi.encodeCall(DfabiCoreHook.setMarketOpen, (_next(), INSTRUCTION, false)));
        _transition(notary, call);
        address atom = _paidAtom(terms.cash, briRd, treasury, AWARD);
        _setPaused(true);
        _refused(notary, _delegateCall(minter, LOCK, atom), _err(DfabiCoreHook.SeriesPaused.selector));
        _setPaused(false);
        vm.warp(lease.validUntil());
        _refused(notary, _delegateCall(minter, LOCK, atom), _err(LeaseGuard.LeaseLapsed.selector));
    }

    function test_anApprovedAwardIsNotIssuedOnceTradingCloses() public {
        _approvedAward(AWARD, terms);
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        _refused(notary, _mintLockCall(LOCK, AWARD, bri, NOMINAL), _err(DfabiCoreHook.StatusForbids.selector));
    }

    function test_aTrancheIsApprovedOnceByPolicyInDenominations() public {
        vm.expectRevert(CashflowModule.InvalidTranche.selector);
        vm.prank(policyAdmin);
        module.approveTranche(TRANCHE, CAP, INSTRUCTION);
        vm.expectRevert(CashflowModule.InvalidTranche.selector);
        vm.prank(policyAdmin);
        module.approveTranche("T2", DENOMINATION + 1, INSTRUCTION);
        vm.expectRevert(CashflowModule.InvalidTranche.selector);
        vm.prank(policyAdmin);
        module.approveTranche("T2", 0, INSTRUCTION);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        vm.prank(minter);
        module.approveTranche("T2", CAP, INSTRUCTION);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        module.reserveIssue(TRANCHE, NOMINAL);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        module.settleIssue(TRANCHE, NOMINAL, true);
    }

    // ---- A callback that failed, corrected against what BI read from Noto ----

    function _adjust(address wallet, uint256 amount) internal pure returns (TransferLocks.Adjustment[] memory a) {
        a = new TransferLocks.Adjustment[](amount == 0 ? 0 : 1);
        // casting to int256 is safe because the test's amounts are small
        // forge-lint: disable-next-line(unsafe-typecast)
        if (amount != 0) a[0] = TransferLocks.Adjustment(wallet, int256(amount));
    }

    function _correctCall(TransferLocks.Adjustment[] memory a) internal pure returns (bytes memory) {
        bytes32[] memory locks = new bytes32[](1);
        locks[0] = LOCK;
        return abi.encodeCall(CoreHook.correctMirror, (locks, a, INSTRUCTION));
    }

    function test_correctionIssuesWhatNotoIssuedAndFreesWhatItDidNot() public {
        _locked();
        _refused(recovery, _correctCall(_adjust(bri, 0)), _err(TransferLocks.NotDelegated.selector));
        _transition(notary, _delegateCall(minter, LOCK, _paidAtom(terms.cash, briRd, treasury, AWARD)));
        _refused(
            recovery,
            _correctCall(_adjust(bri, NOMINAL)),
            abi.encodeWithSelector(LeaseGuard.LockStillActive.selector, LOCK)
        );
        _onNoto(LOCK, false);
        uint256 snapshot = vm.snapshotState();
        _transition(recovery, _correctCall(_adjust(bri, NOMINAL)));
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.ISSUED));
        assertEq(hook.totalSupply(), NOMINAL);
        assertEq(hook.balanceOf(bri), NOMINAL);
        vm.revertToState(snapshot);
        _transition(recovery, _correctCall(_adjust(bri, 0)));
        assertEq(_state(AWARD), uint8(DfabiCoreHook.AwardState.APPROVED));
        assertEq(hook.totalSupply(), 0);
        assertEq(module.tranche(TRANCHE).used, 0);
    }
}
