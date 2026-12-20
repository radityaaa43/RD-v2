// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IRdModule} from "./IRdModules.sol";
import {RdCoreHook} from "./RdCoreHook.sol";

/// @title RdModule
/// @notice What every module of the RD core hook shares: the hook calls it, and BI's keys are the hook's, so a replaced
///         key changes in one place.
abstract contract RdModule is IRdModule {
    error Unauthorized();
    error NotInstalled();
    error Unsupported();

    RdCoreHook public immutable core;
    bytes32 internal immutable _slot;

    constructor(RdCoreHook core_, bytes32 slot) {
        core = core_;
        _slot = slot;
    }

    modifier onlyCore() {
        _onlyCore();
        _;
    }

    function _onlyCore() internal view {
        if (msg.sender != address(core)) revert Unauthorized();
    }

    /// @dev By the key that holds `role`, on the module in use: a replaced one takes no new operation.
    modifier onlyRole(bytes32 role) {
        _onlyRole(role);
        _;
    }

    function _onlyRole(bytes32 role) internal view {
        if (msg.sender != core.keyOf(role)) revert Unauthorized();
        if (core.moduleOf(_slot) != address(this)) revert NotInstalled();
    }

    /// @dev The first modules take over from none. One that replaces another brings what the other recorded.
    function takeOver(address previous) external virtual onlyCore {
        if (previous != address(0)) revert Unsupported();
    }
}
