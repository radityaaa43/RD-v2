// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {Debit, DebitApproval, IRdObligation, IRdPolicy, Movement} from "../src/IRdModules.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {KeyRing} from "../src/KeyRing.sol";
import {MandateGuard} from "../src/MandateGuard.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {ISSUANCE, REDEMPTION} from "../src/RdKinds.sol";
import {HookModule} from "../src/HookModule.sol";
import {RdServicing} from "../src/RdServicing.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {AtomList, RdCoreHookBase} from "./RdCoreHookBase.sol";

bytes32 constant COLLATERAL = "COLLATERAL";
bytes32 constant RETAIL_LOAD = "RETAIL_LOAD";

/// A later policy: it knows two kinds the first one does not, and keeps a count per movement.
contract LaterPolicy is IRdPolicy {
    uint256 public policyVersion;
    bool public paused;
    bool public conversionPaused;
    uint256 public movements;

    function takeOver(address previous) external {
        policyVersion = RdPolicy(previous).policyVersion() + 1;
    }

    function check(Movement calldata m) external {
        require(m.kind == COLLATERAL || m.kind == RETAIL_LOAD || m.kind == ISSUANCE, "unknown kind");
        movements++;
    }

    function checkDelegation(bytes32 kind, address) external pure {
        require(kind == COLLATERAL, "unknown kind");
    }

    function registered(address) external pure returns (bool) {
        return true;
    }
}

/// A later obligation module: a lock purpose of its own, a burn by BI that the bank agreed to, and payouts of locks the
/// hook's group still holds.
contract LaterObligation is IRdObligation {
    RdCoreHook immutable core;
    address public replaced;
    bytes32 public burnKind = RETAIL_LOAD;

    constructor(RdCoreHook core_) {
        core = core_;
    }

    function takeOver(address previous) external {
        replaced = previous;
    }

    function setBurnKind(bytes32 kind) external {
        burnKind = kind;
    }

    function authorizeDebit(Debit calldata d) external view returns (DebitApproval memory a) {
        if (d.sender == d.from) {
            require(d.lockId != 0 && bytes32(d.data) == COLLATERAL, "unknown purpose");
            a.kind = COLLATERAL;
            return a;
        }
        require(d.to.length == 0 && d.lockId == 0, "only burns");
        (a.batchId, a.expiry) = abi.decode(d.data, (bytes32, uint64));
        a.kind = burnKind;
    }

    function payOut(bytes32 lockId, INotoHooks.UnlockRecipient[] calldata to, bytes calldata call) external {
        core.spendHeldLock(lockId, to, call);
    }
}

contract UnreadyModule {
    function takeOver(address) external pure {
        revert("entries still wait");
    }
}

/// A module is replaced while RD circulates (two keys, a set time), and the hook already carries what later uses need: a
/// new kind of payment, a new purpose of a lock, a new settlement factory and a burn by BI.
contract RdModulesTest is RdCoreHookBase {
    uint256 constant AMOUNT = 1_000_000 * RP;
    bytes32 policySlot;
    bytes32 obligationSlot;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _fund(bri, AMOUNT);
        (policySlot, obligationSlot) = (hook.POLICY(), hook.OBLIGATION());
    }

    function _agree(bytes32 slot, address module, uint64 notBefore) internal {
        vm.prank(policyAdmin);
        hook.proposeModule(slot, module, notBefore, INSTRUCTION);
        vm.prank(approver);
        hook.confirmModule(slot, module, notBefore);
    }

    function _replaceCall(bytes32 slot) internal pure returns (bytes memory) {
        return abi.encodeCall(CoreHook.replaceModule, (slot));
    }

    function _replace(bytes32 slot, address module) internal {
        _agree(slot, module, 0);
        _transition(policyAdmin, _replaceCall(slot));
        assertEq(hook.moduleOf(slot), module);
    }

    function _later() internal returns (LaterPolicy p, LaterObligation o) {
        (p, o) = (new LaterPolicy(), new LaterObligation(hook));
        _replace(policySlot, address(p));
        _replace(obligationSlot, address(o));
    }

    // ---- Replacing a module ----

    function test_aModuleIsReplacedByTwoKeysFromASetTimeOn() public {
        LaterPolicy later = new LaterPolicy();
        uint64 time = uint64(block.timestamp + 100);
        vm.prank(policyAdmin);
        hook.proposeModule(policySlot, address(later), time, INSTRUCTION);
        _refused(policyAdmin, _replaceCall(policySlot), _err(CoreHook.InvalidModule.selector)); // not confirmed
        vm.startPrank(approver);
        vm.expectRevert(CoreHook.InvalidModule.selector);
        hook.confirmModule(policySlot, address(policy), time);
        vm.expectRevert(CoreHook.InvalidModule.selector);
        hook.confirmModule(policySlot, address(later), time + 1);
        hook.confirmModule(policySlot, address(later), time);
        vm.stopPrank();
        _refused(policyAdmin, _replaceCall(policySlot), _err(MandateGuard.NotYetValid.selector));
        assertEq(hook.moduleOf(policySlot), address(policy));

        vm.warp(time);
        _transition(policyAdmin, _replaceCall(policySlot));
        assertEq(hook.moduleOf(policySlot), address(later));
        assertEq(later.policyVersion(), policy.policyVersion() + 1);
        assertEq(hook.balanceOf(bri), AMOUNT);
        _refused(policyAdmin, _replaceCall(policySlot), _err(CoreHook.InvalidModule.selector)); // used once
    }

    function test_neitherKeyReplacesAModuleAlone() public {
        LaterPolicy later = new LaterPolicy();
        address[3] memory others = [approver, deployer, operator];
        for (uint256 i; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.proposeModule(policySlot, address(later), 0, INSTRUCTION);
            vm.expectRevert(KeyRing.Unauthorized.selector);
            hook.replaceModule(policySlot);
            vm.stopPrank();
        }
        vm.startPrank(policyAdmin);
        hook.proposeModule(policySlot, address(later), 0, INSTRUCTION);
        vm.expectRevert(KeyRing.Unauthorized.selector);
        hook.confirmModule(policySlot, address(later), 0);
        vm.stopPrank();
    }

    /// A new proposal needs its own confirmation.
    function test_aConfirmationIsForOneProposal() public {
        _agree(policySlot, address(new LaterPolicy()), 0);
        address other = address(new LaterPolicy());
        vm.prank(policyAdmin);
        hook.proposeModule(policySlot, other, 0, INSTRUCTION);
        _refused(policyAdmin, _replaceCall(policySlot), _err(CoreHook.InvalidModule.selector));
    }

    function test_aModuleThatIsNotReadyLeavesTheOneInPlace() public {
        _agree(obligationSlot, address(new UnreadyModule()), 0);
        vm.expectRevert("entries still wait");
        this.transitionThroughPente(address(hook), policyAdmin, _replaceCall(obligationSlot));
        assertEq(hook.moduleOf(obligationSlot), address(obligations));
        // This version of the servicing module takes over from none.
        bytes32 servicingSlot = hook.SERVICING();
        _agree(servicingSlot, address(new RdServicing(hook, treasury, chainId)), 0);
        _refused(policyAdmin, _replaceCall(servicingSlot), _err(HookModule.Unsupported.selector));
    }

    function test_aModuleIsAContractInAKnownSlot() public {
        vm.startPrank(policyAdmin);
        vm.expectRevert(CoreHook.InvalidModule.selector);
        hook.proposeModule(policySlot, makeAddr("no code"), 0, INSTRUCTION);
        address later = address(new LaterPolicy());
        vm.expectRevert(CoreHook.InvalidModule.selector);
        hook.proposeModule("another slot", later, 0, INSTRUCTION);
        vm.stopPrank();
    }

    function test_aReplacedModuleTakesNoNewOperation() public {
        _later();
        uint256 version = _next();
        vm.prank(policyAdmin);
        vm.expectRevert(HookModule.NotInstalled.selector);
        policy.setPaused(version, INSTRUCTION, true);
        vm.prank(operator);
        vm.expectRevert(HookModule.NotInstalled.selector);
        obligations.reject(0, new bytes32[](0), INSTRUCTION);
    }

    // ---- What later modules find ready ----

    function _collateralLock(bytes32 id, uint256 amount) internal {
        _transition(notary, _lockCall(id, bri, mandiri, amount, abi.encode(COLLATERAL)));
        _onNoto(id, true);
    }

    /// A new purpose of a lock, under a new kind, handed to a contract of a factory admitted later.
    function test_aNewPurposeAndANewFactoryNeedNoNewHook() public {
        (LaterPolicy p,) = _later();
        _collateralLock(LOCK, SEN);
        assertEq(p.movements(), 1);

        address agreement = makeAddr("agreement");
        _refused(
            notary,
            _delegateCall(bri, LOCK, agreement),
            abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, agreement)
        );
        AtomList agreements = new AtomList();
        agreements.add(agreement);
        _admit(registry, address(agreements));
        _transition(notary, _delegateCall(bri, LOCK, agreement));
        _settle(LOCK, mandiri, SEN);
        assertEq(hook.balanceOf(mandiri), SEN);
    }

    /// BI burns a bank's RD if the module finds the bank agreed, and Besu accepts the agreement once.
    function test_aBurnByBiIsTheModulesAnswerAndSingleUse() public {
        _later();
        bytes memory burn = _burnCall(operator, bri, SEN, abi.encode(bytes32(uint256(7)), uint64(block.timestamp + 1)));
        _transition(notary, burn);
        assertEq(hook.totalSupply(), AMOUNT - SEN);
        assertEq(hook.balanceOf(bri), AMOUNT - SEN);
        _refused(notary, burn, _err(MandateGuard.AlreadyUsed.selector));
        _refused(
            notary,
            _burnCall(operator, bri, SEN, abi.encode(bytes32(0), uint64(block.timestamp + 1))),
            _err(KeyRing.Unauthorized.selector)
        );
        _refused(
            notary,
            _burnCall(minter, bri, SEN, abi.encode(bytes32(uint256(8)), uint64(block.timestamp + 1))),
            _err(KeyRing.Unauthorized.selector)
        );
    }

    /// The supply after a burn is counted once, whatever the module names it.
    function test_aBurnByBiNamedARedemptionCountsItsRdOnce() public {
        LaterObligation o = new LaterObligation(hook);
        o.setBurnKind(REDEMPTION);
        _replace(obligationSlot, address(o));
        _setLimit(RdPolicy.LimitType.CIRCULATION, AMOUNT / 4, 0);
        uint256 most = AMOUNT / 4 * 3;
        uint64 expiry = uint64(block.timestamp + 1);
        _refused(
            notary,
            _burnCall(operator, bri, most + SEN, abi.encode(bytes32(uint256(7)), expiry)),
            abi.encodeWithSelector(RdPolicy.BelowMinimum.selector, RdPolicy.LimitType.CIRCULATION)
        );
        _transition(notary, _burnCall(operator, bri, most, abi.encode(bytes32(uint256(7)), expiry)));
        assertEq(hook.totalSupply(), AMOUNT / 4);
    }

    function _spend(bytes32 id) internal pure returns (bytes memory) {
        return abi.encodeCall(ILockableCapability.spendLock, (id, "", ""));
    }

    /// Several held locks paid out in one transaction, each to exactly whom it was prepared for.
    function test_theModulePaysOutHeldLocksOnlyAsPrepared() public {
        (, LaterObligation o) = _later();
        _collateralLock(LOCK, 2 * SEN);
        _collateralLock("lock 2", SEN);
        vm.startPrank(operator);
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, _to(bca, 2 * SEN), _spend(LOCK));
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, _to(bri, 2 * SEN), _spend(LOCK));
        vm.expectRevert(CoreHook.WrongNotoCall.selector);
        o.payOut(LOCK, _to(mandiri, 2 * SEN), _spend("lock 2"));
        vm.expectRevert(CoreHook.WrongNotoCall.selector);
        o.payOut(LOCK, _to(mandiri, 2 * SEN), abi.encodeCall(ILockableCapability.cancelLock, (LOCK, "", "")));
        vm.stopPrank();

        _transitionOn(address(o), operator, abi.encodeCall(o.payOut, (LOCK, _to(mandiri, 2 * SEN), _spend(LOCK))));
        _transitionOn(address(o), operator, abi.encodeCall(o.payOut, ("lock 2", _to(mandiri, SEN), _spend("lock 2"))));
        assertEq(hook.balanceOf(mandiri), 3 * SEN);
        assertEq(hook.incomingOf(mandiri), 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.totalSupply(), AMOUNT);
    }

    /// One held lock paid out to several: every leg at once, or nothing.
    function test_oneHeldLockPaysSeveralAtOnce() public {
        (, LaterObligation o) = _later();
        INotoHooks.UnlockRecipient[] memory to = new INotoHooks.UnlockRecipient[](2);
        to[0] = INotoHooks.UnlockRecipient(mandiri, 3 * SEN);
        to[1] = INotoHooks.UnlockRecipient(bca, 2 * SEN);
        _transition(
            notary,
            abi.encodeCall(
                RdCoreHook.onCreateTransferLock,
                (bri, LOCK, bri, 5 * SEN, to, abi.encode(COLLATERAL), _prepared(NOTO_CREATE_LOCK))
            )
        );
        assertEq(hook.lockedBalanceOf(bri), 5 * SEN);
        assertEq(hook.incomingOf(mandiri), 3 * SEN);
        assertEq(hook.incomingOf(bca), 2 * SEN);

        INotoHooks.UnlockRecipient[] memory other = new INotoHooks.UnlockRecipient[](1);
        other[0] = to[0]; // a leg left out
        vm.startPrank(operator);
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, other, _spend(LOCK));
        other = new INotoHooks.UnlockRecipient[](2);
        (other[0], other[1]) = (to[1], INotoHooks.UnlockRecipient(mandiri, 4 * SEN)); // more for one
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, other, _spend(LOCK));
        vm.stopPrank();

        _transitionOn(address(o), operator, abi.encodeCall(o.payOut, (LOCK, to, _spend(LOCK))));
        assertEq(hook.balanceOf(mandiri), 3 * SEN);
        assertEq(hook.balanceOf(bca), 2 * SEN);
        assertEq(hook.balanceOf(bri), AMOUNT - 5 * SEN);
        assertEq(hook.incomingOf(mandiri) + hook.incomingOf(bca), 0);
        assertEq(hook.lockedBalanceOf(bri), 0);
        assertEq(hook.totalSupply(), AMOUNT);
        vm.prank(operator);
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, to, _spend(LOCK)); // once
    }

    function test_aLockHandedOverIsNoLongerTheModulesToSpend() public {
        (, LaterObligation o) = _later();
        _collateralLock(LOCK, SEN);
        _transition(notary, _delegateCall(bri, LOCK, atom));
        vm.prank(operator);
        vm.expectRevert(CoreHook.InvalidDelegate.selector);
        o.payOut(LOCK, _to(mandiri, SEN), _spend(LOCK));
    }
}
