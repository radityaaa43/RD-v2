// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Test.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {RestrictedAtomFactory} from "../src/RestrictedAtomFactory.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {LockLedger, RestrictedAtomBase} from "./RestrictedAtomBase.sol";

contract RestrictedAtomTest is RestrictedAtomBase {
    // ---- creation ----

    function test_theFactoryCreatesOneAtomPerSettlementWithTheGuardCallFirst() public view {
        RestrictedAtom.Operation[] memory ops = atom.getOperations();
        assertEq(ops.length, 3);
        assertEq(ops[0].contractAddress, address(guard));
        assertEq(
            ops[0].callData,
            abi.encodeCall(
                SettlementDeadlineGuard.checkAtom, (SettlementDeadlineGuard.Kind.SECONDARY, SERIES, RD, dTrade, created)
            )
        );
        assertEq(ops[1].contractAddress, address(dfabiNoto));
        assertEq(ops[2].contractAddress, address(rdNoto));
        assertEq(atom.getExecutors(), _trio(seller, buyer, bi));
        assertEq(atom.getCancellers(), _pair(seller, buyer));
        assertEq(atom.getCancelOperations().length, 2);
        assertEq(uint8(atom.status()), uint8(RestrictedAtom.Status.Pending));
    }

    /// §6.1 row 14: the atom's commitment binds the private trade commitment to the actual settlement operations, so a
    /// party verifies, from the atom's public state and its own private data, what it is about to delegate to.
    function test_theCommitmentIsBoundToTheActualSettlementOperations() public view {
        bytes32 expected = keccak256(
            abi.encode(
                TRADE_COMMITMENT,
                atom.getOperations(),
                atom.getCancelOperations(),
                atom.getExecutors(),
                atom.getCancellers()
            )
        );
        assertEq(atom.commitment(), expected);
    }

    function test_theSameTradeCommitmentOverOtherOperationsGivesAnotherCommitment() public {
        RestrictedAtom.Operation[] memory legs = _legs();
        legs[1] = RestrictedAtom.Operation(
            address(rdNoto), abi.encodeCall(LockLedger.spendLock, (keccak256("another rd lock"), hex"b0b0", hex""))
        );
        address seller2 = makeAddr("bri.atom.trade-2");
        address buyer2 = makeAddr("mandiri.atom.trade-2");
        vm.prank(seller2);
        RestrictedAtom other = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            legs,
            _releases(),
            _trio(seller2, buyer2, makeAddr("bi.atom.trade-2")),
            _pair(seller2, buyer2)
        );
        assertTrue(other.commitment() != atom.commitment());
        assertTrue(atom.commitment() != TRADE_COMMITMENT);
    }

    function test_theFactoryAnnouncesEachAtom() public {
        vm.recordLogs();
        RestrictedAtom second = _createDvp(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs[logs.length - 1].topics[0], RestrictedAtomFactory.AtomDeployed.selector);
        assertEq(abi.decode(logs[logs.length - 1].data, (address)), address(second));
    }

    function test_theFactoryKnowsItsOwnAtoms() public {
        assertTrue(factory.isAtom(address(atom)));
        assertFalse(factory.isAtom(outsider));
        RestrictedAtomFactory other = new RestrictedAtomFactory(guard);
        assertFalse(other.isAtom(address(atom)));
    }

    function test_aCreatorUsesItsPerAtomIdentityOnce() public {
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.IdentityReused.selector, seller));
        _createDvp(seller, makeAddr("b2"), makeAddr("bi2"));
    }

    function test_onlyAnExecutorCreatesTheAtom() public {
        address[] memory executors = _trio(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"));
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.CreatorNotExecutor.selector, outsider));
        vm.prank(outsider);
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            executors,
            _pair(executors[0], executors[1])
        );
    }

    function test_nobodyUsesUpAnotherPartysIdentity() public {
        address victim = makeAddr("s2");
        _createDvp(outsider, victim, makeAddr("bi2"));
        assertTrue(factory.isAtom(address(_createDvp(victim, makeAddr("b2"), makeAddr("bi3")))));
    }

    function test_anIdentityAppearsOnceAmongTheExecutors() public {
        address dup = makeAddr("dup");
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.IdentityReused.selector, dup));
        _createDvp(dup, dup, makeAddr("bi2"));
    }

    function test_everyCancellerIsAnExecutor() public {
        address stranger = makeAddr("stranger");
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.CancellerNotExecutor.selector, stranger));
        vm.prank(makeAddr("s2"));
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            _pair(makeAddr("s2"), makeAddr("b2")),
            _pair(makeAddr("s2"), stranger)
        );
    }

    function test_anAtomHasLegsAnExecutorAndACanceller() public {
        vm.expectRevert(RestrictedAtomFactory.InvalidAtom.selector);
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            new RestrictedAtom.Operation[](0),
            _releases(),
            _pair(makeAddr("s2"), makeAddr("b2")),
            _pair(makeAddr("s2"), makeAddr("b2"))
        );
        vm.expectRevert(RestrictedAtomFactory.InvalidAtom.selector);
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            _pair(makeAddr("s2"), makeAddr("b2")),
            new address[](0)
        );
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.IdentityReused.selector, address(0)));
        _createDvp(address(0), makeAddr("b2"), makeAddr("bi2"));
    }

    /// A leg on another token would move it under the rules of this Series.
    function test_aLegIsOnTheTokensOfTheTwoInstancesOnly() public {
        for (uint256 i; i < 2; i++) {
            RestrictedAtom.Operation[] memory legs = _legs();
            legs[i].contractAddress = address(new LockLedger());
            vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.InvalidOperation.selector, i));
            factory.create(
                _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
                legs,
                _releases(),
                _pair(address(this), makeAddr("b2")),
                _pair(address(this), makeAddr("b2"))
            );
        }
    }

    function test_theFactorySaysWhichSeriesAnAtomTradesIn() public {
        assertEq(factory.tradeOf(address(atom)), SERIES);
        assertEq(factory.tradeOf(outsider), 0);
        RestrictedAtom issuance = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.PRIMARY, dTrade),
            _legs(),
            _releases(),
            _pair(address(this), makeAddr("b2")),
            _pair(address(this), makeAddr("b2"))
        );
        assertTrue(factory.isAtom(address(issuance)));
        assertEq(factory.tradeOf(address(issuance)), 0);
    }

    function test_aLegIsOnlyASpendLockAndAReleaseOnlyACancelLock() public {
        RestrictedAtom.Operation[] memory legs = _legs();
        legs[1].callData = abi.encodeCall(LockLedger.delegateLock, (RD_LOCK, hex"", outsider, hex""));
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.InvalidOperation.selector, 1));
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            legs,
            _releases(),
            _pair(makeAddr("s2"), makeAddr("b2")),
            _pair(makeAddr("s2"), makeAddr("b2"))
        );

        RestrictedAtom.CancelOperation[] memory releases = _releases();
        releases[0].callData = abi.encodeCall(LockLedger.spendLock, (DFABI_LOCK, hex"", hex""));
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtomFactory.InvalidOperation.selector, 0));
        factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            releases,
            _pair(makeAddr("s3"), makeAddr("b3")),
            _pair(makeAddr("s3"), makeAddr("b3"))
        );
    }

    // ---- execution ----

    function test_executionSettlesEveryLegInOneTransaction() public {
        _delegateBoth();
        vm.prank(seller);
        atom.execute();
        assertTrue(dfabiNoto.spent(DFABI_LOCK));
        assertTrue(rdNoto.spent(RD_LOCK));
        assertEq(uint8(atom.status()), uint8(RestrictedAtom.Status.Executed));
    }

    function test_aFailedLegRevertsTheWholeExecution() public {
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet); // the buyer never delegates
        vm.expectRevert();
        vm.prank(bi);
        atom.execute();
        assertFalse(dfabiNoto.spent(DFABI_LOCK));
        assertEq(uint8(atom.status()), uint8(RestrictedAtom.Status.Pending));
    }

    function test_aLegOnAnAddressWithoutCodeRevertsTheExecution() public {
        vm.etch(address(rdNoto), "");
        vm.prank(makeAddr("s2"));
        RestrictedAtom codeless = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            _pair(makeAddr("s2"), makeAddr("b2")),
            _pair(makeAddr("s2"), makeAddr("b2"))
        );
        atom = codeless;
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet);
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NoCode.selector, 2));
        vm.prank(makeAddr("s2"));
        codeless.execute();
    }

    // ---- authority (AC-09.2) ----

    function test_AC_09_2_biExecutesASecondaryDvp() public {
        _delegateBoth();
        vm.prank(bi);
        atom.execute();
        assertEq(uint8(atom.status()), uint8(RestrictedAtom.Status.Executed));
    }

    function test_AC_09_2_biCannotCancelASecondaryDvp() public {
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotCanceller.selector, bi));
        vm.prank(bi);
        atom.cancel();
    }

    function test_AC_09_2_sellerAndBuyerCanEachCancel() public {
        vm.prank(seller);
        atom.cancel();
        assertEq(uint8(atom.status()), uint8(RestrictedAtom.Status.Cancelled));

        vm.warp(created);
        RestrictedAtom second = _createDvp(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"));
        vm.prank(makeAddr("b2"));
        second.cancel();
        assertEq(uint8(second.status()), uint8(RestrictedAtom.Status.Cancelled));
    }

    function test_anOutsiderNeitherExecutesNorCancels() public {
        _delegateBoth();
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotExecutor.selector, outsider));
        vm.prank(outsider);
        atom.execute();
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotCanceller.selector, outsider));
        vm.prank(outsider);
        atom.cancel();
        // A Wallet is never an atom identity, so a party's Wallet has no authority either.
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotExecutor.selector, sellerWallet));
        vm.prank(sellerWallet);
        atom.execute();
    }

    // ---- deadline (AC-09.3, AC-13.3) ----

    function test_AC_09_3_theAtomExecutesUntilJustBeforeDEffective() public {
        _delegateBoth();
        vm.warp(dTrade - 1);
        vm.prank(buyer);
        atom.execute();
    }

    function test_AC_09_3_theAtomCannotExecuteAtDEffective() public {
        _delegateBoth();
        vm.warp(dTrade);
        vm.expectRevert(SettlementDeadlineGuard.DeadlinePassed.selector);
        vm.prank(buyer);
        atom.execute();
    }

    function test_AC_09_3_dEffectiveIsTheTradingCutoffWhenEarlier() public {
        dTrade = CUTOFF + 1 days;
        RestrictedAtom late = _createDvp(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"));
        vm.warp(CUTOFF);
        vm.expectRevert(SettlementDeadlineGuard.TradingCutoffPassed.selector);
        vm.prank(makeAddr("bi2"));
        late.execute();
    }

    function test_AC_13_3_cancellationReturnsBothLocksAfterTheDeadline() public {
        _delegateBoth();
        vm.warp(dTrade + 30 days);
        vm.prank(buyer);
        atom.cancel();
        _bothReturnedToOwners();
    }

    // ---- registry (B-COMP, freeze, T23) ----

    function test_B_COMP_aPendingAtomOfACompromisedInstanceCannotExecuteButCancels() public {
        _delegateBoth();
        _compromise(SERIES);
        vm.expectRevert(abi.encodeWithSelector(SettlementDeadlineGuard.InstanceCompromised.selector, SERIES));
        vm.prank(bi);
        atom.execute();

        vm.prank(seller);
        atom.cancel();
        _bothReturnedToOwners();
    }

    function test_B_COMP_recoveryStaysOpenForACompromisedInstance() public {
        _delegateBoth();
        _compromise(SERIES);
        rdNoto.setFailCancel(RD_LOCK, true);
        vm.prank(seller);
        atom.cancel();
        rdNoto.setFailCancel(RD_LOCK, false);
        vm.prank(buyer);
        atom.retryRelease(1);
        _bothReturnedToOwners();
    }

    function test_AC_13_3_aFreezeWindowRefusesExecutionButNotCancellation() public {
        vm.warp(FREEZE_START - 10);
        dTrade = FREEZE_END + 1 days;
        RestrictedAtom cumCoupon = _createDvp(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"));
        vm.warp(FREEZE_START);
        vm.expectRevert(SettlementDeadlineGuard.InsideFreezeWindow.selector);
        vm.prank(makeAddr("bi2"));
        cumCoupon.execute();
        vm.prank(makeAddr("s2"));
        cumCoupon.cancel();
    }

    /// A redemption pays only as the holding is burned: nobody but the Series' own group runs its atom.
    function test_aRedemptionAtomIsRunByTheSeriesGroupAlone() public {
        address creator = makeAddr("bi.atom.redeem-1");
        address series = registry.instance(SERIES).registration.group;
        address[] memory alone = new address[](1);
        address[] memory cancellers = new address[](1);
        (alone[0], cancellers[0]) = (creator, creator);
        RestrictedAtomFactory.Settlement memory settlement =
            _settlement(SettlementDeadlineGuard.Kind.REDEMPTION, MATURITY + 7 days);
        vm.startPrank(creator);
        vm.expectRevert(RestrictedAtomFactory.InvalidAtom.selector);
        factory.create(settlement, _legs(), _releases(), alone, cancellers);
        vm.expectRevert(RestrictedAtomFactory.InvalidAtom.selector);
        factory.create(settlement, _legs(), _releases(), _pair(series, creator), cancellers);
        alone[0] = series;
        atom = factory.create(settlement, _legs(), _releases(), alone, cancellers);
        vm.stopPrank();
        _delegateBoth();
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotExecutor.selector, creator));
        atom.execute();
        vm.prank(series);
        atom.execute();
    }

    // ---- one outcome ----

    function test_executeAfterCancelIsRefused() public {
        _delegateBoth();
        vm.prank(seller);
        atom.cancel();
        vm.expectRevert(RestrictedAtom.AtomNotPending.selector);
        vm.prank(bi);
        atom.execute();
        _bothReturnedToOwners();
    }

    function test_cancelAfterExecuteIsRefused() public {
        _delegateBoth();
        vm.prank(bi);
        atom.execute();
        vm.expectRevert(RestrictedAtom.AtomNotPending.selector);
        vm.prank(seller);
        atom.cancel();
        vm.expectRevert(RestrictedAtom.AtomNotCancelled.selector);
        vm.prank(seller);
        atom.retryRelease(0);
    }

    function test_aLegCannotCancelTheAtomFromInsideItsExecution() public {
        vm.etch(address(rdNoto), address(new ReentrantLedger()).code);
        ReentrantLedger reentrant = ReentrantLedger(address(rdNoto));
        address reentrantCanceller = address(reentrant);
        vm.prank(makeAddr("s2"));
        RestrictedAtom target = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            _pair(makeAddr("s2"), reentrantCanceller),
            _pair(makeAddr("s2"), reentrantCanceller)
        );
        atom = target;
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet);
        reentrant.createLock(RD_LOCK, buyerWallet);
        vm.prank(buyerWallet);
        reentrant.delegateLock(RD_LOCK, hex"", address(target), hex"");

        vm.prank(makeAddr("s2"));
        target.execute();
        assertEq(reentrant.reentryError(), abi.encodeWithSelector(RestrictedAtom.AtomNotPending.selector));
        assertEq(uint8(target.status()), uint8(RestrictedAtom.Status.Executed));
    }

    // ---- release isolation ----

    function test_aFailedReleaseDoesNotBlockTheOthersAndIsRetried() public {
        _delegateBoth();
        dfabiNoto.setFailCancel(DFABI_LOCK, true);
        vm.expectEmit(address(atom));
        emit RestrictedAtom.LegReleased(1, address(rdNoto), RD_LOCK);
        vm.prank(buyer);
        atom.cancel();
        (, address spender,) = dfabiNoto.locks(DFABI_LOCK);
        assertEq(spender, address(atom));

        vm.expectRevert(abi.encodeWithSelector(RestrictedAtom.NotCanceller.selector, bi));
        vm.prank(bi);
        atom.retryRelease(0);

        dfabiNoto.setFailCancel(DFABI_LOCK, false);
        vm.prank(seller);
        atom.retryRelease(0);
        _bothReturnedToOwners();
    }

    function test_cancelSkipsALegThatWasNeverDelegated() public {
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet); // the buyer never delegates
        vm.prank(seller);
        atom.cancel();
        (address owner, address spender, bool active) = dfabiNoto.locks(DFABI_LOCK);
        assertEq(spender, owner);
        assertFalse(active);
    }

    // ---- privacy ----

    /// Calldata, events and storage of an atom carry commitments and per-atom identities only: no amount, no holder,
    /// no Wallet. The trade below moves 1_500_000 units between the two Wallets.
    function test_anAtomCarriesNoAmountHolderOrWallet() public {
        uint256 amount = 1_500_000;
        vm.warp(created);
        address s = makeAddr("bri.atom.trade-2");
        address b = makeAddr("mandiri.atom.trade-2");
        address biIdentity = makeAddr("bi.atom.trade-2");
        bytes memory callData = abi.encodeCall(
            RestrictedAtomFactory.create,
            (
                _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
                _legs(),
                _releases(),
                _trio(s, b, biIdentity),
                _pair(s, b)
            )
        );

        vm.recordLogs();
        vm.record();
        vm.prank(s);
        (bool ok, bytes memory ret) = address(factory).call(callData);
        assertTrue(ok);
        RestrictedAtom created_ = abi.decode(ret, (RestrictedAtom));
        atom = created_;
        _delegateBoth();
        vm.prank(b);
        created_.execute();

        bytes32[3] memory secrets =
            [bytes32(amount), bytes32(uint256(uint160(sellerWallet))), bytes32(uint256(uint160(buyerWallet)))];
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (, bytes32[] memory writes) = vm.accesses(address(created_));
        for (uint256 s_ = 0; s_ < secrets.length; s_++) {
            _assertAbsent(callData, secrets[s_]);
            for (uint256 i = 0; i < logs.length; i++) {
                if (logs[i].emitter != address(created_) && logs[i].emitter != address(factory)) continue;
                _assertAbsent(logs[i].data, secrets[s_]);
                for (uint256 t = 0; t < logs[i].topics.length; t++) {
                    assertNotEq(logs[i].topics[t], secrets[s_]);
                }
            }
            for (uint256 w = 0; w < writes.length; w++) {
                assertNotEq(vm.load(address(created_), writes[w]), secrets[s_]);
            }
        }
    }

    function _assertAbsent(bytes memory haystack, bytes32 needle) internal pure {
        for (uint256 i = 0; i + 32 <= haystack.length; i++) {
            bytes32 word;
            assembly {
                word := mload(add(add(haystack, 32), i))
            }
            assertNotEq(word, needle);
        }
    }
}

/// A lock ledger whose `spendLock` tries to cancel the atom that is executing it.
contract ReentrantLedger is LockLedger {
    bytes public reentryError;

    function spendLock(bytes32 lockId, bytes calldata spendArgs, bytes calldata data) external override {
        try RestrictedAtom(msg.sender).cancel() {}
        catch (bytes memory reason) {
            reentryError = reason;
        }
        _onlySpender(lockId);
        locks[lockId].active = false;
        spent[lockId] = true;
        spendArgs;
        data;
    }
}
