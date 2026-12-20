// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IHookModule} from "./CoreHook.sol";

// The module of a Series' core hook, in the Series' own Pente group. The hook keeps what must always hold (supply, where
// each unit is, locks, issuance only against payment) and asks this module for every rule that may change over the life of
// a security. A purpose and a container are data, not enums: the hook passes them on, so a later module adds one without a
// new token.

// What DFABI moves or is locked for.
bytes32 constant LOCK_DVP = "DVP";
bytes32 constant LOCK_FOP = "FOP";

// Where a Wallet's units are. `AVAILABLE` is the hook's `balanceOf`, and units blocked for trading are in their locks.
bytes32 constant AVAILABLE = "AVAILABLE";
bytes32 constant CORPORATE_ACTION = "CORPORATE_ACTION";
bytes32 constant BLOCKED = "BLOCKED";
bytes32 constant RESTRICTED = "RESTRICTED";
bytes32 constant HOLD_TO_MATURITY = "HOLD_TO_MATURITY";

/// @notice What ends a holding: the RD payment that must run in the transaction of the burn.
struct Payoff {
    bytes32 entitlementId;
    address beneficiary;
    uint256 amount;
    /// The Besu time from which it may run; zero for the Series' own maturity date.
    uint64 due;
}

interface ISeriesModule is IHookModule {
    /// @notice BI's RD Wallet for this Series: Awards are paid to it, and it pays what the Series owes.
    function treasury() external view returns (address);

    /// @notice Takes room in a Tranche for units about to be issued; reverts if its cap leaves none.
    function reserveIssue(bytes32 trancheReference, uint256 amount) external;
    /// @notice The units were issued, or the room is free again.
    function settleIssue(bytes32 trancheReference, uint256 amount, bool issued) external;

    /// @notice Reverts unless units may move, or be locked, for `purpose`. `data` starts with the purpose.
    function checkMovement(
        bytes32 purpose,
        address from,
        uint256 amount,
        INotoHooks.UnlockRecipient[] calldata recipients,
        bytes calldata data
    ) external view;

    /// @notice Reverts unless BI may move units of a Wallet between these containers.
    function checkContainers(bytes32 from, bytes32 to) external view;

    /// @notice Uses up a holder's right to be redeemed in an event, for exactly its nominal.
    function redeem(bytes32 eventId, address holder, uint256 nominal) external returns (Payoff memory);
}
