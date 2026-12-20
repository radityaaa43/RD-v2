// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {MandateGuard} from "../src/MandateGuard.sol";
import {AWARD_PAYMENT} from "../src/RdKinds.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Nobody fills what a bank may hold with RD it did not agree to receive, or with RD that never comes.
contract RdAcceptanceTest is RdCoreHookBase {
    uint256 constant M = 1_000_000 * RP;
    mapping(bytes32 lockId => bytes32) acceptances;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _fund(bri, 10 * M);
        _fund(bca, 30 * M);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 10 * M);
    }

    function _accept(uint256 amount, uint64 deadline) internal view returns (RdObligation.Acceptance memory) {
        return RdObligation.Acceptance(bri, mandiri, amount, deadline, "nonce");
    }

    function _lock(bytes32 id, address from, uint256 amount) internal {
        _transition(notary, _lockCall(id, from, mandiri, amount, _accepted(from, mandiri, amount)));
        _onNoto(id, true);
        acceptances[id] = lastAccepted;
    }

    function _withdrawCall(bytes32 id, address signer) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(walletKeys[signer], obligations.withdrawalDigest(acceptances[id]));
        return abi.encodeCall(RdObligation.withdrawAcceptance, (acceptances[id], abi.encodePacked(r, s, v)));
    }

    function _withdraw(bytes32 id) internal {
        _transitionOn(address(obligations), operator, _withdrawCall(id, mandiri));
    }

    function _withdrawRefused(bytes32 id, address signer, bytes4 err) internal {
        bytes memory call = _withdrawCall(id, signer);
        vm.expectRevert(err);
        this.transitionThroughPente(address(obligations), operator, call);
    }

    function _full() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(RdPolicy.AboveMaximum.selector, RdPolicy.LimitType.HOLDING);
    }

    function test_theAcceptanceIsTheTypedDataThePayeeSigns() public view {
        RdObligation.Acceptance memory a = _accept(M, 99);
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
                keccak256("RdAcceptance(address payer,address payee,uint256 amount,uint64 deadline,bytes32 nonce)"),
                a.payer,
                a.payee,
                a.amount,
                a.deadline,
                a.nonce
            )
        );
        assertEq(obligations.acceptanceDigest(a), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_rdIsLockedOnlyForAPayeeThatAgreedToExactlyThat() public {
        bytes memory data = _accepted(_accept(M, uint64(block.timestamp + 300)));
        _refused(notary, _lockCall(LOCK, bri, mandiri, M, ""), _err(RdObligation.NotAccepted.selector));
        bytes memory err = _err(RdObligation.InvalidSignature.selector);
        _refused(notary, _lockCall(LOCK, bri, mandiri, 2 * M, data), err);
        _refused(notary, _lockCall(LOCK, bca, mandiri, M, data), err);
        _refused(notary, _lockCall(LOCK, bri, bca, M, data), err);
        (, bytes32 nonce, bytes32 r, bytes32 s, uint8 v) = abi.decode(data, (uint64, bytes32, bytes32, bytes32, uint8));
        bytes memory longer = abi.encode(uint64(block.timestamp + 301), nonce, r, s, v);
        _refused(notary, _lockCall(LOCK, bri, mandiri, M, longer), err);
        _transition(notary, _lockCall(LOCK, bri, mandiri, M, data));
        assertEq(hook.incomingOf(mandiri), M);
    }

    /// Calling it the payment of an Award needs no acceptance only where it can be one.
    function test_onlyBiIsPaidForAnAwardWithoutItsAcceptance() public {
        bytes memory data = abi.encode(AWARD_PAYMENT, makeAddr("series"), keccak256("award"), keccak256("salt"));
        _refused(notary, _lockCall(LOCK, bri, mandiri, M, data), _err(RdObligation.NotAccepted.selector));
        _transition(notary, _lockCall(LOCK, bri, treasury, M, data));
    }

    function test_besuTakesAnAcceptanceOnceAndBeforeItsDeadline() public {
        bytes memory data = _accepted(_accept(M, uint64(block.timestamp + 300)));
        _transition(notary, _lockCall(LOCK, bri, mandiri, M, data));
        _refused(notary, _lockCall("lock 2", bri, mandiri, M, data), _err(MandateGuard.AlreadyUsed.selector));
        data = _accepted(_accept(M, uint64(block.timestamp)));
        _refused(notary, _lockCall("lock 2", bri, mandiri, M, data), _err(MandateGuard.Expired.selector));
    }

    function test_thePayeeWithdrawsOnlyAfterTheDeadlineAndOnlyItself() public {
        _lock(LOCK, bri, 10 * M);
        _refused(notary, _lockCall("lock 2", bca, mandiri, SEN, _accepted(bca, mandiri, SEN)), _full());
        _withdrawRefused(LOCK, mandiri, MandateGuard.NotYetValid.selector);
        vm.warp(block.timestamp + 300);
        _withdrawRefused(LOCK, bri, RdObligation.InvalidSignature.selector);
        vm.prank(operator);
        vm.expectRevert(RdObligation.InvalidSignature.selector); // a failed recovery is nobody's signature
        obligations.withdrawAcceptance("unknown", new bytes(65));
        _withdraw(LOCK);
        _withdrawRefused(LOCK, mandiri, RdObligation.NotWaiting.selector);
        assertEq(obligations.withdrawnOf(mandiri), 10 * M);
        // The room is free again, for exactly as much.
        _lock("lock 2", bca, 10 * M);
        _refused(notary, _lockCall("lock 3", bca, mandiri, SEN, _accepted(bca, mandiri, SEN)), _full());
    }

    /// The payer handed over nothing for the lock that its payee no longer expects, and takes it back before it goes on.
    function test_aWithdrawnLockIsNeverHandedOver() public {
        _lock(LOCK, bri, M);
        vm.warp(block.timestamp + 300);
        _withdraw(LOCK);
        _lock("lock 2", bri, M);
        bytes memory err = abi.encodeWithSelector(RdPolicy.AcceptanceWithdrawn.selector, bri);
        _refused(notary, _delegateCall(bri, LOCK, atom), err);
        _refused(notary, _delegateCall(bri, "lock 2", atom), err);
        _lock("lock 3", bca, M);
        _transition(notary, _delegateCall(bca, "lock 3", atom)); // another payer goes on

        _transition(notary, _backCall(bri, LOCK, bri, M));
        assertFalse(obligations.heldBack(bri));
        _transition(notary, _delegateCall(bri, "lock 2", atom));
    }

    /// Taking a lock back already frees the room: it is not freed twice.
    function test_aLockTakenBackCountsForNothing() public {
        _lock(LOCK, bri, 4 * M);
        vm.warp(block.timestamp + 300);
        _withdraw(LOCK);
        _transition(notary, _backCall(bri, LOCK, bri, 4 * M));
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(obligations.withdrawnOf(mandiri), 0);
        _lock("lock 2", bri, 10 * M - 4 * M);
        _refused(notary, _lockCall("lock 3", bca, mandiri, 4 * M + SEN, _accepted(bca, mandiri, 4 * M + SEN)), _full());
        _lock("lock 3", bca, 4 * M);
        // The next withdrawal takes the place of the one that ended.
        vm.warp(block.timestamp + 300);
        _withdraw("lock 3");
        assertEq(obligations.withdrawnOf(mandiri), 4 * M);
    }

    function test_everyWithdrawnLockCountsUntilItIsTakenBack() public {
        _lock(LOCK, bri, M);
        _lock("lock 2", bri, 2 * M);
        vm.warp(block.timestamp + 300);
        _withdraw(LOCK);
        _withdraw("lock 2");
        assertEq(obligations.withdrawnOf(mandiri), 3 * M);
        _transition(notary, _backCall(bri, "lock 2", bri, 2 * M));
        assertEq(obligations.withdrawnOf(mandiri), M);
        assertTrue(obligations.heldBack(bri));
    }

    function test_aLockAlreadyHandedOverIsNotWithdrawn() public {
        _lock(LOCK, bri, M);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        vm.warp(block.timestamp + 300);
        _withdrawRefused(LOCK, mandiri, RdObligation.NotWaiting.selector);
    }
}
