// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {RestrictedAtom} from "./RestrictedAtom.sol";
import {SettlementDeadlineGuard} from "./SettlementDeadlineGuard.sol";

/// @title RestrictedAtomFactory
/// @notice Creates one `RestrictedAtom` per settlement (spec §4.5). It writes the guard call as the atom's first
///         operation, with the atom's creation time, so no atom skips the guard; it takes legs on the tokens of the two
///         instances that guard call names and no other, so no leg escapes the guard's rules; and it derives the atom's commitment
///         from the private trade commitment and the actual settlement operations (§6.1 row 14). Executors and
///         cancellers are per-atom Signing Identities (`<org>.atom.<atomRef>`, §8.6). The creator is an executor, and
///         the factory refuses it a second atom. It does not judge the other parties' identities: anyone could then use
///         up a party's identity before the party does. `AtomDeployed` keeps upstream `AtomFactory`'s signature, so existing listeners
///         still work.
/// @dev Any executor may call `create`, and it cannot tell a first-use Wallet address from a fresh per-atom identity, nor
///      judge who should cancel. Wallet exclusion (§8.6) and the canceller set (BI never cancels a bank-to-bank
///      trade, AC-09.2) rest on the backend that calls `create`, and each party checks them, through the commitment,
///      before it delegates its lock.
contract RestrictedAtomFactory {
    struct Settlement {
        SettlementDeadlineGuard.Kind kind;
        bytes32 seriesInstance;
        bytes32 rdInstance;
        /// `D_trade`, or `D_redemption` for a Redemption atom.
        uint64 deadline;
        /// The private Award or trade commitment (Asset Instances, parties, amounts), never plaintext.
        bytes32 tradeCommitment;
    }

    error InvalidAtom();
    error InvalidOperation(uint256 index);
    error IdentityReused(address identity);
    error CancellerNotExecutor(address identity);
    error CreatorNotExecutor(address identity);

    event AtomDeployed(address addr);

    SettlementDeadlineGuard public immutable guard;
    /// @notice Every identity that created an atom.
    mapping(address identity => bool) public identityUsed;
    /// @notice The atoms this factory made, as `AssetRegistry.requireSettlementContract` asks.
    mapping(address account => bool) public isAtom;
    /// @notice The Series whose trade an atom settles, as `AssetRegistry.requireTradeContract` asks; zero for an issuance, a
    ///         redemption or any other contract.
    mapping(address account => bytes32 seriesInstance) public tradeOf;

    constructor(SettlementDeadlineGuard guard_) {
        guard = guard_;
    }

    /// @param legs one `spendLock` per leg, on the Series' token or on RD's.
    /// @param releases the `cancelLock` of each lock that may be delegated to the atom.
    /// @param executors every settlement party and BI. A redemption pays a holder only as its units are burned, so there it
    ///        is the privacy group of the Series alone, which runs the atom from the transaction of the burn.
    /// @param cancellers the settlement parties only; each is also an executor, except in a redemption.
    function create(
        Settlement calldata settlement,
        RestrictedAtom.Operation[] calldata legs,
        RestrictedAtom.CancelOperation[] calldata releases,
        address[] calldata executors,
        address[] calldata cancellers
    ) external returns (RestrictedAtom atom) {
        if (legs.length == 0 || executors.length == 0 || cancellers.length == 0) {
            revert InvalidAtom();
        }

        RestrictedAtom.Operation[] memory operations = new RestrictedAtom.Operation[](legs.length + 1);
        operations[0] = RestrictedAtom.Operation(
            address(guard),
            abi.encodeCall(
                SettlementDeadlineGuard.checkAtom,
                (
                    settlement.kind,
                    settlement.seriesInstance,
                    settlement.rdInstance,
                    settlement.deadline,
                    uint64(block.timestamp)
                )
            )
        );
        address group = guard.registry().instance(settlement.seriesInstance).registration.group;
        address seriesNoto = guard.registry().instance(settlement.seriesInstance).registration.noto;
        address rdNoto = guard.registry().instance(settlement.rdInstance).registration.noto;
        for (uint256 i = 0; i < legs.length; i++) {
            if (
                bytes4(legs[i].callData) != ILockableCapability.spendLock.selector
                    || (legs[i].contractAddress != seriesNoto && legs[i].contractAddress != rdNoto)
            ) revert InvalidOperation(i);
            operations[i + 1] = legs[i];
        }
        for (uint256 i = 0; i < releases.length; i++) {
            if (bytes4(releases[i].callData) != ILockableCapability.cancelLock.selector) revert InvalidOperation(i);
        }

        for (uint256 i = 0; i < executors.length; i++) {
            if (executors[i] == address(0) || _contains(executors[:i], executors[i])) {
                revert IdentityReused(executors[i]);
            }
        }
        bool redemption = settlement.kind == SettlementDeadlineGuard.Kind.REDEMPTION;
        if (redemption) {
            if (executors.length != 1 || executors[0] != group) revert InvalidAtom();
        } else if (!_contains(executors, msg.sender)) {
            revert CreatorNotExecutor(msg.sender);
        }
        if (identityUsed[msg.sender]) revert IdentityReused(msg.sender);
        identityUsed[msg.sender] = true;
        for (uint256 i = 0; i < cancellers.length; i++) {
            if (!redemption && !_contains(executors, cancellers[i])) revert CancellerNotExecutor(cancellers[i]);
        }

        atom = new RestrictedAtom(
            commitmentOf(settlement.tradeCommitment, operations, releases, executors, cancellers),
            operations,
            releases,
            executors,
            cancellers
        );
        isAtom[address(atom)] = true;
        if (settlement.kind == SettlementDeadlineGuard.Kind.SECONDARY) {
            tradeOf[address(atom)] = settlement.seriesInstance;
        }
        emit AtomDeployed(address(atom));
    }

    /// @notice The atom's commitment: the private trade commitment bound to the operations (the guard call carries
    ///         kind, both Asset Instances, the deadline and the creation time), the releases and the authority sets. A
    ///         party recomputes it from the atom's public getters and its own trade commitment before delegating.
    function commitmentOf(
        bytes32 tradeCommitment,
        RestrictedAtom.Operation[] memory operations,
        RestrictedAtom.CancelOperation[] memory releases,
        address[] memory executors,
        address[] memory cancellers
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(tradeCommitment, operations, releases, executors, cancellers));
    }

    function _contains(address[] calldata list, address account) internal pure returns (bool) {
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == account) return true;
        }
        return false;
    }
}
