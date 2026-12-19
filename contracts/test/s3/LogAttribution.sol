// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title LogEmitter and LogCaller
/// @notice S3 fixture for T34-A (spec §11.3, upstream Paladin #1394): one contract emits an event when another contract calls
///         it inside a Pente privacy group, as a module emits when its hook calls it. Pente must record the event against the
///         emitter, not the contract the transaction was sent to. Disposable.
contract LogEmitter {
    event Changed(uint256 x);

    function set(uint256 x) external {
        emit Changed(x);
    }
}

contract LogCaller {
    LogEmitter public immutable emitter = new LogEmitter();

    function set(uint256 x) external {
        emitter.set(x);
    }
}
