// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Test.sol";
import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {AwardPayments, awardFingerprint} from "../src/AwardPayments.sol";
import {CashflowModule} from "../src/CashflowModule.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {DfabiCoreHook} from "../src/DfabiCoreHook.sol";
import {EntitlementBatch} from "../src/EntitlementBatch.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {MandateGuard} from "../src/MandateGuard.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {RestrictedAtomFactory} from "../src/RestrictedAtomFactory.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {GuardFixture} from "./GuardFixture.sol";
import {LockLedger} from "./RestrictedAtomBase.sol";

/// One Series with its module, beside real atoms, guards and payment records on Besu; only the two Noto tokens are stood in
/// for: `rdNoto` by a lock ledger, the Series' own by an address. `_transition` stands in for Pente: it runs one private
/// call and replays every `PenteExternalCall` the hook emits from the group address; one that fails reverts all of it.
abstract contract DfabiCoreHookBase is GuardFixture {
    bytes4 constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_CREATE_LOCK = ILockableCapability.createLock.selector;
    bytes4 constant NOTO_UPDATE_LOCK = ILockableCapability.updateLock.selector;
    bytes4 constant NOTO_DELEGATE_LOCK = ILockableCapability.delegateLock.selector;

    uint256 constant ONE = 1e18;
    uint256 constant RP = 10_000;
    uint256 constant DENOMINATION = 1_000_000 * RP;
    uint256 constant CAP = 100 * DENOMINATION;
    bytes32 constant TRANCHE = keccak256("SRBI-2027-01/T1");
    bytes32 constant INSTRUCTION = "instruction";
    bytes32 constant SALT = "salt";
    bytes32 constant LOCK = keccak256("lock 1");
    bytes32 constant MATURITY_EVENT = "maturity";
    uint64 constant NOW = 500_000; // trading time: before the freeze window and the cutoff
    uint64 constant DEADLINE = NOW + 300; // the day's settlement ends inside the lease

    address deployer = makeAddr("deployment identity");
    address notary = makeAddr("series.notary");
    address policyAdmin = makeAddr("bi.policy.admin");
    address recovery = makeAddr("bi.recovery");
    address minter = makeAddr("bi.dfabi.minter");
    address servicer = makeAddr("bi.coupon.servicer");
    address redeemer = makeAddr("bi.dfabi.redemption");
    address treasury = makeAddr("bi.rd.treasury");
    address bri = makeAddr("bri.dfabi.holding");
    address mandiri = makeAddr("mandiri.dfabi.holding");
    address briRd = makeAddr("bri.rd.settlement");
    address mandiriRd = makeAddr("mandiri.rd.settlement");
    address group;
    address noto;
    address rdGroup;

    LeaseGuard lease;
    MandateGuard mandates;
    AwardPayments payments;
    RestrictedAtomFactory factory;
    LockLedger rdNoto;
    DfabiCoreHook hook;
    CashflowModule module;
    uint256 atoms;

    function setUp() public virtual override {
        vm.warp(NOW);
        rdNoto = new LockLedger();
        super.setUp();
        (group, noto, rdGroup) = (makeAddr("SRBI-2027-01 group"), makeAddr("SRBI-2027-01 noto"), makeAddr("RD group"));
        vm.etch(makeAddr("RD noto"), address(rdNoto).code);
        rdNoto = LockLedger(makeAddr("RD noto"));
        lease = new LeaseGuard(registry);
        mandates = new MandateGuard();
        payments = new AwardPayments(registry);
        factory = new RestrictedAtomFactory(guard);
        _admit(registry, address(factory));
        _renew();
        vm.startPrank(deployer);
        hook = new DfabiCoreHook(_configuration());
        module = new CashflowModule(hook, treasury, 1337);
        hook.bindNoto(noto);
        hook.installModule(address(module));
        vm.stopPrank();
    }

    function _configuration() internal view returns (DfabiCoreHook.Configuration memory) {
        return DfabiCoreHook.Configuration({
            common: CoreHook.Common({
                notary: notary,
                policyAdmin: policyAdmin,
                approver: approver,
                keyRecovery: keyRecovery,
                recovery: recovery,
                registry: address(registry),
                leaseGuard: address(lease),
                mandateGuard: address(mandates),
                awardPayments: address(payments),
                instanceId: SERIES
            }),
            minter: minter,
            servicer: servicer,
            redeemer: redeemer,
            guard: address(guard),
            rdInstance: RD,
            denomination: DENOMINATION
        });
    }

    function _renew() internal {
        vm.prank(leaseKeeper);
        lease.renew(600);
    }

    /// An active Series with one Tranche, an open market and two eligible banks.
    function _deployTradable() internal {
        vm.prank(policyAdmin);
        hook.initializePolicy(1);
        _transition(deployer, abi.encodeCall(CoreHook.activate, ()));
        vm.prank(policyAdmin);
        module.approveTranche(TRANCHE, CAP, INSTRUCTION);
        _setEligible(bri, true);
        _setEligible(mandiri, true);
        _setPayee(bri, briRd);
        _setPayee(mandiri, mandiriRd);
        _policy(abi.encodeCall(DfabiCoreHook.setMarketOpen, (_next(), INSTRUCTION, true)));
    }

    // ---- Pente ----

    function _transition(address caller, bytes memory privateCall) internal {
        vm.recordLogs();
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(hook).call(privateCall);
        if (!ok) _bubble(ret);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] != IPenteExternalCall.PenteExternalCall.selector) continue;
            assertEq(logs[i].emitter, address(hook)); // no module calls Besu by itself
            address to = address(uint160(uint256(logs[i].topics[1])));
            if (to == noto) continue;
            vm.prank(group);
            (ok, ret) = to.call(abi.decode(logs[i].data, (bytes)));
            if (!ok) _bubble(ret);
        }
    }

    function transitionThroughPente(address caller, bytes memory privateCall) external {
        _transition(caller, privateCall);
    }

    /// Expects the whole transition to revert with `err`.
    function _refused(address caller, bytes memory privateCall, bytes memory err) internal {
        vm.expectRevert(err);
        this.transitionThroughPente(caller, privateCall);
    }

    function _bubble(bytes memory ret) internal pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }

    function _err(bytes4 selector) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(selector);
    }

    function _prepared(bytes4 selector) internal view returns (INotoHooks.PreparedTransaction memory) {
        return INotoHooks.PreparedTransaction({contractAddress: noto, encodedCall: abi.encodePacked(selector, "args")});
    }

    function _to(address to, uint256 amount) internal pure returns (INotoHooks.UnlockRecipient[] memory r) {
        r = new INotoHooks.UnlockRecipient[](1);
        r[0] = INotoHooks.UnlockRecipient(to, amount);
    }

    function _nobody() internal pure returns (INotoHooks.UnlockRecipient[] memory) {
        return new INotoHooks.UnlockRecipient[](0);
    }

    // ---- The Noto entry points, as the notary sends them ----

    function _transferCall(address from, address to, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(DfabiCoreHook.onTransfer, (from, from, to, amount, "", _prepared(NOTO_TRANSFER)));
    }

    function _lockCall(bytes32 id, address from, address to, uint256 amount, bytes32 purpose)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(
            DfabiCoreHook.onCreateTransferLock,
            (from, id, from, amount, _to(to, amount), abi.encode(purpose), _prepared(NOTO_CREATE_LOCK))
        );
    }

    function _backCall(address sender, bytes32 id, address to, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(CoreHook.onPrepareUnlock, (sender, id, _to(to, amount), "", _prepared(NOTO_UPDATE_LOCK)));
    }

    function _delegateCall(address sender, bytes32 id, address delegate) internal view returns (bytes memory) {
        return abi.encodeCall(DfabiCoreHook.onDelegateLock, (sender, id, delegate, _prepared(NOTO_DELEGATE_LOCK)));
    }

    function _settledCall(bytes32 id, INotoHooks.UnlockRecipient[] memory to) internal view returns (bytes memory) {
        return abi.encodeCall(CoreHook.handleDelegateUnlock, (notary, id, to, ""));
    }

    function _mintLockCall(bytes32 id, bytes32 awardId, address to, uint256 nominal)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(
            DfabiCoreHook.onCreateMintLock,
            (minter, id, _to(to, nominal), abi.encode(awardId), _prepared(NOTO_CREATE_LOCK))
        );
    }

    /// Whether Noto still has the lock: what the startup barrier asks on Besu.
    function _onNoto(bytes32 id, bool open) internal {
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (id)), abi.encode(open));
    }

    // ---- Atoms ----

    /// An atom that spends one RD lock; a redemption's is run by the Series' group alone.
    function _atom(SettlementDeadlineGuard.Kind kind, bytes32 rdLock, uint64 deadline) internal returns (address) {
        address creator = makeAddr(string.concat("bi.atom.", vm.toString(atoms++)));
        RestrictedAtom.Operation[] memory legs = new RestrictedAtom.Operation[](1);
        legs[0] = RestrictedAtom.Operation(address(rdNoto), abi.encodeCall(LockLedger.spendLock, (rdLock, "", "")));
        address[] memory executors = new address[](1);
        executors[0] = kind == SettlementDeadlineGuard.Kind.REDEMPTION ? group : creator;
        address[] memory cancellers = new address[](1);
        cancellers[0] = creator;
        vm.prank(creator);
        return address(
            factory.create(
                RestrictedAtomFactory.Settlement(kind, SERIES, RD, deadline, "commitment"),
                legs,
                new RestrictedAtom.CancelOperation[](0),
                executors,
                cancellers
            )
        );
    }

    /// The RD hook's part: `payer` locked RD for `payee` and hands the lock to the atom.
    function _pay(address atom, bytes32 rdLock, address payer, address payee, uint256 amount, bytes32 id) internal {
        rdNoto.createLock(rdLock, address(this));
        rdNoto.delegateLock(rdLock, "", atom, "");
        vm.prank(rdGroup);
        payments.recordPayment(RD, atom, rdLock, awardFingerprint(payer, payee, amount, noto, id, SALT));
    }

    // ---- Awards ----

    function _terms(address winner, address payer, uint256 nominal)
        internal
        pure
        returns (DfabiCoreHook.AwardTerms memory)
    {
        return DfabiCoreHook.AwardTerms(TRANCHE, winner, payer, nominal, nominal / 100 * 95, SALT, DEADLINE);
    }

    function _approvedAward(bytes32 awardId, DfabiCoreHook.AwardTerms memory terms) internal {
        vm.prank(policyAdmin);
        hook.proposeAward(awardId, terms, INSTRUCTION);
        vm.prank(approver);
        hook.approveAward(awardId, keccak256(abi.encode(terms)), INSTRUCTION);
    }

    /// The whole way: two officers, the mint-lock, the payment, the atom.
    function _issue(bytes32 awardId, address winner, address payer, uint256 nominal) internal {
        bytes32 id = keccak256(abi.encode("mint", awardId));
        bytes32 rdLock = keccak256(abi.encode("rd", awardId));
        DfabiCoreHook.AwardTerms memory t = _terms(winner, payer, nominal);
        _approvedAward(awardId, t);
        _transition(notary, _mintLockCall(id, awardId, winner, nominal));
        _onNoto(id, true);
        address atom = _atom(SettlementDeadlineGuard.Kind.PRIMARY, rdLock, DEADLINE);
        _pay(atom, rdLock, payer, treasury, t.cash, awardId);
        _transition(notary, _delegateCall(minter, id, atom));
        _transition(notary, _settledCall(id, _to(winner, nominal)));
    }

    // ---- BI ----

    function _next() internal view returns (uint256) {
        return hook.policyVersion() + 1;
    }

    function _policy(bytes memory change) internal {
        vm.prank(policyAdmin);
        (bool ok, bytes memory ret) = address(hook).call(change);
        if (!ok) _bubble(ret);
    }

    function _setEligible(address wallet, bool eligible) internal {
        _policy(abi.encodeCall(DfabiCoreHook.setEligible, (_next(), INSTRUCTION, wallet, eligible)));
    }

    function _setFrozen(address wallet, bool frozen) internal {
        _policy(abi.encodeCall(DfabiCoreHook.setFrozen, (_next(), INSTRUCTION, wallet, frozen)));
    }

    function _setPaused(bool paused) internal {
        _policy(abi.encodeCall(DfabiCoreHook.setPaused, (_next(), INSTRUCTION, paused)));
    }

    function _setPayee(address holder, address rdWallet) internal {
        vm.prank(policyAdmin);
        module.setPayee(holder, rdWallet, INSTRUCTION);
    }

    function _setSuspended(address wallet, bool suspended) internal {
        vm.prank(policyAdmin);
        module.setSuspended(wallet, suspended, INSTRUCTION);
    }

    function _moveUnits(address wallet, bytes32 from, bytes32 to, uint256 amount) internal {
        _policy(abi.encodeCall(DfabiCoreHook.moveUnits, (_next(), INSTRUCTION, wallet, from, to, amount)));
    }

    function _setStatus(AssetRegistry.Status to) internal {
        vm.prank(policyAdmin);
        hook.setStatus(to, INSTRUCTION);
    }

    // ---- Cash-flow events ----

    function _list(address a, uint256 amountA, address b, uint256 amountB)
        internal
        pure
        returns (EntitlementBatch.Entitlement[] memory list)
    {
        list = new EntitlementBatch.Entitlement[](2);
        list[0] = EntitlementBatch.Entitlement(bytes32(uint256(1)), a, amountA);
        list[1] = EntitlementBatch.Entitlement(bytes32(uint256(2)), b, amountB);
    }

    function commitmentOf(bytes32 eventId, EntitlementBatch.Entitlement[] calldata list)
        external
        pure
        returns (bytes32)
    {
        return EntitlementBatch.commitment(EntitlementBatch.domainSeparator(1337), eventId, list, SALT);
    }

    function _event(
        bytes32 eventId,
        CashflowModule.Kind kind,
        uint256 factorAfter,
        EntitlementBatch.Entitlement[] memory list
    ) internal view returns (CashflowModule.CashflowEvent memory ev) {
        ev.eventId = eventId;
        ev.kind = kind;
        ev.batchVersion = 1;
        ev.checkpoint = 42;
        ev.termsReference = "terms";
        ev.factorAfter = factorAfter;
        ev.salt = SALT;
        if (list.length != 0) ev.commitment = this.commitmentOf(eventId, list);
    }

    function _registerAs(
        address caller,
        CashflowModule.CashflowEvent memory ev,
        EntitlementBatch.Entitlement[] memory list,
        CashflowModule.Holding[] memory holdings
    ) internal {
        vm.prank(caller);
        module.registerEvent(ev, list, holdings, INSTRUCTION);
    }

    function _holdings(uint256 a, uint256 b) internal view returns (CashflowModule.Holding[] memory h) {
        h = new CashflowModule.Holding[](2);
        (h[0], h[1]) = (CashflowModule.Holding(bri, a), CashflowModule.Holding(mandiri, b));
    }

    /// Trading closed, and the list of every holder registered: BRI's `a` units and Mandiri's `b`, at par.
    function _closeAndList(uint256 a, uint256 b) internal {
        _setStatus(AssetRegistry.Status.TRADING_CLOSED);
        EntitlementBatch.Entitlement[] memory list = _list(briRd, a, mandiriRd, b);
        CashflowModule.CashflowEvent memory ev =
            _event(MATURITY_EVENT, CashflowModule.Kind.REDEMPTION, module.factor(), list);
        ev.price = ONE;
        _registerAs(servicer, ev, list, _holdings(a, b));
    }

    function _redeemCall(address holder, uint256 nominal, bytes32 eventId, address atom)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(
            DfabiCoreHook.onBurn, (redeemer, holder, nominal, abi.encode(eventId, atom, SALT), _prepared(NOTO_TRANSFER))
        );
    }
}
