// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {awardFingerprint} from "../src/AwardPayments.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {EntitlementBatch} from "../src/EntitlementBatch.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {COUPON, PRINCIPAL} from "../src/RdKinds.sol";
import {HookModule} from "../src/HookModule.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdServicing} from "../src/RdServicing.sol";
import {TransferLocks} from "../src/TransferLocks.sol";
import {RdCoreHookBase} from "./RdCoreHookBase.sol";

/// Coupon and principal: one funding per event, set aside for it, and one payment per Entitlement (spec §5.9, §5.10).
contract RdServicingTest is RdCoreHookBase {
    // The shared vector of apps/backend/test/commitments.test.ts.
    bytes32 constant EVENT = keccak256("SBN-SIM-001/C1");
    bytes32 constant SALT = 0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a;
    bytes32 constant BRI_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bri");
    bytes32 constant BCA_ENTITLEMENT = keccak256("SBN-SIM-001/C1/bca");
    bytes32 constant COMMITMENT = 0x21a041ffe771cf516c5a65ad29e0517530c111d53814ada5479bc9e82b661908;
    address constant BRI_PAID = address(0xb1);
    address constant BCA_PAID = address(0xb3);
    uint256 constant BRI_AMOUNT = 3_750_000_000;
    uint256 constant BCA_AMOUNT = 1_250_000_000;
    uint256 constant TOTAL = BRI_AMOUNT + BCA_AMOUNT;

    function setUp() public override {
        super.setUp();
        _deployActive();
        _setEligible(BRI_PAID, true);
        _setEligible(BCA_PAID, true);
    }

    function _list() internal pure returns (EntitlementBatch.Entitlement[] memory list) {
        list = new EntitlementBatch.Entitlement[](2);
        list[0] = EntitlementBatch.Entitlement(BRI_ENTITLEMENT, BRI_PAID, BRI_AMOUNT);
        list[1] = EntitlementBatch.Entitlement(BCA_ENTITLEMENT, BCA_PAID, BCA_AMOUNT);
    }

    function _fundEvent(bytes32 eventId, bytes32 kind, uint256 amount) internal {
        _register(eventId, kind, treasury, amount, eventId);
        _transition(notary, _mintCall(minter, treasury, amount, eventId));
    }

    function _authorize(bytes32 commitment, EntitlementBatch.Entitlement[] memory list) internal {
        vm.prank(servicer);
        servicing.authorize(EVENT, SALT, commitment, list);
    }

    function _ready(bytes32 kind) internal {
        _fundEvent(EVENT, kind, TOTAL);
        _authorize(COMMITMENT, _list());
    }

    function _key(bytes32 entitlementId) internal view returns (bytes memory) {
        return abi.encode(servicing.paymentKey(entitlementId, SALT));
    }

    function _pay(address to, uint256 amount, bytes32 entitlementId) internal view returns (bytes memory) {
        return _transferCall(treasury, treasury, to, amount, _key(entitlementId));
    }

    function _status(bytes32 entitlementId) internal view returns (RdServicing.AuthorizationStatus) {
        return servicing.paymentAuthorization(entitlementId).status;
    }

    function _assertStatus(bytes32 entitlementId, RdServicing.AuthorizationStatus expected) internal view {
        assertEq(uint8(_status(entitlementId)), uint8(expected));
    }

    // ---- Funding ----

    function test_aFundingIsMintedOnceAndSetAsideForItsEvent() public {
        _fundEvent(EVENT, COUPON, TOTAL);
        assertEq(hook.balanceOf(treasury), TOTAL);
        assertEq(servicing.reservedOf(treasury), TOTAL);
        RdServicing.Funding memory f = servicing.funding(EVENT);
        assertEq(f.kind, COUPON);
        assertEq(f.wallet, treasury);
        assertEq(f.reserved, TOTAL);
        _register("second", COUPON, treasury, TOTAL, EVENT);
        _refused(notary, _mintCall(minter, treasury, TOTAL, "second"), _err(RdServicing.AlreadyFunded.selector));
    }

    /// No bank limit and no closed market holds up a coupon or principal, funding included.
    function test_limitsAndAClosedMarketHoldUpNoEvent() public {
        _setLimit(RdPolicy.LimitType.ISSUANCE, 0, SEN);
        _setLimit(RdPolicy.LimitType.TRANSFER, 0, SEN);
        _setLimit(RdPolicy.LimitType.HOLDING, 0, SEN);
        _setMarketOpen(false);
        _ready(COUPON);
        _transition(notary, _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT));
        assertEq(hook.balanceOf(BRI_PAID), BRI_AMOUNT);
    }

    /// A lock that pays principal also names the holding it ends, so that the hook of that Series can ask on Besu.
    function test_aPrincipalLockRecordsWhichEntitlementOfWhichSeriesItPays() public {
        _ready(PRINCIPAL);
        address series = makeAddr("series noto");
        bytes memory data = abi.encode(servicing.paymentKey(BRI_ENTITLEMENT, SALT), series, BRI_ENTITLEMENT, SALT);
        _lockAndDelegate(LOCK, treasury, BRI_PAID, BRI_AMOUNT, data);
        bytes32 fingerprint = awardFingerprint(treasury, BRI_PAID, BRI_AMOUNT, series, BRI_ENTITLEMENT, SALT);
        assertEq(payments.payments(RD, fingerprint), LOCK);
        _settle(LOCK, BRI_PAID, BRI_AMOUNT);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
    }

    /// A bank that lost its eligibility is still repaid its principal; a frozen one waits, and its RD stays set aside.
    function test_principalIsRepaidToABankThatLostItsEligibility() public {
        _ready(PRINCIPAL);
        _setEligible(BRI_PAID, false);
        _setFrozen(BRI_PAID, true);
        bytes memory pay = _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT);
        _refused(notary, pay, abi.encodeWithSelector(RdPolicy.WalletFrozen.selector, BRI_PAID));
        assertEq(servicing.reservedOf(treasury), TOTAL);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.AUTHORIZED);
        _setFrozen(BRI_PAID, false);
        _transition(notary, pay);
        assertEq(hook.balanceOf(BRI_PAID), BRI_AMOUNT);
    }

    function test_aCouponWaitsForAnEligibleWallet() public {
        _ready(COUPON);
        _setEligible(BRI_PAID, false);
        _refused(
            notary,
            _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT),
            abi.encodeWithSelector(RdPolicy.NotEligible.selector, BRI_PAID)
        );
    }

    // ---- Authorizations ----

    function _refusedList(EntitlementBatch.Entitlement[] memory list, bytes4 err) internal {
        bytes32 commitment = _commitmentOf(EVENT, list);
        vm.expectRevert(err);
        _authorize(commitment, list);
    }

    /// What the Series' module would register for this list, computed here with the typed-data of spec §5.9 step 5.
    function _commitmentOf(bytes32 eventId, EntitlementBatch.Entitlement[] memory list)
        internal
        view
        returns (bytes32)
    {
        bytes32[] memory hashes = new bytes32[](list.length);
        for (uint256 i; i < list.length; i++) {
            hashes[i] = keccak256(
                abi.encode(
                    keccak256("Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)"),
                    list[i].entitlementId,
                    list[i].beneficiary,
                    list[i].amount
                )
            );
        }
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RD-v2"),
                keccak256("1"),
                chainId,
                address(uint160(uint256(keccak256("RD-v2.EntitlementBatch"))))
            )
        );
        bytes32 batch = keccak256(
            abi.encode(
                keccak256(
                    "EntitlementBatch(uint16 schemaVersion,bytes32 eventId,Entitlement[] entitlements,bytes32 salt)Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)"
                ),
                uint16(1),
                eventId,
                keccak256(abi.encodePacked(hashes)),
                SALT
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, batch));
    }

    function test_theListProducesTheSharedCommitmentAndTheFundedTotal() public {
        assertEq(_commitmentOf(EVENT, _list()), COMMITMENT);
        // The shared vector of the backend (test/commitments.test.ts).
        assertEq(
            servicing.paymentKey(BRI_ENTITLEMENT, SALT),
            0xf2840d50c5e15d4ddc4aaa966663ad6907089e1a91b93001b16e384d27f219db
        );
        vm.expectRevert(RdServicing.NotFunded.selector);
        _authorize(COMMITMENT, _list());
        _fundEvent(EVENT, COUPON, TOTAL);

        EntitlementBatch.Entitlement[] memory list = _list();
        list[0].amount += SEN;
        vm.expectRevert(RdServicing.InvalidCommitment.selector);
        _authorize(COMMITMENT, list);
        _refusedList(list, RdServicing.FundingMismatch.selector);

        _authorize(COMMITMENT, _list());
        assertEq(servicing.funding(EVENT).commitment, COMMITMENT);
        vm.expectRevert(RdServicing.AlreadyAuthorized.selector);
        _authorize(COMMITMENT, _list());
    }

    function test_aListNamesEachPayableBeneficiaryOnce() public {
        _fundEvent(EVENT, COUPON, TOTAL);
        bytes4 err = RdServicing.InvalidEntitlements.selector;
        EntitlementBatch.Entitlement[] memory list = _list();
        (list[0], list[1]) = (list[1], list[0]); // not sorted
        _refusedList(list, err);
        list = _list();
        list[1].entitlementId = list[0].entitlementId;
        _refusedList(list, err);
        address[4] memory unpayable = [address(0), treasury, minter, makeAddr("a wallet of the servicer")];
        for (uint256 i; i < unpayable.length; i++) {
            list = _list();
            list[0].beneficiary = unpayable[i];
            _refusedList(list, err);
        }
        list = _list();
        (list[0].amount, list[1].amount) = (BRI_AMOUNT + 1, BCA_AMOUNT - 1); // not whole sen
        _refusedList(list, err);
        (list[0].amount, list[1].amount) = (TOTAL, 0);
        _refusedList(list, err);
    }

    /// What BI owes a bank does not end with its eligibility.
    function test_aWalletThatLostItsEligibilityIsStillListed() public {
        _setEligible(BRI_PAID, false);
        _ready(PRINCIPAL);
        _transition(notary, _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT));
        assertEq(hook.balanceOf(BRI_PAID), BRI_AMOUNT);
    }

    function test_anEntitlementIsPaidUnderOneEventOnly() public {
        _ready(COUPON);
        bytes32 other = keccak256("another event");
        _fundEvent(other, COUPON, TOTAL);
        bytes32 commitment = _commitmentOf(other, _list());
        vm.prank(servicer);
        vm.expectRevert(RdServicing.AlreadyAuthorized.selector);
        servicing.authorize(other, SALT, commitment, _list());
    }

    function test_onlyTheServicerAuthorizes() public {
        _fundEvent(EVENT, COUPON, TOTAL);
        address[3] memory others = [policyAdmin, minter, treasury];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(HookModule.Unauthorized.selector);
            servicing.authorize(EVENT, SALT, COMMITMENT, _list());
        }
    }

    function test_theCommitmentIsForTheConfiguredChain() public {
        chainId = 31337;
        super.setUp();
        _deployActive();
        _fundEvent(EVENT, COUPON, TOTAL);
        vm.expectRevert(RdServicing.InvalidCommitment.selector);
        _authorize(COMMITMENT, _list());
        vm.expectRevert(HookModule.Unauthorized.selector);
        new RdServicing(hook, treasury, 0);
        vm.expectRevert(HookModule.Unauthorized.selector);
        new RdServicing(hook, minter, chainId);
    }

    // ---- Payments by transfer ----

    function test_aPaymentUsesItsAuthorizationOnce() public {
        _ready(COUPON);
        bytes memory pay = _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT);
        _transition(notary, pay);
        assertEq(hook.balanceOf(BRI_PAID), BRI_AMOUNT);
        assertEq(servicing.reservedOf(treasury), BCA_AMOUNT);
        assertEq(servicing.funding(EVENT).reserved, BCA_AMOUNT);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
        _refused(notary, pay, _err(RdServicing.PaymentNotAuthorized.selector));
    }

    function test_aPaymentIsExactlyTheAuthorizedOne() public {
        _ready(COUPON);
        bytes memory err = _err(RdServicing.AuthorizationMismatch.selector);
        _refused(notary, _pay(BCA_PAID, BRI_AMOUNT, BRI_ENTITLEMENT), err);
        _refused(notary, _pay(BRI_PAID, BRI_AMOUNT - SEN, BRI_ENTITLEMENT), err);
        bytes memory key = _key(BRI_ENTITLEMENT);
        _refused(notary, _transferCall(operator, treasury, BRI_PAID, BRI_AMOUNT, key), err);
        _refused(notary, _transferCall(bri, bri, BRI_PAID, BRI_AMOUNT, key), err);
    }

    function test_theTreasuryPaysNothingWithoutAnAuthorization() public {
        _fund(bri, RP);
        _transition(notary, _transferCall(bri, bri, treasury, RP, ""));
        _ready(COUPON);
        bytes memory err = _err(RdServicing.PaymentNotAuthorized.selector);
        _refused(notary, _transferCall(treasury, treasury, BRI_PAID, RP, ""), err);
        _refused(notary, _transferCall(treasury, treasury, BRI_PAID, RP, abi.encode("unknown")), err);
        _refused(notary, _lockCall(LOCK, treasury, BRI_PAID, RP, ""), err);
        _refused(notary, _burnLockCall(LOCK, treasury, TOTAL), _err(RdCoreHook.ReservedFunds.selector));
    }

    /// T19-A: a payment Besu refused leaves its authorization unused.
    function test_aRefusedPaymentLeavesItsAuthorizationUnused() public {
        _ready(COUPON);
        bytes memory pay = _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT);
        vm.warp(block.timestamp + 601);
        _refused(notary, pay, _err(LeaseGuard.LeaseLapsed.selector));
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.AUTHORIZED);
        assertEq(servicing.reservedOf(treasury), TOTAL);
    }

    // ---- Payments by lock, for a payment against the burn of the securities ----

    function _lockPayment() internal {
        _lockAndDelegate(LOCK, treasury, BRI_PAID, BRI_AMOUNT, _key(BRI_ENTITLEMENT));
    }

    function test_aLockReservesItsAuthorizationAndTheSpendUsesItUp() public {
        _ready(PRINCIPAL);
        _fund(bri, TOTAL);
        _transition(notary, _transferCall(bri, bri, treasury, TOTAL, "")); // free RD to try a second payment with
        _lockPayment();
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.RESERVED);
        assertEq(servicing.paymentAuthorization(BRI_ENTITLEMENT).lockId, LOCK);
        assertEq(servicing.reservedOf(treasury), BCA_AMOUNT);
        _refused(
            notary,
            _lockCall("lock 2", treasury, BRI_PAID, BRI_AMOUNT, _key(BRI_ENTITLEMENT)),
            _err(RdServicing.PaymentNotAuthorized.selector)
        );
        _settle(LOCK, BRI_PAID, BRI_AMOUNT);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
        assertEq(hook.balanceOf(BRI_PAID), BRI_AMOUNT);
    }

    function test_aReturnedLockFreesItsAuthorizationForANewAttempt() public {
        _ready(PRINCIPAL);
        _lockPayment();
        _settle(LOCK, treasury, BRI_AMOUNT);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.RELEASED);
        assertEq(servicing.reservedOf(treasury), TOTAL);
        assertEq(servicing.funding(EVENT).reserved, TOTAL);
        _transition(notary, _lockCall("lock 2", treasury, BRI_PAID, BRI_AMOUNT, _key(BRI_ENTITLEMENT)));
        // The treasury may take back a lock that never reached an atom.
        _transition(notary, _backCall(treasury, "lock 2", treasury, BRI_AMOUNT));
        _transition(notary, _delegateCall(treasury, "lock 2", treasury));
        _transition(notary, _settledCall("lock 2", _to(treasury, BRI_AMOUNT)));
        _transition(notary, _pay(BRI_PAID, BRI_AMOUNT, BRI_ENTITLEMENT));
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
    }

    // ---- A correction of a payment's lock ----

    function _correct(TransferLocks.Adjustment[] memory a) internal {
        _onNoto(LOCK, false);
        bytes32[] memory locks = new bytes32[](1);
        locks[0] = LOCK;
        _transition(recovery, abi.encodeCall(CoreHook.correctMirror, (locks, a, INSTRUCTION)));
    }

    function test_aCorrectionThatReturnsThePaymentFreesItsAuthorization() public {
        _ready(PRINCIPAL);
        _lockPayment();
        TransferLocks.Adjustment[] memory a = new TransferLocks.Adjustment[](1);
        a[0] = TransferLocks.Adjustment(treasury, 3_750_000_000);
        _correct(a);
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.RELEASED);
        assertEq(servicing.reservedOf(treasury), TOTAL);
    }

    function test_aPaidOrUnclearCorrectionUsesTheAuthorizationUp() public {
        for (uint256 i; i < 2; i++) {
            if (i > 0) setUp();
            _ready(PRINCIPAL);
            _lockPayment();
            TransferLocks.Adjustment[] memory a = new TransferLocks.Adjustment[](1 + i);
            a[0] = TransferLocks.Adjustment(BRI_PAID, 3_750_000_000);
            if (i > 0) a[1] = TransferLocks.Adjustment(treasury, 3_750_000_000);
            _correct(a);
            _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
        }
    }

    /// One credit to the treasury explains the return of one lock, not of two.
    function test_oneReturnFreesOneAuthorizationOnly() public {
        EntitlementBatch.Entitlement[] memory list = _list();
        (list[0].amount, list[1].amount) = (TOTAL / 2, TOTAL / 2);
        _fundEvent(EVENT, PRINCIPAL, TOTAL);
        _authorize(_commitmentOf(EVENT, list), list);
        _lockAndDelegate(LOCK, treasury, BRI_PAID, TOTAL / 2, _key(BRI_ENTITLEMENT));
        _lockAndDelegate("lock 2", treasury, BCA_PAID, TOTAL / 2, _key(BCA_ENTITLEMENT));
        _onNoto(LOCK, false);
        _onNoto("lock 2", false);
        bytes32[] memory locks = new bytes32[](2);
        (locks[0], locks[1]) = (LOCK, "lock 2");
        TransferLocks.Adjustment[] memory a = new TransferLocks.Adjustment[](1);
        a[0] = TransferLocks.Adjustment(treasury, 2_500_000_000);
        _transition(recovery, abi.encodeCall(CoreHook.correctMirror, (locks, a, INSTRUCTION)));
        _assertStatus(BRI_ENTITLEMENT, RdServicing.AuthorizationStatus.RELEASED);
        _assertStatus(BCA_ENTITLEMENT, RdServicing.AuthorizationStatus.CONSUMED);
    }

    /// The payments of an event are final once authorized: a second list would pay other beneficiaries from the same RD.
    function test_anEventIsAuthorizedOnce() public {
        _ready(COUPON);
        EntitlementBatch.Entitlement[] memory other = _list();
        (other[0].entitlementId, other[1].entitlementId) = (bytes32(uint256(1)), bytes32(uint256(2)));
        _refusedList(other, RdServicing.AlreadyAuthorized.selector);
    }

    function test_onlyTheHookReservesAndSettles() public {
        vm.startPrank(servicer);
        vm.expectRevert(HookModule.Unauthorized.selector);
        servicing.reserve(EVENT, COUPON, treasury, TOTAL);
        vm.expectRevert(HookModule.Unauthorized.selector);
        servicing.settlePayment(LOCK, false);
        vm.stopPrank();
    }
}
