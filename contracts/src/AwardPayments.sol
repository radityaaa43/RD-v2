// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {RestrictedAtom} from "./RestrictedAtom.sol";

/// @notice What ties an RD payment to one Award: who pays whom how much, for which Award of which Series. The salt keeps
///         the amount from being guessed on Besu. Without the token, two Series with the same Award could both issue
///         against one payment.
function awardFingerprint(
    address payer,
    address payee,
    uint256 amount,
    address securitiesNoto,
    bytes32 awardId,
    bytes32 salt
) pure returns (bytes32) {
    return keccak256(abi.encode(payer, payee, amount, securitiesNoto, awardId, salt));
}

/// @title AwardPayments
/// @notice Lets the hook of a Series make sure, without showing an amount on Besu, that an atom pays for what the Series
///         issues in it. The RD hook knows what an RD lock pays, so it records the payment's fingerprint as the bank
///         hands the lock to the atom. The Series' hook computes the same fingerprint from its approved Award and asks
///         here, in the transaction that hands its own lock over. The bank therefore hands over first.
/// @dev Both hooks call from Pente, so the caller on Besu is the hook's privacy group. The RD hook cannot be replaced
///      once RD circulates: `recordPayment` keeps its signature and meaning.
contract AwardPayments {
    error Unauthorized();
    error NotPaid();

    AssetRegistry public immutable registry;
    mapping(bytes32 rdInstance => mapping(bytes32 fingerprint => bytes32 lockId)) public payments;

    constructor(AssetRegistry registry_) {
        registry = registry_;
    }

    /// @notice Only the RD instance's own group records. A payment prepared again after a cancelled atom replaces the
    ///         earlier one.
    function recordPayment(bytes32 rdInstance, address atom, bytes32 lockId, bytes32 fingerprint) external {
        address group = registry.instance(rdInstance).registration.group;
        if (msg.sender != group || group == address(0)) revert Unauthorized();
        registry.requireSettlementContract(atom);
        payments[rdInstance][fingerprint] = lockId;
    }

    /// @notice Reverts unless `atom` holds the RD lock with this fingerprint and its `execute()` spends it.
    function requirePaid(bytes32 rdInstance, address atom, bytes32 fingerprint) external view {
        registry.requireSettlementContract(atom);
        bytes32 lockId = payments[rdInstance][fingerprint];
        if (lockId == bytes32(0)) revert NotPaid();
        address rdNoto = registry.instance(rdInstance).registration.noto;
        // Noto refuses to show a lock that was spent or cancelled.
        try ILockableCapability(rdNoto).getLock(lockId) returns (ILockableCapability.LockInfo memory lock) {
            if (lock.spender != atom) revert NotPaid();
        } catch {
            revert NotPaid();
        }
        RestrictedAtom.Operation[] memory operations = RestrictedAtom(atom).getOperations();
        for (uint256 i = 0; i < operations.length; i++) {
            if (operations[i].contractAddress == rdNoto && _spends(operations[i].callData, lockId)) return;
        }
        revert NotPaid();
    }

    /// Whether `callData` is `spendLock(lockId, …)`.
    function _spends(bytes memory callData, bytes32 lockId) private pure returns (bool) {
        if (callData.length < 36) return false;
        bytes4 selector;
        bytes32 id;
        assembly {
            selector := mload(add(callData, 32))
            id := mload(add(callData, 36))
        }
        return selector == ILockableCapability.spendLock.selector && id == lockId;
    }
}
