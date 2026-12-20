// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {KeyRing} from "../src/KeyRing.sol";
import {MandateGuard} from "../src/MandateGuard.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {PUAB_DISBURSE, TRANSFER} from "../src/RdKinds.sol";
import {HookModule} from "../src/HookModule.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// BI debits a bank only as the bank signed, in the agreed order, once, and within its period.
contract RdObligationTest is RdCoreHookBase {
    uint256 constant AMOUNT = 1_000_000 * RP;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _fund(bri, AMOUNT);
        _advance();
    }

    /// Besu confirms the time it is now.
    function _advance() internal {
        _transitionOn(address(obligations), operator, abi.encodeCall(RdObligation.advance, (_now())));
    }

    function _now() internal view returns (uint64) {
        return uint64(block.timestamp);
    }

    function _reorder(bytes32 id, bool urgent, uint8 priority, uint256 number) internal {
        bytes memory signature = _sign(obligations.orderDigest(id, urgent, priority, number), briKey);
        vm.prank(operator);
        obligations.reorder(id, urgent, priority, signature, INSTRUCTION);
    }

    function _reject(uint64 time, bytes32[] memory ids) internal {
        _transitionOn(address(obligations), operator, abi.encodeCall(RdObligation.reject, (time, ids, INSTRUCTION)));
    }

    function _rejectRefused(uint64 time, bytes32[] memory ids, bytes4 err) internal {
        vm.expectRevert(err);
        this.transitionThroughPente(
            address(obligations), operator, abi.encodeCall(RdObligation.reject, (time, ids, INSTRUCTION))
        );
    }

    /// A transfer the bank sends itself, as of an entry of this order.
    function _direct(bool urgent, uint8 priority) internal view returns (bytes memory) {
        return _transferCall(
            bri, bri, mandiri, SEN, abi.encode(keccak256("commitment"), (urgent ? 0 : 256) + uint256(priority))
        );
    }

    function _terms(uint256 amount, bytes32 nonce) internal view returns (RdObligation.Terms memory) {
        return RdObligation.Terms({
            kind: TRANSFER,
            urgent: false,
            priority: 5,
            payer: bri,
            payee: mandiri,
            amount: amount,
            notBefore: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 300),
            purposeCode: "CASH",
            contractRef: "deal 1",
            nonce: nonce
        });
    }

    function _sign(bytes32 digest, uint256 key) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _submit(RdObligation.Terms memory t) internal returns (bytes32 id) {
        id = obligations.idOf(t);
        bytes memory signature = _sign(id, briKey);
        vm.prank(operator);
        obligations.submit(t, signature);
    }

    function _submitRefused(RdObligation.Terms memory t, bytes4 err) internal {
        bytes memory signature = _sign(obligations.idOf(t), briKey);
        vm.prank(operator);
        vm.expectRevert(err);
        obligations.submit(t, signature);
    }

    function _debit(bytes32 id, address to, uint256 amount) internal view returns (bytes memory) {
        return _transferCall(operator, bri, to, amount, abi.encode(id));
    }

    function _assertState(bytes32 id, RdObligation.State state) internal view {
        assertEq(uint8(obligations.obligation(id).state), uint8(state));
    }

    /// The typed data a bank's wallet signs: the RD token is the verifying contract, so a later module honours it.
    function test_theIdIsTheTypedDataTheBankSigns() public view {
        RdObligation.Terms memory t = _terms(SEN, "n");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RD-v2"),
                keccak256("1"),
                chainId,
                noto
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "RdDebit(bytes32 kind,bool urgent,uint8 priority,address payer,address payee,uint256 amount,uint64 notBefore,uint64 expiry,bytes4 purposeCode,bytes32 contractRef,bytes32 nonce)"
                ),
                t.kind,
                t.urgent,
                t.priority,
                t.payer,
                t.payee,
                t.amount,
                t.notBefore,
                t.expiry,
                t.purposeCode,
                t.contractRef,
                t.nonce
            )
        );
        assertEq(obligations.idOf(t), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_theOperatorPaysAnAgreedEntryOnce() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        _assertState(id, RdObligation.State.WAITING);
        bytes memory debit = _debit(id, mandiri, SEN);
        _transition(notary, debit);
        assertEq(hook.balanceOf(mandiri), SEN);
        assertTrue(mandates.used(group, id));
        _assertState(id, RdObligation.State.SETTLED);
        _refused(notary, debit, _err(RdObligation.NotWaiting.selector));
        _submitRefused(_terms(SEN, "n"), RdObligation.AlreadySubmitted.selector);
    }

    function test_theOperatorChangesNeitherPayeeNorAmountNorUsesAnotherKey() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        _refused(notary, _debit(id, bca, SEN), _err(RdObligation.NotAsAgreed.selector));
        _refused(notary, _debit(id, mandiri, 2 * SEN), _err(RdObligation.NotAsAgreed.selector));
        _fund(bca, SEN);
        bytes memory fromAnother = _transferCall(operator, bca, mandiri, SEN, abi.encode(id));
        _refused(notary, fromAnother, _err(RdObligation.NotWaiting.selector));
        _refused(notary, _debit("unknown", mandiri, SEN), _err(RdObligation.NotWaiting.selector));
        _refused(notary, _transferCall(minter, bri, mandiri, SEN, abi.encode(id)), _err(KeyRing.Unauthorized.selector));
        _assertState(id, RdObligation.State.WAITING);
    }

    /// The bank's RD is not BI's to burn, whatever entry waits.
    function test_biBurnsNoBanksRd() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        _refused(notary, _burnCall(operator, bri, SEN, abi.encode(id)), _err(RdObligation.UnknownPurpose.selector));
    }

    function test_besuChecksThePeriod() public {
        RdObligation.Terms memory t = _terms(SEN, "n");
        t.notBefore = uint64(block.timestamp + 100);
        bytes32 id = _submit(t);
        bytes memory debit = _debit(id, mandiri, SEN);
        _refused(notary, debit, _err(MandateGuard.NotYetValid.selector));
        vm.warp(t.expiry);
        _refused(notary, debit, _err(MandateGuard.Expired.selector));
        _assertState(id, RdObligation.State.WAITING); // the whole transition reverted
        vm.warp(t.expiry - 1);
        _transition(notary, debit);
    }

    function test_policyStillAppliesToADebitByBi() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        _setFrozen(bri, true);
        _refused(notary, _debit(id, mandiri, SEN), abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, bri));
    }

    /// Urgent first, then the lower priority number, then the earlier entry; BI cannot pass one over.
    function test_theOrderIsTheBanksAndBiCannotPassAnEntryOver() public {
        RdObligation.Terms memory t = _terms(SEN, "first");
        bytes32 first = _submit(t);
        (t.nonce, t.amount) = ("second", 2 * SEN);
        bytes32 second = _submit(t);
        (t.nonce, t.amount, t.priority) = ("preferred", 3 * SEN, 1);
        bytes32 preferred = _submit(t);
        (t.nonce, t.amount, t.priority, t.urgent) = ("urgent", 4 * SEN, 9, true);
        bytes32 urgent = _submit(t);

        bytes32[4] memory order = [urgent, preferred, first, second];
        uint256[4] memory amounts = [4 * SEN, 3 * SEN, SEN, 2 * SEN];
        for (uint256 i; i < 4; i++) {
            for (uint256 j = i + 1; j < 4; j++) {
                _refused(notary, _debit(order[j], mandiri, amounts[j]), _err(RdObligation.NotNext.selector));
            }
            assertEq(obligations.next(bri, _now()), order[i]);
            _transition(notary, _debit(order[i], mandiri, amounts[i]));
        }
        assertEq(obligations.next(bri, _now()), 0);
    }

    function test_anEntryNeedsTheBanksSignatureOverEveryTerm() public {
        RdObligation.Terms memory t = _terms(SEN, "n");
        bytes memory signature = _sign(obligations.idOf(t), briKey);
        vm.startPrank(operator);
        t.amount = 2 * SEN;
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.submit(t, signature);
        t = _terms(SEN, "n");
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.submit(t, abi.encodePacked(signature, uint8(0)));
        t.payer = address(0); // what a failed recovery returns
        vm.expectRevert(RdObligation.InvalidTerms.selector);
        obligations.submit(t, new bytes(65));
        vm.stopPrank();
    }

    function test_anEntryIsCompleteAndForAKnownPurpose() public {
        RdObligation.Terms memory t = _terms(0, "n");
        _submitRefused(t, RdObligation.InvalidTerms.selector);
        t = _terms(SEN, "n");
        t.payee = bri;
        _submitRefused(t, RdObligation.InvalidTerms.selector);
        t = _terms(SEN, "n");
        t.expiry = t.notBefore;
        _submitRefused(t, RdObligation.InvalidTerms.selector);
        t = _terms(SEN, "n");
        t.kind = PUAB_DISBURSE;
        _submitRefused(t, RdObligation.UnknownPurpose.selector);
        t = _terms(SEN, "n");
        t.payee = makeAddr("a Wallet BI never registered");
        _submitRefused(t, RdObligation.InvalidTerms.selector);
    }

    function test_onlyThePayerCancelsAndAnEndedEntryStaysEnded() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        bytes memory byOther = _sign(obligations.cancellationDigest(id), uint256(keccak256("another key")));
        bytes memory byPayer = _sign(obligations.cancellationDigest(id), briKey);
        vm.startPrank(operator);
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.cancel(id, byOther, INSTRUCTION);
        obligations.cancel(id, byPayer, INSTRUCTION);
        vm.expectRevert(RdObligation.NotWaiting.selector);
        obligations.cancel(id, byPayer, INSTRUCTION);
        vm.stopPrank();
        _assertState(id, RdObligation.State.CANCELLED);
        _refused(notary, _debit(id, mandiri, SEN), _err(RdObligation.NotWaiting.selector));
        _submitRefused(_terms(SEN, "n"), RdObligation.AlreadySubmitted.selector);
    }

    /// The operator ends no entry early: that would let another pass it.
    function test_anEntryIsRejectedOnlyOnceItsPeriodEnded() public {
        RdObligation.Terms memory t = _terms(SEN, "a");
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = _submit(t);
        (t.nonce, t.expiry) = ("b", t.expiry + 1);
        ids[1] = _submit(t);
        _rejectRefused(t.expiry, ids, MandateGuard.NotYetValid.selector);
        vm.warp(t.expiry - 1);
        _rejectRefused(_now(), ids, RdObligation.NotEnded.selector);
        vm.warp(t.expiry);
        _reject(_now(), ids);
        _assertState(ids[0], RdObligation.State.REJECTED);
        _assertState(ids[1], RdObligation.State.REJECTED);
        assertEq(obligations.waitingOf(bri).length, 0);
        _rejectRefused(_now(), ids, RdObligation.NotWaiting.selector);
    }

    // ---- What holds nothing up ----

    function test_anEntryThatHasNotStartedHoldsNothingUpUntilItStarts() public {
        RdObligation.Terms memory t = _terms(SEN, "later");
        (t.urgent, t.notBefore) = (true, _now() + 100);
        bytes32 later = _submit(t);
        bytes32[2] memory ids = [_submit(_terms(SEN, "one")), _submit(_terms(SEN, "two"))];
        assertEq(obligations.next(bri, _now()), ids[0]);
        assertEq(obligations.next(bri, t.notBefore), later);
        _transition(notary, _debit(ids[0], mandiri, SEN));

        // The operator does not say so: Besu refuses the moment it started, and then the module itself.
        vm.warp(t.notBefore);
        _refused(notary, _debit(ids[1], mandiri, SEN), _err(MandateGuard.Expired.selector));
        _advance();
        _refused(notary, _debit(ids[1], mandiri, SEN), _err(RdObligation.NotNext.selector));
        _transition(notary, _debit(later, mandiri, SEN));
        _transition(notary, _debit(ids[1], mandiri, SEN));
    }

    function test_anEntryThatEndedHoldsNothingUp() public {
        RdObligation.Terms memory t = _terms(SEN, "ended");
        (t.urgent, t.expiry) = (true, _now() + 100);
        _submit(t);
        bytes32 id = _submit(_terms(SEN, "one"));
        _refused(notary, _debit(id, mandiri, SEN), _err(RdObligation.NotNext.selector));
        vm.warp(t.expiry);
        assertEq(obligations.next(bri, _now()), id);
        _advance();
        _transition(notary, _debit(id, mandiri, SEN));
    }

    function test_theTimeIsBesusAndNeverGoesBack() public {
        vm.expectRevert(MandateGuard.NotYetValid.selector);
        this.transitionThroughPente(address(obligations), operator, abi.encodeCall(RdObligation.advance, (_now() + 1)));
        uint64 reached = obligations.reached();
        _transitionOn(address(obligations), operator, abi.encodeCall(RdObligation.advance, (reached - 1)));
        assertEq(obligations.reached(), reached);
    }

    // ---- The payer changes its own order ----

    function test_thePayerMovesItsEntryAndMakesOneUrgent() public {
        bytes32 first = _submit(_terms(SEN, "first"));
        bytes32 second = _submit(_terms(SEN, "second"));
        _reorder(second, false, 4, 1);
        assertEq(obligations.next(bri, _now()), second);
        _reorder(first, true, 200, 1);
        assertEq(obligations.next(bri, _now()), first);
        _transition(notary, _debit(first, mandiri, SEN));

        // Each signature counts once, and an urgent entry stays urgent.
        bytes memory used = _sign(obligations.orderDigest(second, false, 4, 1), briKey);
        bytes memory byOther = _sign(obligations.orderDigest(second, false, 3, 2), uint256(keccak256("another key")));
        vm.startPrank(operator);
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.reorder(second, false, 4, used, INSTRUCTION);
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.reorder(second, false, 3, byOther, INSTRUCTION);
        vm.expectRevert(RdObligation.NotWaiting.selector);
        obligations.reorder(first, true, 1, used, INSTRUCTION);
        vm.stopPrank();
        _reorder(second, true, 9, 2);
        bytes memory back = _sign(obligations.orderDigest(second, false, 1, 3), briKey);
        vm.prank(operator);
        vm.expectRevert(RdObligation.InvalidTerms.selector);
        obligations.reorder(second, false, 1, back, INSTRUCTION);
        // What was signed first is still the entry's id, and pays it.
        _transition(notary, _debit(second, mandiri, SEN));
    }

    // ---- A bank that pays by itself ----

    function test_aBankPaysByItselfOnlyWhatGoesBeforeAllItHasWaiting() public {
        _transition(notary, _direct(false, 255));
        _submit(_terms(SEN, "normal 5"));
        bytes memory err = _err(RdObligation.NotNext.selector);
        _refused(notary, _direct(false, 6), err);
        _refused(notary, _direct(false, 5), err); // it would be the later one
        _refused(notary, _transferCall(bri, bri, mandiri, SEN, abi.encode(keccak256("commitment"))), err);
        _transition(notary, _direct(false, 4));
        _transition(notary, _direct(true, 255));

        RdObligation.Terms memory t = _terms(SEN, "urgent 5");
        t.urgent = true;
        _submit(t);
        _refused(notary, _direct(false, 0), err);
        _refused(notary, _direct(true, 5), err);
        _transition(notary, _direct(true, 4));
    }

    /// Neither has a place in the queue.
    function test_redemptionAndDvpDoNotWaitForTheQueue() public {
        RdObligation.Terms memory t = _terms(AMOUNT, "all it has");
        t.urgent = true;
        _submit(t);
        _transition(notary, _burnLockCall("redemption", bri, SEN));
        _transition(notary, _lockCall(LOCK, bri, mandiri, SEN, _accepted(bri, mandiri, SEN)));
    }

    /// The entry keeps its place, and the contract decides: an operator that tries it earlier changes nothing.
    function test_aPayeeThatMayNotReceiveHoldsNobodyElseUp() public {
        _fund(mandiri, 5 * SEN);
        bytes32 first = _submit(_terms(3 * SEN, "to mandiri"));
        RdObligation.Terms memory t = _terms(SEN, "to bca");
        t.payee = bca;
        bytes32 behind = _submit(t);
        bytes memory pay = _transferCall(operator, bri, bca, SEN, abi.encode(behind));
        bytes memory direct = _transferCall(bri, bri, bca, SEN, "");

        _refused(notary, pay, _err(RdObligation.NotNext.selector));
        _setFrozen(mandiri, true);
        _passes(behind, direct);
        _setFrozen(mandiri, false);
        _setEligible(mandiri, false);
        _passes(behind, direct);
        _setEligible(mandiri, true);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 8 * SEN); // room for exactly the entry
        _refused(notary, direct, _err(RdObligation.NotNext.selector));
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 8 * SEN - 1);
        _passes(behind, direct);
        _transition(notary, pay);

        _setLimit(RdPolicy.LimitType.HOLDING, 0, 0);
        assertEq(obligations.next(bri, _now()), first);
        _refused(notary, direct, _err(RdObligation.NotNext.selector));
        _transition(notary, _debit(first, mandiri, 3 * SEN));
    }

    function _passes(bytes32 behind, bytes memory direct) internal {
        assertEq(obligations.next(bri, _now()), behind);
        // Its own entry to the other payee now goes first.
        _refused(notary, direct, _err(RdObligation.NotNext.selector));
        uint256 state = vm.snapshotState();
        _transition(notary, _transferCall(operator, bri, bca, SEN, abi.encode(behind)));
        _transition(notary, direct);
        vm.revertToState(state);
    }

    /// The queue repeats the policy's rules for a payee: should one of the two change, this fails.
    function test_theQueueAndThePolicyAgreeOnThePayee() public {
        _fund(mandiri, 2 * SEN);
        bytes32 id = _submit(_terms(SEN, "to mandiri"));
        RdObligation.Terms memory t = _terms(SEN, "to BI");
        t.payee = treasury;
        bytes32 toBi = _submit(t);

        _agree(id, mandiri, true);
        _setFrozen(mandiri, true);
        _agree(id, mandiri, false);
        _setFrozen(mandiri, false);
        _setEligible(mandiri, false);
        _agree(id, mandiri, false);
        _setEligible(mandiri, true);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 3 * SEN); // what it holds then, exactly
        _agree(id, mandiri, true);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 3 * SEN - 1);
        _agree(id, mandiri, false);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 1);
        _agree(toBi, treasury, true);
    }

    function _agree(bytes32 id, address payee, bool takes) internal {
        assertEq(obligations.payeeTakes(id), takes, "queue");
        uint256 state = vm.snapshotState();
        // Alone in the queue, so that only the policy can refuse it.
        _transitionOn(address(obligations), operator, _cancelOther(id));
        try this.transitionThroughPente(address(hook), notary, _debit(id, payee, SEN)) {
            assertTrue(takes, "policy");
        } catch {
            assertFalse(takes, "policy");
        }
        vm.revertToState(state);
    }

    function _cancelOther(bytes32 id) internal view returns (bytes memory) {
        bytes32[] memory waiting = obligations.waitingOf(bri);
        bytes32 other = waiting[0] == id ? waiting[1] : waiting[0];
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(walletKeys[bri], obligations.cancellationDigest(other));
        return abi.encodeCall(RdObligation.cancel, (other, abi.encodePacked(r, s, v), keccak256("commitment")));
    }

    /// RD on its way and RD no longer expected count as the policy counts them.
    function test_whatAPayeeExpectsTakesItsRoom() public {
        _fund(bca, 4 * SEN);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 4 * SEN);
        RdObligation.Terms memory t = _terms(2 * SEN, "two");
        bytes32 id = _submit(t);
        _transition(notary, _lockCall(LOCK, bca, mandiri, 3 * SEN, _accepted(bca, mandiri, 3 * SEN)));
        assertFalse(obligations.payeeTakes(id));
        vm.warp(t.expiry - 1);
        assertEq(obligations.next(bri, _now()), 0);
        vm.warp(t.expiry); // the acceptance ends with it
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(walletKeys[mandiri], obligations.withdrawalDigest(lastAccepted));
        _transitionOn(
            address(obligations),
            operator,
            abi.encodeCall(RdObligation.withdrawAcceptance, (lastAccepted, abi.encodePacked(r, s, v)))
        );
        assertTrue(obligations.payeeTakes(id));
    }

    function test_thePayerShortOfRdHoldsItsQueueUp() public {
        _submit(_terms(AMOUNT + SEN, "too much for now"));
        bytes32 small = _submit(_terms(SEN, "small"));
        _refused(notary, _debit(small, mandiri, SEN), _err(RdObligation.NotNext.selector));
    }

    function test_anEntryMeetsTheTransferLimitAsItEnters() public {
        _setLimit(RdPolicy.LimitType.TRANSFER, 2 * SEN, 3 * SEN);
        _submitRefused(_terms(SEN, "n"), RdObligation.OutsideTransferLimit.selector);
        _submitRefused(_terms(4 * SEN, "n"), RdObligation.OutsideTransferLimit.selector);
        _submit(_terms(2 * SEN, "least"));
        _submit(_terms(3 * SEN, "most"));
        RdObligation.Terms memory t = _terms(4 * SEN, "to BI");
        t.payee = treasury;
        bytes32 id = _submit(t);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, SEN);
        assertTrue(obligations.payeeTakes(id)); // nor has BI a maximum
    }

    function test_anotherBanksQueueHoldsNobodyUp() public {
        _fund(mandiri, AMOUNT);
        _submit(_terms(SEN, "bri's"));
        _transition(notary, _transferCall(mandiri, mandiri, bri, SEN, ""));
    }

    function test_onlyTheOperatorRelaysAndOnlyTheHookAsks() public {
        RdObligation.Terms memory t = _terms(SEN, "n");
        bytes memory signature = _sign(obligations.idOf(t), briKey);
        address[3] memory others = [bri, minter, policyAdmin];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.submit(t, signature);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.reject(0, new bytes32[](0), INSTRUCTION);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.advance(1);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.reorder(0, true, 0, signature, INSTRUCTION);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.withdrawAcceptance(0, signature);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.cancel(0, signature, INSTRUCTION);
            vm.stopPrank();
        }
    }
}
