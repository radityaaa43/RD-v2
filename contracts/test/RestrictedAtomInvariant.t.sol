// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {RestrictedAtomBase} from "./RestrictedAtomBase.sol";

/// Drives a delegated secondary DvP atom with execute, cancel and retry calls from every identity, in any order and at
/// any time, before and after its deadline.
contract AtomHandler is Test {
    RestrictedAtom atom;
    address[] identities;
    uint256 public executions;
    uint256 public cancellations;

    constructor(RestrictedAtom atom_, address[] memory identities_) {
        atom = atom_;
        identities = identities_;
    }

    function execute(uint256 who) external {
        vm.prank(identities[who % identities.length]);
        try atom.execute() {
            executions++;
        } catch {}
    }

    function cancel(uint256 who) external {
        vm.prank(identities[who % identities.length]);
        try atom.cancel() {
            cancellations++;
        } catch {}
    }

    function retryRelease(uint256 who, uint256 index) external {
        vm.prank(identities[who % identities.length]);
        try atom.retryRelease(index % 2) {} catch {}
    }

    function warp(uint256 seconds_) external {
        vm.warp(block.timestamp + (seconds_ % 2 hours));
    }
}

contract RestrictedAtomInvariantTest is RestrictedAtomBase {
    AtomHandler handler;

    function setUp() public override {
        super.setUp();
        _delegateBoth();
        address[] memory identities = new address[](5);
        identities[0] = seller;
        identities[1] = buyer;
        identities[2] = bi;
        identities[3] = outsider;
        identities[4] = sellerWallet;
        handler = new AtomHandler(atom, identities);
        targetContract(address(handler));
    }

    /// Execute and cancel never both succeed, and each succeeds at most once.
    function invariant_exactlyOneOutcome() public view {
        assertLe(handler.executions() + handler.cancellations(), 1);
        RestrictedAtom.Status status = atom.status();
        if (status == RestrictedAtom.Status.Pending) assertEq(handler.executions() + handler.cancellations(), 0);
        if (status == RestrictedAtom.Status.Executed) assertEq(handler.executions(), 1);
        if (status == RestrictedAtom.Status.Cancelled) assertEq(handler.cancellations(), 1);
    }

    /// The ledger agrees with the atom: both legs spent, or both returned, or both still delegated.
    function invariant_legsMatchTheOutcome() public view {
        RestrictedAtom.Status status = atom.status();
        bool dfabiSpent = dfabiNoto.spent(DFABI_LOCK);
        bool rdSpent = rdNoto.spent(RD_LOCK);
        assertEq(dfabiSpent, rdSpent);
        assertEq(dfabiSpent, status == RestrictedAtom.Status.Executed);
        if (status == RestrictedAtom.Status.Cancelled) _bothReturnedToOwners();
        if (status == RestrictedAtom.Status.Pending) {
            (, address dfabiSpender,) = dfabiNoto.locks(DFABI_LOCK);
            (, address rdSpender,) = rdNoto.locks(RD_LOCK);
            assertEq(dfabiSpender, address(atom));
            assertEq(rdSpender, address(atom));
        }
    }
}
