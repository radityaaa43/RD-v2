// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AssetRegistry} from "./AssetRegistry.sol";

// Besu `block.timestamp` at inclusion is the clock every party must respect here (§6.6).
// forge-lint: disable-start(block-timestamp)
/// @title SettlementDeadlineGuard
/// @notice The public settlement guard (spec §4.6): the first operation of every atom, and what the hook of a Series
///         asks of Besu when it issues, transfers free of payment or redeems. It reads Besu `block.timestamp`, never Pente time, and the registry. It guards execution only:
///         nothing here is ever on the cancellation or recovery path. Freeze, pause and market close do not stop a
///         delegated atom (§6.4); only its deadline and a suspended, `COMPROMISED` or `RETIRED` instance do. A
///         suspended Series still redeems: what it owes does not wait for an incident.
contract SettlementDeadlineGuard {
    enum Kind {
        PRIMARY,
        SECONDARY,
        REDEMPTION
    }

    error InstanceNotRegistered(bytes32 instanceId);
    error InstanceCompromised(bytes32 instanceId);
    error InstanceRetired(bytes32 instanceId);
    error InstanceSuspended(bytes32 instanceId);
    error DeadlinePassed();
    error TradingCutoffPassed();
    error InsideFreezeWindow();
    error NotMatured();

    AssetRegistry public immutable registry;

    constructor(AssetRegistry registry_) {
        registry = registry_;
    }

    /// @notice Reverts unless an atom of `kind` may execute now. `deadline` is `D_trade` for a Primary Award or a
    ///         secondary DvP and `D_redemption` for a Redemption, whose date the hook of the Series checks; `createdAt` is the atom's creation time, which the
    ///         factory fixes, so `D_freeze` is the start of the first freeze window after the trade was priced.
    function checkAtom(Kind kind, bytes32 seriesInstance, bytes32 rdInstance, uint64 deadline, uint64 createdAt)
        external
        view
    {
        AssetRegistry.Metadata memory series =
            kind == Kind.REDEMPTION ? _live(seriesInstance) : _inService(seriesInstance);
        _inService(rdInstance);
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
        AssetRegistry.Metadata memory series = _inService(seriesInstance);
        _beforeCutoff(series);
        if (block.timestamp >= series.freezeWindowStart && block.timestamp < series.freezeWindowEnd) {
            revert InsideFreezeWindow();
        }
    }

    /// @notice The issuance check, from the hook as it makes a mint-lock and as it hands one over: before the Award's
    ///         deadline, which is also its atom's, and before the trading cutoff (spec §5.11). A freeze window does not
    ///         stop it.
    function checkMint(bytes32 seriesInstance, uint64 deadline) external view {
        _beforeCutoff(_inService(seriesInstance));
        if (block.timestamp >= deadline) revert DeadlinePassed();
    }

    /// @notice The redemption check, from the hook in the transaction of the burn: not before `due`, or, if that is zero,
    ///         before the maturity date of the Series.
    function checkRedemption(bytes32 seriesInstance, uint64 due) external view {
        AssetRegistry.Metadata memory series = _live(seriesInstance);
        if (due == 0) due = series.maturityDate;
        if (due == 0 || block.timestamp < due) revert NotMatured();
    }

    function _inService(bytes32 instanceId) internal view returns (AssetRegistry.Metadata memory metadata) {
        metadata = _live(instanceId);
        if (metadata.suspended) revert InstanceSuspended(instanceId);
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
