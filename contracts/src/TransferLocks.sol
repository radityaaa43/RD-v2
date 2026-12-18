// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";

/// @title TransferLocks
/// @notice A core hook's record of the transfer-locks on its Noto (spec §4.3 "locks" and "mirror", §5.0 leg
///         preparation): `lock` → `prepareUnlock` → `delegateLock`, then the `handleDelegateUnlock` callback once the
///         delegate spent or cancelled the lock on Besu. Noto stays canonical; this keeps the mirror and validates the
///         callback against the recorded lock (§4.7 rule 7). The hook calling it decides policy; nothing here checks
///         freeze, pause or eligibility, so a lock always returns to its owner.
library TransferLocks {
    struct Lock {
        address owner;
        uint256 amount;
        /// Hash of the prepared spend recipients; zero until prepared.
        bytes32 spend;
        /// Who may spend or cancel the lock on Besu; zero until delegated.
        address delegate;
    }

    struct Book {
        mapping(bytes32 lockId => Lock) locks;
        mapping(address wallet => uint256) lockedBalanceOf;
        /// Locks whose spend authority left the notary: the only Noto state that changes without BI (spec §9.6). The
        /// lease guard's startup barrier checks each is still active on Besu.
        bytes32[] delegated;
        mapping(bytes32 lockId => uint256) delegatedSlot; // index in `delegated` plus one; zero when not there
    }

    error DuplicateLock();
    error UnknownLock();
    error NotLockOwner();
    error AmountMismatch();
    error NotPrepared();
    error NotDelegate();
    error UnexpectedUnlock();

    /// @notice Moves `amount` of the owner's mirrored balance into a new lock. Reverts if the balance is short.
    function open(
        Book storage book,
        mapping(address => uint256) storage balances,
        bytes32 lockId,
        address owner,
        uint256 amount
    ) internal {
        if (book.locks[lockId].owner != address(0)) revert DuplicateLock();
        balances[owner] -= amount;
        book.lockedBalanceOf[owner] += amount;
        book.locks[lockId] = Lock(owner, amount, bytes32(0), address(0));
    }

    /// @notice Records the prepared spend: only the owner prepares, for exactly the locked amount.
    /// @return toOwner whether every recipient is the owner itself, i.e. a recovery, not a new settlement.
    function prepare(
        Book storage book,
        bytes32 lockId,
        address sender,
        INotoHooks.UnlockRecipient[] calldata recipients
    ) internal returns (bool toOwner) {
        Lock storage lock = _owned(book, lockId, sender);
        uint256 total;
        toOwner = true;
        for (uint256 i; i < recipients.length; i++) {
            total += recipients[i].amount;
            if (recipients[i].to != lock.owner) toOwner = false;
        }
        if (total != lock.amount) revert AmountMismatch();
        lock.spend = keccak256(abi.encode(recipients));
    }

    /// @notice Records the delegate of a prepared lock: only the owner delegates.
    /// @return toOwner whether the owner delegates to itself, the first step of recovering an undelegated lock.
    function delegate(Book storage book, bytes32 lockId, address sender, address delegate_)
        internal
        returns (bool toOwner)
    {
        Lock storage lock = _owned(book, lockId, sender);
        if (lock.spend == bytes32(0)) revert NotPrepared();
        if (book.delegatedSlot[lockId] == 0) {
            book.delegated.push(lockId);
            book.delegatedSlot[lockId] = book.delegated.length;
        }
        lock.delegate = delegate_;
        return delegate_ == lock.owner;
    }

    /// @notice Settles the mirror after the delegate's unlock on Besu: the prepared spend, or the whole lock back to
    ///         its owner. Anything else is refused and leaves the mirror for reconciliation (§9.6).
    function settle(
        Book storage book,
        mapping(address => uint256) storage balances,
        bytes32 lockId,
        address spender,
        INotoHooks.UnlockRecipient[] calldata recipients
    ) internal {
        Lock memory lock = book.locks[lockId];
        if (lock.owner == address(0)) revert UnknownLock();
        if (spender != lock.delegate) revert NotDelegate();
        bool returned = recipients.length == 1 && recipients[0].to == lock.owner && recipients[0].amount == lock.amount;
        if (!returned && keccak256(abi.encode(recipients)) != lock.spend) revert UnexpectedUnlock();

        delete book.locks[lockId];
        _undelegated(book, lockId);
        book.lockedBalanceOf[lock.owner] -= lock.amount;
        for (uint256 i; i < recipients.length; i++) {
            balances[recipients[i].to] += recipients[i].amount;
        }
    }

    /// @dev Drops a settled lock from `delegated`, moving the last entry into its place.
    function _undelegated(Book storage book, bytes32 lockId) private {
        uint256 slot = book.delegatedSlot[lockId];
        bytes32 last = book.delegated[book.delegated.length - 1];
        book.delegated[slot - 1] = last;
        book.delegatedSlot[last] = slot;
        book.delegated.pop();
        delete book.delegatedSlot[lockId];
    }

    function _owned(Book storage book, bytes32 lockId, address sender) private view returns (Lock storage lock) {
        lock = book.locks[lockId];
        if (lock.owner == address(0)) revert UnknownLock();
        if (sender != lock.owner) revert NotLockOwner();
    }
}
