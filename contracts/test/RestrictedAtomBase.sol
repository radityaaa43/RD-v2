// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {RestrictedAtom} from "../src/RestrictedAtom.sol";
import {RestrictedAtomFactory} from "../src/RestrictedAtomFactory.sol";
import {SettlementDeadlineGuard} from "../src/SettlementDeadlineGuard.sol";
import {GuardFixture} from "./GuardFixture.sol";

/// A Noto-shaped lock ledger: the lock lifecycle of `ILockableCapability`, nothing else. A delegated lock is spent or
/// cancelled only by its spender, as in Noto.
contract LockLedger {
    struct Lock {
        address owner;
        address spender;
        bool active;
    }

    mapping(bytes32 lockId => Lock) public locks;
    mapping(bytes32 lockId => bool) public spent;
    mapping(bytes32 lockId => bool) public failCancel;

    function createLock(bytes32 lockId, address owner) external {
        locks[lockId] = Lock(owner, owner, true);
    }

    function delegateLock(bytes32 lockId, bytes calldata, address newSpender, bytes calldata) external {
        _onlySpender(lockId);
        locks[lockId].spender = newSpender;
    }

    function setFailCancel(bytes32 lockId, bool fail) external {
        failCancel[lockId] = fail;
    }

    function spendLock(bytes32 lockId, bytes calldata, bytes calldata) external virtual {
        _onlySpender(lockId);
        locks[lockId].active = false;
        spent[lockId] = true;
    }

    function cancelLock(bytes32 lockId, bytes calldata, bytes calldata) external {
        _onlySpender(lockId);
        require(!failCancel[lockId], "release failed");
        locks[lockId] = Lock(locks[lockId].owner, locks[lockId].owner, false);
    }

    function getLock(bytes32 lockId) external view returns (ILockableCapability.LockInfo memory) {
        if (!locks[lockId].active) revert ILockableCapability.LockNotActive(lockId);
        return ILockableCapability.LockInfo(locks[lockId].owner, locks[lockId].spender, 0, 0);
    }

    function _onlySpender(bytes32 lockId) internal view {
        Lock memory lock = locks[lockId];
        if (!lock.active) revert ILockableCapability.LockNotActive(lockId);
        if (msg.sender != lock.spender) revert ILockableCapability.LockUnauthorized(lockId, lock.spender, msg.sender);
    }
}

/// A secondary DvP: the seller's DFABI lock and the buyer's RD lock, each on its own Noto, settled by one atom.
/// Every Organization acts through its per-atom identity `<org>.atom.<atomRef>` (§8.6).
abstract contract RestrictedAtomBase is GuardFixture {
    bytes32 constant TRADE_COMMITMENT = keccak256("trade commitment");
    bytes32 constant DFABI_LOCK = keccak256("dfabi lock");
    bytes32 constant RD_LOCK = keccak256("rd lock");

    address sellerWallet = makeAddr("bri.dfabi.wallet");
    address buyerWallet = makeAddr("mandiri.rd.wallet");
    address seller = makeAddr("bri.atom.trade-1");
    address buyer = makeAddr("mandiri.atom.trade-1");
    address bi = makeAddr("bi.atom.trade-1");
    address outsider = makeAddr("bca.atom.trade-1");

    uint64 created;
    uint64 dTrade;

    LockLedger dfabiNoto;
    LockLedger rdNoto;
    RestrictedAtomFactory factory;
    RestrictedAtom atom;

    function setUp() public virtual override {
        super.setUp();
        // The tokens the registry names: a leg on any other is refused.
        bytes memory code = address(new LockLedger()).code;
        (dfabiNoto, rdNoto) = (LockLedger(_notoOf(SERIES)), LockLedger(_notoOf(RD)));
        vm.etch(address(dfabiNoto), code);
        vm.etch(address(rdNoto), code);
        factory = new RestrictedAtomFactory(guard);
        created = FREEZE_END + 1;
        dTrade = created + 1 hours;
        vm.warp(created);
        atom = _createDvp(seller, buyer, bi);
    }

    function _notoOf(bytes32 instanceId) internal view returns (address) {
        return registry.instance(instanceId).registration.noto;
    }

    function _settlement(SettlementDeadlineGuard.Kind kind, uint64 deadline)
        internal
        pure
        returns (RestrictedAtomFactory.Settlement memory)
    {
        return RestrictedAtomFactory.Settlement({
            kind: kind, seriesInstance: SERIES, rdInstance: RD, deadline: deadline, tradeCommitment: TRADE_COMMITMENT
        });
    }

    function _legs() internal view returns (RestrictedAtom.Operation[] memory legs) {
        legs = new RestrictedAtom.Operation[](2);
        legs[0] = RestrictedAtom.Operation(
            address(dfabiNoto), abi.encodeCall(LockLedger.spendLock, (DFABI_LOCK, hex"5e11", hex""))
        );
        legs[1] = RestrictedAtom.Operation(
            address(rdNoto), abi.encodeCall(LockLedger.spendLock, (RD_LOCK, hex"b0b0", hex""))
        );
    }

    function _releases() internal view returns (RestrictedAtom.CancelOperation[] memory releases) {
        releases = new RestrictedAtom.CancelOperation[](2);
        releases[0] = RestrictedAtom.CancelOperation(
            address(dfabiNoto), DFABI_LOCK, abi.encodeCall(LockLedger.cancelLock, (DFABI_LOCK, hex"", hex""))
        );
        releases[1] = RestrictedAtom.CancelOperation(
            address(rdNoto), RD_LOCK, abi.encodeCall(LockLedger.cancelLock, (RD_LOCK, hex"", hex""))
        );
    }

    function _pair(address a, address b) internal pure returns (address[] memory list) {
        list = new address[](2);
        list[0] = a;
        list[1] = b;
    }

    function _trio(address a, address b, address c) internal pure returns (address[] memory list) {
        list = new address[](3);
        list[0] = a;
        list[1] = b;
        list[2] = c;
    }

    /// Secondary DvP authority (§4.5, AC-09.2): both parties and BI execute; only the two parties cancel.
    function _createDvp(address seller_, address buyer_, address bi_) internal returns (RestrictedAtom) {
        vm.prank(seller_);
        return factory.create(
            _settlement(SettlementDeadlineGuard.Kind.SECONDARY, dTrade),
            _legs(),
            _releases(),
            _trio(seller_, buyer_, bi_),
            _pair(seller_, buyer_)
        );
    }

    /// Both parties lock and delegate to the atom, as they do after verifying it.
    function _delegateBoth() internal {
        _delegate(dfabiNoto, DFABI_LOCK, sellerWallet);
        _delegate(rdNoto, RD_LOCK, buyerWallet);
    }

    function _delegate(LockLedger noto, bytes32 lockId, address owner) internal {
        noto.createLock(lockId, owner);
        vm.prank(owner);
        noto.delegateLock(lockId, hex"", address(atom), hex"");
    }

    function _bothReturnedToOwners() internal view {
        (address dfabiOwner, address dfabiSpender, bool dfabiActive) = dfabiNoto.locks(DFABI_LOCK);
        (address rdOwner, address rdSpender, bool rdActive) = rdNoto.locks(RD_LOCK);
        assertEq(dfabiSpender, dfabiOwner);
        assertEq(rdSpender, rdOwner);
        assertFalse(dfabiActive || rdActive);
        assertFalse(dfabiNoto.spent(DFABI_LOCK) || rdNoto.spent(RD_LOCK));
    }
}
