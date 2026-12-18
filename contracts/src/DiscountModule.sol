// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IContractModule} from "./IContractModule.sol";

/// @title DiscountModule
/// @notice The Contract Module of an SRBI Series (spec §4.1, §4.2): discount issuance by Tranche. It lives in the
///         Series' Pente group beside the DFABI core hook and answers only that hook, so it can never be called to
///         bypass the hook's policy. It makes no external call and so can never reach Noto itself.
/// @dev No immutables: the runtime code hash is the same for every Series deployed from this version, so the hook's
///      recorded `moduleCodehash` is the approved artifact hash. Redemption arrives with the Maturity ticket.
///      It emits no event: on the pinned Pente fork a nested call's log carries the hook's address (upstream #1394),
///      so every event a backend consumes is emitted by the hook, the contract the transaction targets.
contract DiscountModule is IContractModule {
    string public constant VERSION = "discount-module/1.0.0";

    error Unauthorized();
    error AlreadyBound();
    error InvalidTranche();
    error TrancheAlreadyApproved();
    error TrancheNotAuthorized();
    error AlreadyAuthorized();
    error AlreadyMinted();
    error AmountMismatch();
    error CapExceeded();

    /// @notice One Tranche: its approved size, the amount BI authorized to mint for it, and whether it was minted.
    struct Tranche {
        uint256 cap;
        uint256 authorizedAmount;
        bool minted;
    }

    address public deployer;
    /// @notice The one hook this module serves; set once by the deployment identity, never swapped.
    address public hook;

    /// @notice The cumulative Series cap, fixed by its one approved Tranche; it never changes once set (no reopening).
    uint256 public cumulativeCap;
    /// @notice Everything minted for the Series so far, counted against `cumulativeCap`.
    uint256 public issued;
    mapping(bytes32 trancheReference => Tranche) internal _tranches;

    constructor() {
        deployer = msg.sender;
    }

    modifier onlyHook() {
        if (msg.sender != hook || hook == address(0)) revert Unauthorized();
        _;
    }

    function bindHook(address hook_) external {
        if (msg.sender != deployer) revert Unauthorized();
        if (hook != address(0)) revert AlreadyBound();
        hook = hook_;
    }

    function tranche(bytes32 trancheReference) external view returns (Tranche memory) {
        return _tranches[trancheReference];
    }

    /// @notice Approves the Series' one Tranche with its fixed cap, within the cumulative cap it fixes for good. Core scope
    ///         holds a single Tranche per Series, so any second approval is refused: a reopening is [Extended].
    function approveTranche(bytes32 trancheReference, uint256 cap, uint256 cumulativeCap_) external onlyHook {
        if (cumulativeCap != 0) revert TrancheAlreadyApproved();
        if (trancheReference == bytes32(0) || cap == 0 || cap > cumulativeCap_) revert InvalidTranche();
        _tranches[trancheReference].cap = cap;
        cumulativeCap = cumulativeCap_;
    }

    /// @notice Fixes, once, the amount to mint for an approved Tranche (the total approved Award Nominal).
    function authorizeMint(bytes32 trancheReference, uint256 amount) external onlyHook {
        Tranche storage t = _tranches[trancheReference];
        if (t.cap == 0) revert InvalidTranche();
        if (t.authorizedAmount != 0) revert AlreadyAuthorized();
        if (amount == 0 || amount > t.cap) revert CapExceeded();
        t.authorizedAmount = amount;
    }

    /// @notice Consumes a Tranche Reference for exactly its authorized amount, within the cumulative cap; once only.
    function issue(bytes32 trancheReference, uint256 amount) external onlyHook {
        Tranche storage t = _tranches[trancheReference];
        if (t.authorizedAmount == 0) revert TrancheNotAuthorized();
        if (t.minted) revert AlreadyMinted();
        if (amount != t.authorizedAmount) revert AmountMismatch();
        if (issued + amount > cumulativeCap) revert CapExceeded();
        t.minted = true;
        issued += amount;
    }
}
