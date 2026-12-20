// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {AssetRegistry} from "./AssetRegistry.sol";

// Besu `block.timestamp` at inclusion is the lease's clock (§6.6).
// forge-lint: disable-start(block-timestamp)
/// @title LeaseGuard
/// @notice The fail-closed control for mirror-dependent operations around a BI outage (spec §9.6), on Besu. Every core
///         hook calls `check` through `PenteExternalCall` before the Noto call of a new operation, so a revert here
///         reverts the whole transition. Two controls, both required:
///         - the **lease**: BI's backend renews it only while BI's Paladin node is healthy and reconciliation is clean;
///           once it lapses, new operations stop;
///         - the **startup barrier**: the hook passes every lock its mirror still holds as delegated. A delegated lock
///           is the only Noto state that can change without BI's notary, so one already spent or cancelled on Besu
///           means a `handleDelegateUnlock` callback the mirror has not applied yet. The barrier is therefore set by the
///           outage itself, on Besu, while BI is down, and holds after a restart even while the lease is still valid,
///           until the callback backlog is applied. A failed callback, which is final, keeps it closed until mirror
///           correction (§9.7).
///         Nothing on the callback, cancellation or recovery path ever calls this contract.
contract LeaseGuard {
    error InvalidConfiguration();
    error Unauthorized();
    error InvalidTerm();
    error LeaseLapsed();
    error UnprocessedUnlock(bytes32 lockId);
    error LockStillActive(bytes32 lockId);

    event LeaseRenewed(uint64 validUntil);

    /// @notice Names the only renewer, BI's backend's lease Signing Identity, so a lost key never stops the instance for good.
    AssetRegistry public immutable registry;
    /// @notice New operations run only before this Besu time.
    uint64 public validUntil;

    constructor(AssetRegistry registry_) {
        if (address(registry_) == address(0)) revert InvalidConfiguration();
        registry = registry_;
    }

    /// @notice Renews the lease for `validFor` seconds from now (spec §6.2: 10 minutes, renewed every 5).
    function renew(uint64 validFor) external {
        if (msg.sender != registry.keyOf(registry.LEASE_KEEPER())) revert Unauthorized();
        if (validFor == 0) revert InvalidTerm();
        validUntil = uint64(block.timestamp) + validFor;
        emit LeaseRenewed(validUntil);
    }

    /// @notice Reverts unless a new operation on `noto` may run: the lease holds and the barrier is open.
    function check(address noto, bytes32[] calldata delegatedLocks) external view {
        if (block.timestamp >= validUntil) revert LeaseLapsed();
        barrier(noto, delegatedLocks);
    }

    /// @notice Reverts while one of the locks a hook's mirror holds as delegated is no longer active on Noto.
    function barrier(address noto, bytes32[] calldata delegatedLocks) public view {
        // ponytail: one Noto read per delegated lock of the instance; index the locks by Wallet if many are open at once.
        for (uint256 i; i < delegatedLocks.length; i++) {
            if (!ILockableCapability(noto).isLockActive(delegatedLocks[i])) {
                revert UnprocessedUnlock(delegatedLocks[i]);
            }
        }
    }

    /// @notice Reverts while one of `lockIds` is still active on Noto. Mirror correction (§9.7) calls it before it drops
    ///         a delegated lock from a hook's mirror: only a lock Noto has already ended, whose callback failed.
    function requireUnlocked(address noto, bytes32[] calldata lockIds) external view {
        for (uint256 i; i < lockIds.length; i++) {
            if (ILockableCapability(noto).isLockActive(lockIds[i])) revert LockStillActive(lockIds[i]);
        }
    }
}
// forge-lint: disable-end(block-timestamp)
