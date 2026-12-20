// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "../src/AssetRegistry.sol";
import {AwardPayments, awardFingerprint} from "../src/AwardPayments.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {RestrictedAtomFactory} from "../src/RestrictedAtomFactory.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {LockLedger, RestrictedAtomBase} from "./RestrictedAtomBase.sol";

/// Which RD lock pays an Award, as both hooks ask it on Besu.
contract AwardPaymentsTest is RestrictedAtomBase {
    bytes32 constant RD_INSTANCE = keccak256("rd with a lock ledger");
    bytes32 constant FINGERPRINT = keccak256("payment");
    address rdGroup = makeAddr("rd group");

    AwardPayments payments;

    function setUp() public override {
        super.setUp();
        payments = new AwardPayments(registry);
        vm.startPrank(registrar);
        registry.register(
            RD_INSTANCE,
            AssetRegistry.Registration("RD-2", "", "", "1", "cid", "rd/1", address(rdNoto), rdGroup, makeAddr("h"))
        );
        vm.stopPrank();
        _admit(registry, address(factory));
    }

    /// The bank hands its RD lock to the atom: the RD hook records it in the same transaction.
    function _pay(RestrictedAtom to, bytes32 fingerprint) internal {
        vm.prank(rdGroup);
        payments.recordPayment(RD_INSTANCE, address(to), RD_LOCK, fingerprint);
        rdNoto.createLock(RD_LOCK, buyerWallet);
        vm.prank(buyerWallet);
        rdNoto.delegateLock(RD_LOCK, hex"", address(to), hex"");
    }

    function _refused(address to, bytes32 fingerprint) internal {
        vm.expectRevert(AwardPayments.NotPaid.selector);
        payments.requirePaid(RD_INSTANCE, to, fingerprint);
    }

    function test_anAtomThatSpendsTheRecordedLockIsPaid() public {
        _pay(atom, FINGERPRINT);
        payments.requirePaid(RD_INSTANCE, address(atom), FINGERPRINT);
    }

    function test_anotherFingerprintIsNotPaid() public {
        _pay(atom, FINGERPRINT);
        _refused(address(atom), keccak256("one sen less"));
    }

    function test_aRecordedLockNotYetHandedOverIsNotPaid() public {
        vm.prank(rdGroup);
        payments.recordPayment(RD_INSTANCE, address(atom), RD_LOCK, FINGERPRINT);
        _refused(address(atom), FINGERPRINT);
        rdNoto.createLock(RD_LOCK, buyerWallet);
        _refused(address(atom), FINGERPRINT);
    }

    function test_theLockMustBeInThisAtom() public {
        _pay(atom, FINGERPRINT);
        _refused(address(_createDvp(makeAddr("s2"), makeAddr("b2"), makeAddr("bi2"))), FINGERPRINT);
    }

    function test_aPaymentSpentOnceNeverPaysAgain() public {
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet);
        _pay(atom, FINGERPRINT);
        vm.prank(seller);
        atom.execute();
        _refused(address(atom), FINGERPRINT);
    }

    function test_anAtomThatHoldsTheLockButNeverSpendsItIsNotPaid() public {
        RestrictedAtom.Operation[] memory securitiesOnly = new RestrictedAtom.Operation[](1);
        securitiesOnly[0] = _legs()[0];
        address[] memory parties = _pair(makeAddr("s2"), makeAddr("b2"));
        vm.prank(parties[0]);
        RestrictedAtom idle = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade), securitiesOnly, _releases(), parties, parties
        );
        _pay(idle, FINGERPRINT);
        _refused(address(idle), FINGERPRINT);
    }

    function test_anAtomThatSpendsAnotherRdLockIsNotPaid() public {
        RestrictedAtom.Operation[] memory legs = new RestrictedAtom.Operation[](1);
        legs[0] = RestrictedAtom.Operation(
            address(rdNoto), abi.encodeCall(LockLedger.spendLock, (keccak256("one sen"), hex"b0b0", hex""))
        );
        address[] memory parties = _pair(makeAddr("s2"), makeAddr("b2"));
        vm.prank(parties[0]);
        RestrictedAtom other = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade), legs, _releases(), parties, parties
        );
        _pay(other, FINGERPRINT);
        _refused(address(other), FINGERPRINT);
    }

    function test_aLegOnAnotherTokenWithTheSameLockIdIsNotPaid() public {
        RestrictedAtom.Operation[] memory legs = new RestrictedAtom.Operation[](1);
        legs[0] = RestrictedAtom.Operation(
            address(dfabiNoto), abi.encodeCall(LockLedger.spendLock, (RD_LOCK, hex"b0b0", hex""))
        );
        address[] memory parties = _pair(makeAddr("s2"), makeAddr("b2"));
        vm.prank(parties[0]);
        RestrictedAtom lookalike = factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade), legs, _releases(), parties, parties
        );
        _pay(lookalike, FINGERPRINT);
        _refused(address(lookalike), FINGERPRINT);
    }

    function test_onlyTheInstancesOwnGroupRecords() public {
        vm.expectRevert(AwardPayments.Unauthorized.selector);
        payments.recordPayment(RD_INSTANCE, address(atom), RD_LOCK, FINGERPRINT);
        // The group of another instance cannot record for this one, nor an unregistered id for anyone.
        vm.prank(makeAddr("RD group"));
        vm.expectRevert(AwardPayments.Unauthorized.selector);
        payments.recordPayment(RD_INSTANCE, address(atom), RD_LOCK, FINGERPRINT);
        vm.prank(address(0));
        vm.expectRevert(AwardPayments.Unauthorized.selector);
        payments.recordPayment(keccak256("none"), address(atom), RD_LOCK, FINGERPRINT);
    }

    function test_aPaymentOnAnotherRdInstanceIsNotPaid() public {
        _pay(atom, FINGERPRINT);
        vm.expectRevert(AwardPayments.NotPaid.selector);
        payments.requirePaid(RD, address(atom), FINGERPRINT);
    }

    function test_onlyAnAdmittedFactorysAtomRecordsOrIsPaid() public {
        bytes memory unknown = abi.encodeWithSelector(AssetRegistry.UnknownSettlementContract.selector, outsider);
        vm.prank(rdGroup);
        vm.expectRevert(unknown);
        payments.recordPayment(RD_INSTANCE, outsider, RD_LOCK, FINGERPRINT);
        vm.expectRevert(unknown);
        payments.requirePaid(RD_INSTANCE, outsider, FINGERPRINT);
    }

    function test_theFingerprintBindsEveryTerm() public view {
        address payer = buyerWallet;
        address payee = sellerWallet;
        bytes32 award = keccak256("award");
        bytes32 salt = keccak256("salt");
        bytes32 print = awardFingerprint(payer, payee, 95, address(dfabiNoto), award, salt);
        assertTrue(print != awardFingerprint(payee, payee, 95, address(dfabiNoto), award, salt));
        assertTrue(print != awardFingerprint(payer, payer, 95, address(dfabiNoto), award, salt));
        assertTrue(print != awardFingerprint(payer, payee, 94, address(dfabiNoto), award, salt));
        assertTrue(print != awardFingerprint(payer, payee, 95, address(rdNoto), award, salt));
        assertTrue(print != awardFingerprint(payer, payee, 95, address(dfabiNoto), salt, salt));
        assertTrue(print != awardFingerprint(payer, payee, 95, address(dfabiNoto), award, award));
    }
}
