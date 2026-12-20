// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {CoreHook} from "../src/CoreHook.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {TRANSFER} from "../src/RdKinds.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// An obligation module takes over while entries wait and locks are open.
contract RdObligationReplacementTest is RdCoreHookBase {
    uint256 constant M = 1_000_000 * RP;
    mapping(bytes32 lockId => bytes32) acceptances;

    function _install(bytes32 slot, address module) internal {
        vm.prank(policyAdmin);
        hook.proposeModule(slot, module, 0, INSTRUCTION);
        vm.prank(approver);
        hook.confirmModule(slot, module, 0);
        _transition(policyAdmin, abi.encodeCall(CoreHook.replaceModule, (slot)));
    }

    function _replace() internal {
        RdObligation next = new RdObligation(hook, chainId);
        _install(hook.OBLIGATION(), address(next));
        obligations = next;
    }

    function _terms(address payer, bytes32 nonce) internal view returns (RdObligation.Terms memory) {
        return RdObligation.Terms(
            TRANSFER,
            false,
            5,
            payer,
            mandiri,
            SEN,
            uint64(block.timestamp),
            uint64(block.timestamp + 300),
            "CASH",
            "deal",
            nonce
        );
    }

    function _signature(address signer, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(walletKeys[signer], digest);
        return abi.encodePacked(r, s, v);
    }

    function _submit(RdObligation.Terms memory t) internal returns (bytes32 id) {
        id = obligations.idOf(t);
        bytes memory signature = _signature(t.payer, id);
        vm.prank(operator);
        obligations.submit(t, signature);
    }

    function _cancel(bytes32 id) internal {
        bytes memory signature = _signature(bri, obligations.cancellationDigest(id));
        vm.prank(operator);
        obligations.cancel(id, signature, INSTRUCTION);
    }

    function _debitCall(bytes32 id, address payer) internal view returns (bytes memory) {
        return _transferCall(operator, payer, mandiri, SEN, abi.encode(id));
    }

    function test_entriesKeepTheirPlaceAndEndedOnesStayEnded() public {
        _deployActive();
        _fund(bri, 10 * M);
        _fund(bca, 10 * M);
        bytes32 paid = _submit(_terms(bri, "paid"));
        _transition(notary, _debitCall(paid, bri));
        bytes32 cancelled = _submit(_terms(bri, "cancelled"));
        _cancel(cancelled);
        bytes32 first = _submit(_terms(bri, "first"));
        bytes32 second = _submit(_terms(bri, "second"));
        bytes32 other = _submit(_terms(bca, "other"));
        bytes memory signature = _signature(bri, obligations.orderDigest(second, false, 4, 1));
        vm.prank(operator);
        obligations.reorder(second, false, 4, signature, INSTRUCTION);

        _replace();
        _replace(); // and once more
        assertEq(obligations.next(bri, uint64(block.timestamp)), second);
        assertEq(uint8(obligations.obligation(paid).state), uint8(RdObligation.State.SETTLED));
        assertEq(uint8(obligations.obligation(cancelled).state), uint8(RdObligation.State.CANCELLED));
        bytes[2] memory again = [_signature(bri, paid), _signature(bri, cancelled)];
        vm.startPrank(operator);
        vm.expectRevert(RdObligation.AlreadySubmitted.selector);
        obligations.submit(_terms(bri, "paid"), again[0]);
        vm.expectRevert(RdObligation.AlreadySubmitted.selector);
        obligations.submit(_terms(bri, "cancelled"), again[1]);
        // The signature that moved it is used up here too.
        vm.expectRevert(RdObligation.InvalidSignature.selector);
        obligations.reorder(second, false, 4, signature, INSTRUCTION);
        vm.stopPrank();

        bytes32 last = _submit(_terms(bri, "last"));
        _transition(notary, _debitCall(second, bri));
        assertEq(obligations.next(bri, uint64(block.timestamp)), first);
        _transition(notary, _debitCall(first, bri));
        _transition(notary, _debitCall(last, bri));
        _transition(notary, _debitCall(other, bca));
        assertEq(hook.balanceOf(mandiri), 5 * SEN);
    }

    function test_whatPayeesNoLongerExpectIsCarriedOver() public {
        _deployActive();
        _fund(bri, 10 * M);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, 10 * M);
        _transition(notary, _lockCall(LOCK, bri, mandiri, M, _accepted(bri, mandiri, M)));
        acceptances[LOCK] = lastAccepted;
        _transition(notary, _lockCall("lock 2", bri, mandiri, 2 * M, _accepted(bri, mandiri, 2 * M)));
        acceptances["lock 2"] = lastAccepted;
        vm.warp(block.timestamp + 300);
        _withdraw(LOCK);
        _replace();
        assertEq(obligations.withdrawnOf(mandiri), M);
        assertTrue(obligations.heldBack(bri));
        _withdrawRefused(LOCK, RdObligation.NotWaiting.selector);
        _withdraw("lock 2"); // accepted before the replacement, withdrawn after it
        assertEq(obligations.withdrawnOf(mandiri), 3 * M);
        _transition(notary, _backCall(bri, LOCK, bri, M));
        _transition(notary, _backCall(bri, "lock 2", bri, 2 * M));
        assertEq(obligations.withdrawnOf(mandiri), 0);
        assertFalse(obligations.heldBack(bri));
    }

    function _withdrawCall(bytes32 id) internal view returns (bytes memory) {
        return abi.encodeCall(
            RdObligation.withdrawAcceptance,
            (acceptances[id], _signature(mandiri, obligations.withdrawalDigest(acceptances[id])))
        );
    }

    function _withdrawRefused(bytes32 id, bytes4 err) internal {
        bytes memory call = _withdrawCall(id);
        vm.expectRevert(err);
        this.transitionThroughPente(address(obligations), operator, call);
    }

    function _withdraw(bytes32 id) internal {
        _transitionOn(address(obligations), operator, _withdrawCall(id));
    }

    // ---- The first obligation module ----

    function _deployActiveWithTheFirstModules() internal {
        policy = RdPolicy(deployCode("test/deployed/RdPolicy.json", abi.encode(hook)));
        obligations = RdObligation(deployCode("test/deployed/RdObligation.json", abi.encode(hook, chainId)));
        _deployActive();
        _fund(bri, 10 * M);
    }

    function _replacePolicy() internal {
        address[] memory w = new address[](4);
        (w[0], w[1], w[2], w[3]) = (treasury, bri, mandiri, bca);
        RdPolicy next = new RdPolicy(hook, w);
        _install(hook.POLICY(), address(next));
        policy = next;
    }

    /// A lock made before anyone asked its payee goes on, and counts in full.
    function test_theFirstModuleIsReplacedWhileALockIsOpen() public {
        _deployActiveWithTheFirstModules();
        _transition(notary, _lockCall(LOCK, bri, mandiri, M, ""));
        _onNoto(LOCK, true);
        _replacePolicy();
        _replace();
        assertEq(obligations.withdrawnOf(mandiri), 0);
        assertFalse(obligations.heldBack(bri));
        _withdrawRefused(LOCK, RdObligation.InvalidSignature.selector);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        _settle(LOCK, mandiri, M);
        assertEq(hook.balanceOf(mandiri), M);
    }

    function test_theFirstModuleIsReplacedOnlyWithNothingWaiting() public {
        _deployActiveWithTheFirstModules();
        bytes32 id = _submit(_terms(bri, "waits"));
        _replacePolicy();
        bytes32 slot = hook.OBLIGATION();
        RdObligation next = new RdObligation(hook, chainId);
        vm.prank(policyAdmin);
        hook.proposeModule(slot, address(next), 0, INSTRUCTION);
        vm.prank(approver);
        hook.confirmModule(slot, address(next), 0);
        bytes memory replace = abi.encodeCall(CoreHook.replaceModule, (slot));
        _refused(policyAdmin, replace, abi.encodeWithSelector(RdObligation.OpenEntries.selector, bri));
        _cancel(id);
        _transition(policyAdmin, replace);
        obligations = next;
        assertEq(uint8(obligations.obligation(id).state), uint8(RdObligation.State.CANCELLED));
    }

    /// Without the list of Wallets nobody can tell whether an entry waits.
    function test_thePolicyModuleIsReplacedFirst() public {
        _deployActiveWithTheFirstModules();
        bytes32 slot = hook.OBLIGATION();
        RdObligation next = new RdObligation(hook, chainId);
        vm.prank(policyAdmin);
        hook.proposeModule(slot, address(next), 0, INSTRUCTION);
        vm.prank(approver);
        hook.confirmModule(slot, address(next), 0);
        vm.prank(policyAdmin);
        vm.expectRevert();
        hook.replaceModule(slot);
    }
}
