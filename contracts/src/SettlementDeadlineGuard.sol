// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "./AssetRegistry.sol";

// Besu `block.timestamp` at inclusion is the clock every party must respect here (§6.6).
// forge-lint: disable-start(block-timestamp)
/// @title SettlementDeadlineGuard
/// @notice The public settlement guard (spec §4.6): the first operation of every atom, and the FoP check the DFABI
///         hook calls. It reads Besu `block.timestamp`, never Pente time, and the registry. It guards execution only:
///         nothing here is ever on the cancellation or recovery path. Freeze, pause and market close do not stop a
///         delegated atom (§6.4); only its deadline and a `COMPROMISED` or `RETIRED` instance do.
contract SettlementDeadlineGuard {
    enum Kind {
        PRIMARY,
        SECONDARY,
        REDEMPTION
    }

    error InstanceNotRegistered(bytes32 instanceId);
    error InstanceCompromised(bytes32 instanceId);
    error InstanceRetired(bytes32 instanceId);
    error DeadlinePassed();
    error TradingCutoffPassed();
    error InsideFreezeWindow();
    error NotMatured();

    AssetRegistry public immutable registry;

    constructor(AssetRegistry registry_) {
        registry = registry_;
    }

    /// @notice Reverts unless an atom of `kind` may execute now. `deadline` is `D_trade` for a Primary Award or a
    ///         secondary DvP and `D_redemption` for a Redemption; `createdAt` is the atom's creation time, which the
    ///         factory fixes, so `D_freeze` is the start of the first freeze window after the trade was priced.
    function checkAtom(Kind kind, bytes32 seriesInstance, bytes32 rdInstance, uint64 deadline, uint64 createdAt)
        external
        view
    {
        AssetRegistry.Metadata memory series = _live(seriesInstance);
        _live(rdInstance);
        if (kind == Kind.REDEMPTION && (series.maturityDate == 0 || block.timestamp < series.maturityDate)) {
            revert NotMatured();
        }
        if (block.timestamp >= deadline) revert DeadlinePassed();
        if (kind == Kind.SECONDARY) {
            _beforeCutoff(series);
            // D_freeze, and the window itself. The registry holds one window at a time.
            // ponytail: a D_trade longer than a whole window plus the registry's move to the next one escapes
            // D_freeze; keep D_trade short (§8.11 RR-13), or keep the last checkpoint in the registry if it grows.
            uint64 start = series.freezeWindowStart;
            if (
                start != 0 && block.timestamp >= start
                    && (block.timestamp < series.freezeWindowEnd || createdAt < start)
            ) {
                revert InsideFreezeWindow();
            }
        }
    }

    /// @notice The FoP check, from the DFABI hook in the same Besu transaction as the Noto transfer. The hook cannot
    ///         enforce a trade deadline, which would come from untrusted transfer data. An unregistered or
    ///         `COMPROMISED` Series is refused, as for an atom.
    function checkTransfer(bytes32 seriesInstance) external view {
        AssetRegistry.Metadata memory series = _live(seriesInstance);
        _beforeCutoff(series);
        if (block.timestamp >= series.freezeWindowStart && block.timestamp < series.freezeWindowEnd) {
            revert InsideFreezeWindow();
        }
    }

    /// @notice The DFABI mint check, from the hook in the same Besu transaction as the Noto mint: no mint from the trading
    ///         cutoff on (spec §5.11), on Besu time. A freeze window does not stop it: a mint reaches only `bi.custodian`.
    function checkMint(bytes32 seriesInstance) external view {
        _beforeCutoff(_live(seriesInstance));
    }

    function _live(bytes32 instanceId) internal view returns (AssetRegistry.Metadata memory) {
        AssetRegistry.AssetInstance memory assetInstance = registry.instance(instanceId);
        if (assetInstance.status == AssetRegistry.Status.NONE) revert InstanceNotRegistered(instanceId);
        if (assetInstance.status == AssetRegistry.Status.COMPROMISED) revert InstanceCompromised(instanceId);
        if (assetInstance.status == AssetRegistry.Status.RETIRED) revert InstanceRetired(instanceId);
        return assetInstance.metadata;
    }

    function _beforeCutoff(AssetRegistry.Metadata memory series) internal view {
        if (series.tradingCutoff != 0 && block.timestamp >= series.tradingCutoff) revert TradingCutoffPassed();
    }
}
// forge-lint: disable-end(block-timestamp)
