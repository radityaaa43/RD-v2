// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";

/// @title RestrictedAtom
/// @notice One atom per settlement (spec §4.5): its operations, its execute and cancel authority and its cancellation
///         calldata are fixed at creation. `execute()` runs the settlement guard call, then one `spendLock` per leg, in
///         one Besu transaction; it runs no hook. Execute and cancel are allowed only while pending, are mutually
///         exclusive and irreversible. Cancellation is never gated by time or the registry. Created only through
///         `RestrictedAtomFactory`, which validates what an atom holds.
///
///         Prior art: the sibling repository's `RestrictedAtom` (Rupiah-Digital-Eksplorasi,
///         platforms/besu-paladin/noto-pente/contracts/src/RestrictedAtom.sol), itself a fork of upstream `Atom`. Kept:
///         status flipped before any external call; per-leg isolated release on cancel that skips a lock not delegated
///         to the atom; `retryRelease`; a leg on an address without code fails execution. Differences:
///         - several executors (every party and BI) and a separate canceller set, instead of one executor and parties
///           that may all cancel; BI cancels only where it is a party, never a bank-to-bank trade (AC-09.2);
///         - the factory writes the guard call as operation 0 with the atom's creation time, and admits only
///           `spendLock` legs and `cancelLock` releases;
///         - per-atom identities are never reused across atoms, and every canceller is an executor (§8.6);
///         - a `commitment` binding the Award or trade to the atom's operations, for parties to verify before they
///           delegate;
///         - deployed with `new`, not as an OpenZeppelin clone: RD-v2 carries no OpenZeppelin dependency;
///         - no `simulate()`: a party simulates with `eth_call` against the atom's public operations;
///         - no false-return check on a leg: the guard and Noto's lock functions return nothing.
contract RestrictedAtom {
    enum Status {
        Pending,
        Executed,
        Cancelled
    }

    struct Operation {
        address contractAddress;
        bytes callData;
    }

    /// @notice A lock's `cancelLock` call, stored so cancellation never depends on a backend rebuilding it (ADR-0016).
    struct CancelOperation {
        address contractAddress;
        bytes32 lockId;
        bytes callData;
    }

    error AtomNotPending();
    error AtomNotCancelled();
    error NotExecutor(address caller);
    error NotCanceller(address caller);
    error NoCode(uint256 index);

    event AtomStatusChanged(Status status);
    event LegReleased(uint256 index, address contractAddress, bytes32 lockId);
    event LegReleaseFailed(uint256 index, address contractAddress, bytes32 lockId, bytes reason);

    Status public status;
    /// @notice The private Award or trade commitment bound to this atom's operations, releases, executors and
    ///         cancellers, as `RestrictedAtomFactory.commitmentOf` derives it.
    bytes32 public immutable commitment;

    Operation[] internal _operations;
    CancelOperation[] internal _cancelOperations;
    address[] internal _executors;
    address[] internal _cancellers;

    constructor(
        bytes32 commitment_,
        Operation[] memory operations,
        CancelOperation[] memory cancelOperations,
        address[] memory executors,
        address[] memory cancellers
    ) {
        commitment = commitment_;
        for (uint256 i = 0; i < operations.length; i++) {
            _operations.push(operations[i]);
        }
        for (uint256 i = 0; i < cancelOperations.length; i++) {
            _cancelOperations.push(cancelOperations[i]);
        }
        _executors = executors;
        _cancellers = cancellers;
        emit AtomStatusChanged(Status.Pending);
    }

    function execute() external {
        if (status != Status.Pending) revert AtomNotPending();
        if (!_contains(_executors, msg.sender)) revert NotExecutor(msg.sender);
        status = Status.Executed;

        for (uint256 i = 0; i < _operations.length; i++) {
            Operation storage op = _operations[i];
            (bool ok, bytes memory ret) = op.contractAddress.call(op.callData);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
            if (op.contractAddress.code.length == 0) revert NoCode(i);
        }
        emit AtomStatusChanged(Status.Executed);
    }

    /// @notice Cancels and releases every delegated lock back to its owner. One failed release never blocks another
    ///         or the cancellation; it is retried with `retryRelease`.
    function cancel() external {
        if (status != Status.Pending) revert AtomNotPending();
        if (!_contains(_cancellers, msg.sender)) revert NotCanceller(msg.sender);
        status = Status.Cancelled;
        emit AtomStatusChanged(Status.Cancelled);

        for (uint256 i = 0; i < _cancelOperations.length; i++) {
            _release(i);
        }
    }

    function retryRelease(uint256 index) external {
        if (status != Status.Cancelled) revert AtomNotCancelled();
        if (!_contains(_cancellers, msg.sender)) revert NotCanceller(msg.sender);
        _release(index);
    }

    function getOperations() external view returns (Operation[] memory) {
        return _operations;
    }

    function getCancelOperations() external view returns (CancelOperation[] memory) {
        return _cancelOperations;
    }

    function getExecutors() external view returns (address[] memory) {
        return _executors;
    }

    function getCancellers() external view returns (address[] memory) {
        return _cancellers;
    }

    /// @dev Skips, silently, a lock this atom is not the spender of: never delegated, or no longer active.
    function _release(uint256 index) internal {
        CancelOperation storage op = _cancelOperations[index];
        if (op.contractAddress.code.length == 0) return;
        try ILockableCapability(op.contractAddress).getLock(op.lockId) returns (
            ILockableCapability.LockInfo memory info
        ) {
            if (info.spender != address(this)) return;
        } catch {
            return;
        }

        (bool ok, bytes memory ret) = op.contractAddress.call(op.callData);
        if (ok) {
            emit LegReleased(index, op.contractAddress, op.lockId);
        } else {
            emit LegReleaseFailed(index, op.contractAddress, op.lockId, ret);
        }
    }

    function _contains(address[] storage list, address account) internal view returns (bool) {
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i] == account) return true;
        }
        return false;
    }
}
