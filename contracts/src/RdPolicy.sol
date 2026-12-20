// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IRdPolicy, Movement} from "./IRdModules.sol";
import {RdCoreHook} from "./RdCoreHook.sol";
import {
    AWARD_PAYMENT,
    COUPON,
    DVP_CASH,
    FEE,
    ISSUANCE,
    PRINCIPAL,
    PROCEEDS_SWEEP,
    PUAB_DISBURSE,
    PUAB_REPAY,
    REDEMPTION,
    TRANSFER
} from "./RdKinds.sol";
import {HookModule} from "./HookModule.sol";

/// @title RdPolicy
/// @notice BI's rules for RD (spec §6.1, §6.3): limits for all Wallets and for one, eligibility, frozen Wallets, the market
///         and the pauses. Which rules apply depends on what the RD moves for (`_rulesOf`), so a limit meant for trading
///         never stops a coupon, principal or BI's own Wallets.
/// @dev `bi.policy.admin` changes policy, each time to exactly the next version, prospectively (spec §6.2).
contract RdPolicy is HookModule, IRdPolicy {
    /// @notice What a limit bounds. `CIRCULATION` is the RD supply and has one value for all.
    enum LimitType {
        CIRCULATION,
        ISSUANCE,
        REDEMPTION,
        HOLDING,
        TRANSFER
    }

    /// @notice Raw ledger units, both inclusive. Zero means not active.
    struct Limit {
        uint256 min;
        uint256 max;
    }

    /// @notice A Wallet's own limit; while not set, the common one applies.
    struct OwnLimit {
        bool set;
        Limit limit;
    }

    /// @dev Which rules a kind of movement answers to. `HOLDING` has a side each: the payer's minimum, the payee's maximum.
    struct Rules {
        bool market;
        /// Started by the bank whose RD it is, which a suspended one may not.
        bool ownStart;
        bool payerEligible;
        bool payeeEligible;
        bool payerMinimum;
        bool payeeMaximum;
        /// The per-operation limit that applies, if any.
        bool sized;
        LimitType size;
    }

    error InvalidConfiguration();
    error AlreadyInitialized();
    error PolicyNotInitialized();
    error StalePolicyVersion();
    error UnknownKind(bytes32 kind);
    error TokenPaused();
    error ConversionPaused();
    error MarketClosed();
    error WalletFrozen(address wallet);
    error WalletSuspended(address wallet);
    error NotEligible(address wallet);
    error BelowMinimum(LimitType limitType);
    error AboveMaximum(LimitType limitType);

    event PolicyInitialized(uint256 policyVersion);
    /// @notice The private audit trail (AC-13.1): every change with its version, BI's approval and the exact call.
    event PolicyChanged(uint256 policyVersion, bytes32 instructionCommitment, bytes change);

    uint256 public policyVersion;
    bool public paused;
    /// @notice Blocks new conversions only, never a payment (spec §4.3).
    bool public conversionPaused;
    /// @notice The market status flag BI toggles (spec §6.1 rule 6); open from policy initialization.
    bool public marketOpen;
    mapping(address wallet => bool) public frozen;
    /// @notice Starts nothing new, but is paid and pays what it owes. `frozen` stops both.
    mapping(address wallet => bool) public suspended;
    mapping(address wallet => bool) public eligible;
    /// @notice Every Wallet that was ever eligible: the only ones an event may pay.
    mapping(address wallet => bool) public registered;
    /// @notice BI's own Wallets: no holding or transfer limit stops them.
    mapping(address wallet => bool) public biWallet;

    mapping(LimitType => Limit) internal _limits;
    mapping(address wallet => mapping(LimitType => OwnLimit)) internal _own;

    RdCoreHook public immutable core;

    constructor(RdCoreHook core_) HookModule(core_, core_.POLICY()) {
        core = core_;
    }

    /// @dev A policy change: by `bi.policy.admin`, on initialized policy, to exactly the next version, audited.
    modifier policyChange(uint256 version, bytes32 instructionCommitment) {
        _policyChange(version, instructionCommitment);
        _;
    }

    function _policyChange(uint256 version, bytes32 instructionCommitment) internal {
        _onlyRole(core.POLICY_ADMIN());
        if (policyVersion == 0) revert PolicyNotInitialized();
        if (version != policyVersion + 1) revert StalePolicyVersion();
        policyVersion = version;
        emit PolicyChanged(version, instructionCommitment, msg.data);
    }

    /// @notice Initializes mandatory policy once (spec §5.1 step 9): the common limits in `LimitType` order, BI's own
    ///         Wallets, an open market.
    function initializePolicy(uint256 version, Limit[5] calldata limits, address[] calldata biWallets)
        external
        onlyRole(core.POLICY_ADMIN())
    {
        if (policyVersion != 0) revert AlreadyInitialized();
        if (version == 0) revert InvalidConfiguration();
        for (uint256 i; i < 5; i++) {
            _requireOrdered(limits[i]);
            _limits[LimitType(i)] = limits[i];
        }
        for (uint256 i; i < biWallets.length; i++) {
            (biWallet[biWallets[i]], eligible[biWallets[i]], registered[biWallets[i]]) = (true, true, true);
        }
        marketOpen = true;
        policyVersion = version;
        emit PolicyInitialized(version);
    }

    // ---- Changes ----

    function setLimit(uint256 version, bytes32 instructionCommitment, LimitType limitType, Limit calldata limit)
        external
        policyChange(version, instructionCommitment)
    {
        _requireOrdered(limit);
        _limits[limitType] = limit;
    }

    /// @notice Gives a Wallet a limit of its own, or with `own` false returns it to the common one.
    function setWalletLimit(
        uint256 version,
        bytes32 instructionCommitment,
        address wallet,
        LimitType limitType,
        bool own,
        Limit calldata limit
    ) external policyChange(version, instructionCommitment) {
        if (limitType == LimitType.CIRCULATION) revert InvalidConfiguration();
        _requireOrdered(limit);
        _own[wallet][limitType] = OwnLimit(own, limit);
    }

    function setPaused(uint256 version, bytes32 instructionCommitment, bool paused_)
        external
        policyChange(version, instructionCommitment)
    {
        paused = paused_;
    }

    function setConversionPaused(uint256 version, bytes32 instructionCommitment, bool paused_)
        external
        policyChange(version, instructionCommitment)
    {
        conversionPaused = paused_;
    }

    function setMarketOpen(uint256 version, bytes32 instructionCommitment, bool open)
        external
        policyChange(version, instructionCommitment)
    {
        marketOpen = open;
    }

    function setFrozen(uint256 version, bytes32 instructionCommitment, address wallet, bool frozen_)
        external
        policyChange(version, instructionCommitment)
    {
        frozen[wallet] = frozen_;
    }

    function setEligible(uint256 version, bytes32 instructionCommitment, address wallet, bool eligible_)
        external
        policyChange(version, instructionCommitment)
    {
        eligible[wallet] = eligible_;
        if (eligible_) registered[wallet] = true;
    }

    function setSuspended(uint256 version, bytes32 instructionCommitment, address wallet, bool suspended_)
        external
        policyChange(version, instructionCommitment)
    {
        suspended[wallet] = suspended_;
    }

    /// @notice The limit in force for `wallet`: its own, or the common one. The zero address reads the common one.
    function limitOf(address wallet, LimitType limitType) public view returns (Limit memory) {
        OwnLimit storage own = _own[wallet][limitType];
        return own.set ? own.limit : _limits[limitType];
    }

    // ---- The hook's questions ----

    function check(Movement calldata m) external view {
        Rules memory r = _rulesOf(m.kind);
        _requireOpen(r, m.from, m.to);
        if (m.from == address(0) || m.to == address(0)) {
            if (conversionPaused) revert ConversionPaused();
            // The maximum holds for every mint, the funding of an event too. The minimum holds for what banks redeem.
            Limit memory c = _limits[LimitType.CIRCULATION];
            if (m.from == address(0)) _requireMaximum(LimitType.CIRCULATION, c.max, m.supplyAfter);
            else if (m.kind == REDEMPTION) _requireMinimum(LimitType.CIRCULATION, c.min, m.supplyAfter);
        }
        // An ordinary transfer with a Wallet of BI answers to no limit on either side.
        if (m.kind == TRANSFER && (biWallet[m.from] || biWallet[m.to])) return;
        // The limits on one operation are for the banks.
        address sizedFor = m.from == address(0) ? m.to : m.from;
        if (r.sized && !biWallet[sizedFor]) {
            Limit memory size = limitOf(sizedFor, r.size);
            _requireMinimum(r.size, size.min, m.total);
            _requireMaximum(r.size, size.max, m.total);
        }
        if (r.payerMinimum && !biWallet[m.from]) {
            _requireMinimum(LimitType.HOLDING, limitOf(m.from, LimitType.HOLDING).min, m.fromAfter);
        }
        if (r.payeeMaximum && !biWallet[m.to]) {
            _requireMaximum(LimitType.HOLDING, limitOf(m.to, LimitType.HOLDING).max, m.toAfter);
        }
    }

    function checkDelegation(bytes32 kind, address from) external view {
        Rules memory r = _rulesOf(kind);
        (r.ownStart, r.payerEligible, r.payeeEligible) = (false, false, false); // asked when the lock was made
        _requireOpen(r, from, address(0));
    }

    /// @dev Pause and freeze stop every new operation, coupons and principal too: they delay a payment, whose RD stays set
    ///      aside. A closed market delays neither, and a withdrawn eligibility never takes away the right to be repaid.
    function _requireOpen(Rules memory r, address from, address to) internal view {
        if (paused) revert TokenPaused();
        if (r.market && !marketOpen) revert MarketClosed();
        if (frozen[from]) revert WalletFrozen(from);
        if (frozen[to]) revert WalletFrozen(to);
        address owner = from == address(0) ? to : from;
        if (r.ownStart && suspended[owner]) revert WalletSuspended(owner);
        if (r.payerEligible && !eligible[from]) revert NotEligible(from);
        if (r.payeeEligible && !eligible[to]) revert NotEligible(to);
    }

    /// @dev The rules of each kind. An unknown kind moves nothing.
    function _rulesOf(bytes32 kind) internal pure returns (Rules memory r) {
        if (kind == ISSUANCE) {
            (r.market, r.ownStart, r.payeeEligible, r.payeeMaximum) = (true, true, true, true);
            (r.sized, r.size) = (true, LimitType.ISSUANCE);
        } else if (kind == REDEMPTION) {
            // A bank that lost its eligibility may still turn its RD back into giro.
            (r.market, r.ownStart, r.payerMinimum) = (true, true, true);
            (r.sized, r.size) = (true, LimitType.REDEMPTION);
        } else if (kind == TRANSFER || kind == PUAB_DISBURSE) {
            (r.market, r.ownStart, r.payerEligible, r.payeeEligible, r.payerMinimum, r.payeeMaximum) =
            (true, true, true, true, true, true);
            (r.sized, r.size) = (true, LimitType.TRANSFER);
        } else if (kind == DVP_CASH || kind == AWARD_PAYMENT) {
            (r.market, r.ownStart, r.payerEligible, r.payeeEligible, r.payerMinimum, r.payeeMaximum) =
            (true, true, true, true, true, true);
        } else if (kind == COUPON) {
            r.payeeEligible = true;
        } else {
            // No rules of their own.
            if (kind != PRINCIPAL && kind != PROCEEDS_SWEEP && kind != PUAB_REPAY && kind != FEE) {
                revert UnknownKind(kind);
            }
        }
    }

    function _requireOrdered(Limit calldata l) internal pure {
        if (l.min != 0 && l.max != 0 && l.min > l.max) revert InvalidConfiguration();
    }

    function _requireMinimum(LimitType limitType, uint256 min, uint256 value) internal pure {
        if (min != 0 && value < min) revert BelowMinimum(limitType);
    }

    function _requireMaximum(LimitType limitType, uint256 max, uint256 value) internal pure {
        if (max != 0 && value > max) revert AboveMaximum(limitType);
    }
}
