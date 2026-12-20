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
        _refused(notary, debit, _err(RdObligation.NotNext.selector));
        _submitRefused(_terms(SEN, "n"), RdObligation.AlreadySubmitted.selector);
    }

    function test_theOperatorChangesNeitherPayeeNorAmountNorUsesAnotherKey() public {
        bytes32 id = _submit(_terms(SEN, "n"));
        _refused(notary, _debit(id, bca, SEN), _err(RdObligation.NotAsAgreed.selector));
        _refused(notary, _debit(id, mandiri, 2 * SEN), _err(RdObligation.NotAsAgreed.selector));
        _refused(notary, _debit("unknown", mandiri, SEN), _err(RdObligation.NotNext.selector));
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
            assertEq(obligations.next(bri), order[i]);
            _transition(notary, _debit(order[i], mandiri, amounts[i]));
        }
        assertEq(obligations.next(bri), 0);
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
        vm.expectRevert(RdObligation.InvalidSignature.selector);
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
        _refused(notary, _debit(id, mandiri, SEN), _err(RdObligation.NotNext.selector));
        _submitRefused(_terms(SEN, "n"), RdObligation.AlreadySubmitted.selector);
    }

    function test_whatStillWaitsIsRejectedAtTheEndOfTheDay() public {
        bytes32[] memory ids = new bytes32[](2);
        (ids[0], ids[1]) = (_submit(_terms(SEN, "a")), _submit(_terms(SEN, "b")));
        vm.prank(operator);
        obligations.reject(ids, INSTRUCTION);
        _assertState(ids[0], RdObligation.State.REJECTED);
        _assertState(ids[1], RdObligation.State.REJECTED);
        assertEq(obligations.next(bri), 0);
        vm.prank(operator);
        vm.expectRevert(RdObligation.NotWaiting.selector);
        obligations.reject(ids, INSTRUCTION);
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
            obligations.reject(new bytes32[](0), INSTRUCTION);
            vm.expectRevert(HookModule.Unauthorized.selector);
            obligations.cancel(0, signature, INSTRUCTION);
            vm.stopPrank();
        }
    }
}
