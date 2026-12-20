// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {IHookModule} from "./CoreHook.sol";

// The modules of the RD core hook, in its own Pente group. RD never matures, so the hook keeps what must always hold
// (supply, balances, locks, single-use references) and asks a replaceable module for every rule that may change. These
// interfaces are as permanent as the hook: a later module implements them with new rules, never new signatures.

/// @notice What a Wallet is about to pay. `lockId` is zero for a transfer or a burn; `to` is empty for a burn.
struct Debit {
    address sender;
    address from;
    INotoHooks.UnlockRecipient[] to;
    uint256 amount;
    bytes32 lockId;
    bytes data;
}

/// @notice The answer to a debit. `kind` selects the policy rules. The rest is what lets BI debit a bank: an identifier
///         that Besu accepts once, between two Besu times. It stays zero when the owner itself pays.
struct DebitApproval {
    bytes32 kind;
    bytes32 batchId;
    uint64 notBefore;
    uint64 expiry;
}

/// @notice One recipient's part of an operation, as the policy sees it. `from` is zero for a mint and `to` for a burn.
///         `total` is the whole debit. `supplyAfter` is the supply after the operation; for a burn also without what other
///         burn-locks will take. The balances are those after the operation: `fromAfter` is what the payer may
///         still spend, `toAfter` counts locked and incoming RD too.
struct Movement {
    bytes32 kind;
    address from;
    address to;
    uint256 amount;
    uint256 total;
    uint256 supplyAfter;
    uint256 fromAfter;
    uint256 toAfter;
}

/// @notice Limits, eligibility, Wallet and market status.
interface IRdPolicy is IHookModule {
    /// @notice Zero until policy is initialized.
    function policyVersion() external view returns (uint256);
    function paused() external view returns (bool);
    function conversionPaused() external view returns (bool);
    /// @notice Reverts unless policy allows the movement. Not a view, so a later policy can keep a count per business day.
    function check(Movement calldata movement) external;
    /// @notice Reverts unless `from` may still hand over a lock of this kind, whose amounts were checked when it was made.
    function checkDelegation(bytes32 kind, address from) external view;
    /// @notice Whether BI ever let this Wallet hold RD. It stays so once its eligibility is withdrawn.
    function registered(address wallet) external view returns (bool);
}

/// @notice What a Wallet owes, and BI's permission to debit it.
interface IRdObligation is IHookModule {
    /// @notice Reverts unless the debit may run; for a debit by BI, only as the payer agreed.
    function authorizeDebit(Debit calldata debit) external returns (DebitApproval memory);
}

/// @notice RD set aside for coupons and principal.
interface IRdServicing is IHookModule {
    /// @notice RD a Wallet holds for events not yet paid: no other debit may spend it.
    function reservedOf(address wallet) external view returns (uint256);
    /// @notice Sets freshly minted RD aside for one event.
    function reserve(bytes32 eventId, bytes32 kind, address wallet, uint256 amount) external;
    /// @notice Uses up the authorization a payment runs under, in the transition that makes it. Returns the payment's kind,
    ///         or zero for a debit that is not one.
    function authorizePayment(Debit calldata debit) external returns (bytes32 kind);
    /// @notice The lock of a payment ended: paid, or back with its owner.
    function settlePayment(bytes32 lockId, bool paid) external;
}
