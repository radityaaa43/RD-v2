// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// Besu `block.timestamp` at inclusion is the clock of every mandate.
// forge-lint: disable-start(block-timestamp)
/// @title MandateGuard
/// @notice Besu's part of a debit under a bank's permission: its period, and that it is used once. It sees an opaque
///         identifier, never a party or an amount. The record lives here, outside the replaceable module that checks the
///         permission, so a new module cannot bring a used one back.
contract MandateGuard {
    error NotYetValid();
    error Expired();
    error AlreadyUsed();

    event Consumed(address indexed group, bytes32 indexed batchId);

    /// @dev Per caller, a hook's privacy group: no one uses up another group's identifier.
    mapping(address group => mapping(bytes32 batchId => bool)) public used;

    function consume(bytes32 batchId, uint64 notBefore, uint64 expiry) external {
        requireReached(notBefore);
        if (block.timestamp >= expiry) revert Expired();
        if (used[msg.sender][batchId]) revert AlreadyUsed();
        used[msg.sender][batchId] = true;
        emit Consumed(msg.sender, batchId);
    }

    /// @notice Reverts before `time`: a private contract asks here, because Pente has no clock of its own.
    function requireReached(uint64 time) public view {
        if (block.timestamp < time) revert NotYetValid();
    }
}
// forge-lint: disable-end(block-timestamp)
