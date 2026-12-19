// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "./AssetRegistry.sol";

/// @title SeriesLifecycle
/// @notice The one rule for BI's status changes (spec §5.11), applied by the DFABI core hook to its private status and by
///         the registry to its mirror, so the two cannot disagree on what is allowed:
///         `ACTIVE → TRADING_CLOSED → MATURED → RETIRED`, never skipped and never taken back; `COMPROMISED` from any live
///         status, then only `RETIRED`. `RETIRED` is final. Nothing ever moves to `NONE`, `DEPLOYED` or `ACTIVE` here.
library SeriesLifecycle {
    function allows(AssetRegistry.Status from, AssetRegistry.Status to) internal pure returns (bool) {
        if (to == AssetRegistry.Status.COMPROMISED) {
            return from != AssetRegistry.Status.NONE && from < AssetRegistry.Status.RETIRED;
        }
        if (to == AssetRegistry.Status.RETIRED) {
            return from == AssetRegistry.Status.MATURED || from == AssetRegistry.Status.COMPROMISED;
        }
        return (from == AssetRegistry.Status.ACTIVE && to == AssetRegistry.Status.TRADING_CLOSED)
            || (from == AssetRegistry.Status.TRADING_CLOSED && to == AssetRegistry.Status.MATURED);
    }
}
