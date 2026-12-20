// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Test.sol";
import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {AssetRegistry} from "../src/AssetRegistry.sol";
import {AwardPayments} from "../src/AwardPayments.sol";
import {LeaseGuard} from "../src/LeaseGuard.sol";
import {MandateGuard} from "../src/MandateGuard.sol";
import {CoreHook} from "../src/CoreHook.sol";
import {RdCoreHook} from "../src/RdCoreHook.sol";
import {ISSUANCE} from "../src/RdKinds.sol";
import {RdObligation} from "../src/RdObligation.sol";
import {RdPolicy} from "../src/RdPolicy.sol";
import {RdServicing} from "../src/RdServicing.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

/// Stands in for an admitted settlement factory: an atom is whatever it lists.
contract AtomList {
    mapping(address => bool) public isAtom;

    function add(address atom) external {
        isAtom[atom] = true;
    }
}

/// RD with its modules. `_transition` stands in for Pente: it runs one private call and replays every `PenteExternalCall`
/// the hook emits as a base-ledger call from the group address; a failed external call reverts the whole transition.
abstract contract RdCoreHookBase is RegistryFixture {
    bytes32 constant RD = keccak256("rd");
    bytes4 constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 constant NOTO_CREATE_LOCK = ILockableCapability.createLock.selector;
    bytes4 constant NOTO_UPDATE_LOCK = ILockableCapability.updateLock.selector;
    bytes4 constant NOTO_DELEGATE_LOCK = ILockableCapability.delegateLock.selector;
    uint256 constant SEN = 100;
    uint256 constant RP = 10_000;
    /// Spec §6.2 default: the circulation cap is the only active limit, Rp10 triliun at ledger scale 4.
    uint256 constant RP_10_TRILIUN = 10_000_000_000_000 * RP;
    bytes32 constant INSTRUCTION = "instruction";
    bytes32 constant LOCK = keccak256("lock 1");

    address deployer = makeAddr("deployment identity");
    address notary = makeAddr("rd.notary");
    address minter = makeAddr("bi.rd.minter");
    address conversionRegistrar = makeAddr("bi.rd.conversion.registrar");
    address policyAdmin = makeAddr("bi.policy.admin");
    address redemptionDelegate = makeAddr("bi.rd.redemption");
    address servicer = makeAddr("bi.coupon.servicer");
    address operator = makeAddr("bi.rd.operator");
    address recovery = makeAddr("bi.recovery");
    address treasury = makeAddr("bi.rd.treasury");
    address group = makeAddr("rd group");
    address noto = makeAddr("rd noto");
    address atom = makeAddr("atom");
    address bri;
    uint256 briKey;
    address mandiri;
    address bca;

    AssetRegistry registry;
    LeaseGuard lease;
    MandateGuard mandates;
    AwardPayments payments;
    AtomList atoms;
    RdCoreHook hook;
    RdPolicy policy;
    RdObligation obligations;
    RdServicing servicing;
    /// The configured `CHAIN_ID` (spec §2.8): the sandbox's, as in the shared commitment vectors.
    uint256 chainId = 1337;
    uint256 references;
    uint256 nonces;
    /// The digest the payee signed last.
    bytes32 lastAccepted;
    mapping(address wallet => uint256) walletKeys;

    function setUp() public virtual {
        (bri, mandiri, bca) =
        (_wallet("bri.rd.settlement"), _wallet("mandiri.rd.settlement"), _wallet("bca.rd.settlement"));
        briKey = walletKeys[bri];
        _wallet("bi.rd.treasury");
        _wallet("bi.recovery");
        registry = _newRegistry();
        lease = new LeaseGuard(registry);
        mandates = new MandateGuard();
        payments = new AwardPayments(registry);
        atoms = new AtomList();
        atoms.add(atom);
        _admit(registry, address(atoms));
        vm.prank(leaseKeeper);
        lease.renew(600);
        vm.startPrank(deployer);
        hook = new RdCoreHook(_configuration());
        policy = new RdPolicy(hook, new address[](0));
        obligations = new RdObligation(hook, chainId);
        servicing = new RdServicing(hook, treasury, chainId);
        vm.stopPrank();
    }

    function _wallet(string memory name) internal returns (address wallet) {
        uint256 key;
        (wallet, key) = makeAddrAndKey(name);
        walletKeys[wallet] = key;
    }

    function _configuration() internal view returns (RdCoreHook.Configuration memory) {
        return RdCoreHook.Configuration({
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
                instanceId: RD
            }),
            minter: minter,
            conversionRegistrar: conversionRegistrar,
            redemptionDelegate: redemptionDelegate,
            servicer: servicer,
            operator: operator
        });
    }

    function _bindAndRegister() internal {
        vm.startPrank(deployer);
        hook.bindNoto(noto);
        hook.installModules(address(policy), address(obligations), address(servicing));
        vm.stopPrank();
        vm.prank(registrar);
        registry.register(
            RD,
            AssetRegistry.Registration(
                "RD", "RD", "", "1", "bafyrdterms", "rd-core-hook/2.0.0", noto, group, address(hook)
            )
        );
    }

    function _initializePolicy() internal {
        RdPolicy.Limit[5] memory limits;
        limits[uint256(RdPolicy.LimitType.CIRCULATION)].max = RP_10_TRILIUN;
        address[] memory own = new address[](1);
        own[0] = treasury;
        vm.prank(policyAdmin);
        policy.initializePolicy(1, limits, own);
    }

    function _activate() internal {
        _transition(deployer, abi.encodeCall(CoreHook.activate, ()));
    }

    /// An active RD whose three banks' RD Settlement Wallets are eligible.
    function _deployActive() internal {
        _bindAndRegister();
        _initializePolicy();
        _activate();
        _setEligible(bri, true);
        _setEligible(mandiri, true);
        _setEligible(bca, true);
    }

    // ---- Pente ----

    function _transition(address caller, bytes memory privateCall) internal {
        _transitionOn(address(hook), caller, privateCall);
    }

    function _transitionOn(address target, address caller, bytes memory privateCall) internal {
        vm.recordLogs();
        vm.prank(caller);
        (bool ok, bytes memory ret) = target.call(privateCall);
        if (!ok) _bubble(ret);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] != IPenteExternalCall.PenteExternalCall.selector) continue;
            address to = address(uint160(uint256(logs[i].topics[1])));
            // A module calls nothing on Besu but the guard of the permissions it checks.
            assertTrue(
                logs[i].emitter == address(hook) || (logs[i].emitter == address(obligations) && to == address(mandates))
            );
            if (to.code.length == 0) continue; // the Noto token is not modelled at S2
            vm.prank(group);
            (ok, ret) = to.call(abi.decode(logs[i].data, (bytes)));
            if (!ok) _bubble(ret);
        }
    }

    /// `_transition` as an external call, so `vm.expectRevert` sees a revert of any of its external calls.
    function transitionThroughPente(address target, address caller, bytes memory privateCall) external {
        _transitionOn(target, caller, privateCall);
    }

    /// Expects the whole transition to revert with `err`.
    function _refused(address caller, bytes memory privateCall, bytes memory err) internal {
        vm.expectRevert(err);
        this.transitionThroughPente(address(hook), caller, privateCall);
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

    // ---- The Noto entry points, as the notary sends them ----

    function _mintCall(address sender, address to, uint256 amount, bytes32 key) internal view returns (bytes memory) {
        return abi.encodeCall(RdCoreHook.onMint, (sender, to, amount, abi.encode(key), _prepared(NOTO_MINT)));
    }

    function _transferCall(address sender, address from, address to, uint256 amount, bytes memory data)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(RdCoreHook.onTransfer, (sender, from, to, amount, data, _prepared(NOTO_TRANSFER)));
    }

    function _burnCall(address sender, address from, uint256 amount, bytes memory data)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(RdCoreHook.onBurn, (sender, from, amount, data, _prepared(NOTO_TRANSFER)));
    }

    function _lockCall(bytes32 id, address from, address to, uint256 amount, bytes memory data)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(
            RdCoreHook.onCreateTransferLock,
            (from, id, from, amount, _to(to, amount), data, _prepared(NOTO_CREATE_LOCK))
        );
    }

    /// The payee's agreement to RD locked for it: what the `data` of a DvP lock carries.
    function _accepted(address from, address to, uint256 amount) internal returns (bytes memory) {
        return _accepted(
            RdObligation.Acceptance(from, to, amount, uint64(block.timestamp + 300), keccak256(abi.encode(nonces++)))
        );
    }

    function _accepted(RdObligation.Acceptance memory a) internal returns (bytes memory) {
        lastAccepted = obligations.acceptanceDigest(a);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(walletKeys[a.payee], lastAccepted);
        return abi.encode(a.deadline, a.nonce, r, s, v);
    }

    function _burnLockCall(bytes32 id, address from, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(RdCoreHook.onCreateBurnLock, (from, id, from, amount, "", _prepared(NOTO_CREATE_LOCK)));
    }

    function _backCall(address sender, bytes32 id, address to, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(CoreHook.onPrepareUnlock, (sender, id, _to(to, amount), "", _prepared(NOTO_UPDATE_LOCK)));
    }

    function _delegateCall(address sender, bytes32 id, address delegate) internal view returns (bytes memory) {
        return abi.encodeCall(RdCoreHook.onDelegateLock, (sender, id, delegate, _prepared(NOTO_DELEGATE_LOCK)));
    }

    function _settledCall(bytes32 id, INotoHooks.UnlockRecipient[] memory to) internal view returns (bytes memory) {
        return abi.encodeCall(CoreHook.handleDelegateUnlock, (atom, id, to, ""));
    }

    /// Whether Noto still has the lock: what the startup barrier asks on Besu.
    function _onNoto(bytes32 id, bool open) internal {
        vm.mockCall(noto, abi.encodeCall(ILockableCapability.isLockActive, (id)), abi.encode(open));
    }

    /// A lock of `from` for a DvP, handed to the atom.
    function _lockAndDelegate(bytes32 id, address from, address to, uint256 amount, bytes memory data) internal {
        _transition(notary, _lockCall(id, from, to, amount, data));
        _onNoto(id, true);
        _transition(notary, _delegateCall(from, id, atom));
    }

    /// The atom ran, or was cancelled, and Noto's callback arrived.
    function _settle(bytes32 id, address to, uint256 amount) internal {
        _onNoto(id, false);
        _transition(notary, _settledCall(id, _to(to, amount)));
    }

    // ---- BI ----

    function _register(bytes32 key, bytes32 kind, address wallet, uint256 amount, bytes32 eventId) internal {
        vm.prank(conversionRegistrar);
        hook.registerConversionReference(key, kind, wallet, amount, keccak256(abi.encode("rtgs", key)), eventId);
    }

    /// Mints `amount` to `wallet` under a reference of its own.
    function _fund(address wallet, uint256 amount) internal {
        bytes32 key = keccak256(abi.encode("reference", references++));
        _register(key, ISSUANCE, wallet, amount, 0);
        _transition(notary, _mintCall(minter, wallet, amount, key));
    }

    function _next() internal view returns (uint256) {
        return policy.policyVersion() + 1;
    }

    function _setEligible(address wallet, bool eligible) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setEligible(version, INSTRUCTION, wallet, eligible);
    }

    function _setFrozen(address wallet, bool frozen) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setFrozen(version, INSTRUCTION, wallet, frozen);
    }

    function _setSuspended(address wallet, bool suspended) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setSuspended(version, INSTRUCTION, wallet, suspended);
    }

    function _setPaused(bool paused) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setPaused(version, INSTRUCTION, paused);
    }

    function _setConversionPaused(bool paused) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setConversionPaused(version, INSTRUCTION, paused);
    }

    function _setMarketOpen(bool open) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setMarketOpen(version, INSTRUCTION, open);
    }

    function _setLimit(RdPolicy.LimitType limitType, uint256 min, uint256 max) internal {
        uint256 version = _next();
        vm.prank(policyAdmin);
        policy.setLimit(version, INSTRUCTION, limitType, RdPolicy.Limit(min, max));
    }
}
