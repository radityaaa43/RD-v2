// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {CoreHook, IHookModule} from "./CoreHook.sol";

/// @title HookModule
/// @notice What every module of a core hook shares: the hook calls it, and BI's keys are the hook's, so a replaced
///         key changes in one place.
abstract contract HookModule is IHookModule {
    error Unauthorized();
    error NotInstalled();
    error Unsupported();

    CoreHook public immutable hook;
    bytes32 internal immutable _slot;

    constructor(CoreHook hook_, bytes32 slot) {
        hook = hook_;
        _slot = slot;
    }

    modifier onlyHook() {
        _onlyHook();
        _;
    }

    function _onlyHook() internal view {
        if (msg.sender != address(hook)) revert Unauthorized();
    }

    /// @dev By the key that holds `role`, on the module in use: a replaced one takes no new operation.
    modifier onlyRole(bytes32 role) {
        _onlyRole(role);
        _;
    }

    function _onlyRole(bytes32 role) internal view {
        if (msg.sender != hook.keyOf(role)) revert Unauthorized();
        if (hook.moduleOf(_slot) != address(this)) revert NotInstalled();
    }

    /// @dev The first modules take over from none. One that replaces another brings what the other recorded.
    function takeOver(address previous) external virtual onlyHook {
        if (previous != address(0)) revert Unsupported();
    }
}
