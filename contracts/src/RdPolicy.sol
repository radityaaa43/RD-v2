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
    NETTING,
    PRINCIPAL,
    PROCEEDS_SWEEP,
    PUAB_DISBURSE,
    PUAB_REPAY,
    REDEMPTION,
    ROUND_IN,
    ROUND_OUT,
    ROUND_REFUND,
    TRANSFER
} from "./RdKinds.sol";
import {HookModule} from "./HookModule.sol";
import {IHookModule} from "./CoreHook.sol";

/// @notice What a Wallet agreed to receive and, after the payer let the time pass, no longer expects.
interface IAcceptances {
    /// @notice True. An obligation module without this function knows no such agreement, so its locks count in full and none
    ///         is held back.
    function knowsAcceptances() external view returns (bool);
    /// @notice The RD in open locks to `payee` whose acceptance it withdrew.
    function withdrawnOf(address payee) external view returns (uint256);
    /// @notice Whether `payer` still holds such a lock: it takes that back before it hands over another.
    function heldBack(address payer) external view returns (bool);
}

/// @title RdPolicy
/// @notice BI's rules for RD (spec §6.1, §6.3): limits for all Wallets and for one, eligibility, frozen Wallets, the market
///         and the pauses. Which rules apply depends on what the RD moves for (`_rulesOf`), so a limit meant for trading
///         never stops a coupon, principal or BI's own Wallets.
/// @dev `bi.policy.admin` changes policy, each time to exactly the next version, prospectively (spec §6.2). A policy module
///      that replaces another reads every value from it in the transition that installs it, for the Wallets it was deployed
///      with: those are part of what the second key confirms. A Wallet left out may do nothing until it is registered again.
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
    error NotRegistered(address wallet);
    error ClearingOnly();
    error AcceptanceWithdrawn(address payer);
    error NotCarriedOver();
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
    /// @notice Holds RD only between the two halves of a netting round. No other movement touches it.
    address public clearing;

    /// @dev Every Wallet this policy ever said anything about, so that a later module can carry them over.
    address[] internal _wallets;
    mapping(address wallet => bool) internal _known;

    mapping(LimitType => Limit) internal _limits;
    mapping(address wallet => mapping(LimitType => OwnLimit)) internal _own;

    RdCoreHook public immutable core;

    /// @param wallets_ the Wallets to carry over from the module this one replaces; none for the first.
    constructor(RdCoreHook core_, address[] memory wallets_) HookModule(core_, core_.POLICY()) {
        core = core_;
        for (uint256 i; i < wallets_.length; i++) {
            _know(wallets_[i]);
        }
    }

    function wallets() external view returns (address[] memory) {
        return _wallets;
    }

    function _know(address wallet) internal {
        if (_known[wallet]) return;
        _known[wallet] = true;
        _wallets.push(wallet);
    }

    /// @notice Takes over every value the previous policy has at this moment, its version too. It refuses to leave out
    ///         a Wallet that the previous module lists.
    function takeOver(address previous) external override(HookModule, IHookModule) onlyHook {
        if (previous == address(0)) {
            if (_wallets.length != 0) revert NotCarriedOver();
            return;
        }
        RdPolicy old = RdPolicy(previous);
        policyVersion = old.policyVersion();
        if (policyVersion == 0) revert PolicyNotInitialized();
        (paused, conversionPaused, marketOpen) = (old.paused(), old.conversionPaused(), old.marketOpen());
        for (uint256 i; i < 5; i++) {
            _limits[LimitType(i)] = old.limitOf(address(0), LimitType(i));
        }
        // The first policy module lists no Wallets and has no clearing Wallet.
        try old.wallets() returns (address[] memory listed) {
            for (uint256 i; i < listed.length; i++) {
                if (!_known[listed[i]]) revert NotCarriedOver();
            }
            clearing = old.clearing();
        } catch {}
        for (uint256 i; i < _wallets.length; i++) {
            _carry(old, _wallets[i]);
        }
    }

    function _carry(RdPolicy old, address wallet) internal {
        frozen[wallet] = old.frozen(wallet);
        suspended[wallet] = old.suspended(wallet);
        eligible[wallet] = old.eligible(wallet);
        registered[wallet] = old.registered(wallet);
        biWallet[wallet] = old.biWallet(wallet);
        for (uint256 i = 1; i < 5; i++) {
            LimitType limitType = LimitType(i);
            Limit memory limit = old.limitOf(wallet, limitType);
            bool own;
            try old.hasOwnLimit(wallet, limitType) returns (bool set) {
                own = set;
            } catch {
                // The first module does not tell them apart. One that equals the common limit is taken as the common one.
                Limit memory common = _limits[limitType];
                own = limit.min != common.min || limit.max != common.max;
            }
            if (own) _own[wallet][limitType] = OwnLimit(true, limit);
        }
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
            _addBiWallet(biWallets[i]);
        }
        marketOpen = true;
        policyVersion = version;
        emit PolicyInitialized(version);
    }

    function _addBiWallet(address wallet) internal {
        _know(wallet);
        (biWallet[wallet], eligible[wallet], registered[wallet]) = (true, true, true);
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
        // The zero address reads the common limit.
        if (wallet == address(0) || limitType == LimitType.CIRCULATION) revert InvalidConfiguration();
        _requireOrdered(limit);
        _know(wallet);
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
        _know(wallet);
        frozen[wallet] = frozen_;
    }

    function setEligible(uint256 version, bytes32 instructionCommitment, address wallet, bool eligible_)
        external
        policyChange(version, instructionCommitment)
    {
        if (wallet == clearing) revert ClearingOnly();
        _know(wallet);
        eligible[wallet] = eligible_;
        if (eligible_) registered[wallet] = true;
    }

    function setSuspended(uint256 version, bytes32 instructionCommitment, address wallet, bool suspended_)
        external
        policyChange(version, instructionCommitment)
    {
        _know(wallet);
        suspended[wallet] = suspended_;
    }

    /// @notice Makes a Wallet one of BI's own, or no longer: no holding or transfer limit stops those.
    function setBiWallet(uint256 version, bytes32 instructionCommitment, address wallet, bool bi)
        external
        policyChange(version, instructionCommitment)
    {
        if (wallet == address(0) || wallet == clearing || core.roleOf(wallet) != bytes32(0)) {
            revert InvalidConfiguration();
        }
        if (bi) _addBiWallet(wallet);
        else biWallet[wallet] = false;
    }

    /// @notice Names the clearing Wallet: a new one, while the one before it holds nothing.
    function setClearing(uint256 version, bytes32 instructionCommitment, address wallet)
        external
        policyChange(version, instructionCommitment)
    {
        if (
            wallet == address(0) || _known[wallet] || core.roleOf(wallet) != bytes32(0) || core.holdingOf(wallet) != 0
                || (clearing != address(0) && core.holdingOf(clearing) != 0)
        ) revert InvalidConfiguration();
        _know(wallet);
        clearing = wallet;
    }

    /// @notice The limit in force for `wallet`: its own, or the common one. The zero address reads the common one.
    function limitOf(address wallet, LimitType limitType) public view returns (Limit memory) {
        OwnLimit storage own = _own[wallet][limitType];
        return own.set ? own.limit : _limits[limitType];
    }

    function hasOwnLimit(address wallet, LimitType limitType) external view returns (bool) {
        return _own[wallet][limitType].set;
    }

    // ---- The hook's questions ----

    function check(Movement calldata m) external view {
        Rules memory r = _rulesOf(m.kind);
        _requireClearing(m.kind, m.from, m.to);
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
            _requireMaximum(LimitType.HOLDING, limitOf(m.to, LimitType.HOLDING).max, m.toAfter - _withdrawnOf(m.to));
        }
    }

    /// @dev The clearing Wallet takes part in a round and in nothing else, and a round pays nobody else in or out.
    function _requireClearing(bytes32 kind, address from, address to) internal view {
        address c = clearing;
        bool fromIs = c != address(0) && from == c;
        bool toIs = c != address(0) && to == c;
        if (fromIs != (kind == ROUND_OUT || kind == ROUND_REFUND) || toIs != (kind == ROUND_IN)) {
            revert ClearingOnly();
        }
    }

    /// @dev Counted in full when the module does not answer: the stricter reading.
    function _withdrawnOf(address payee) internal view returns (uint256) {
        try _acceptances().withdrawnOf(payee) returns (uint256 amount) {
            return amount;
        } catch {
            return 0;
        }
    }

    /// @dev Only a module without acceptances holds nobody back. One that has them and does not answer stops the delegation.
    function _heldBack(address payer) internal view returns (bool) {
        try _acceptances().knowsAcceptances() returns (bool known) {
            return known && _acceptances().heldBack(payer);
        } catch {
            return false;
        }
    }

    function _acceptances() internal view returns (IAcceptances) {
        return IAcceptances(core.moduleOf(core.OBLIGATION()));
    }

    function checkDelegation(bytes32 kind, address from) external view {
        if (clearing != address(0) && from == clearing) revert ClearingOnly();
        if (kind == DVP_CASH && _heldBack(from)) revert AcceptanceWithdrawn(from);
        Rules memory r = _rulesOf(kind);
        (r.ownStart, r.payerEligible, r.payeeEligible) = (false, false, false); // asked when the lock was made
        _requireOpen(r, from, address(0));
    }

    /// @dev Pause and freeze stop every new operation, coupons and principal too: they delay a payment, whose RD stays set
    ///      aside. A closed market delays neither, and a withdrawn eligibility never takes away the right to be repaid.
    function _requireOpen(Rules memory r, address from, address to) internal view {
        if (paused) revert TokenPaused();
        if (r.market && !marketOpen) revert MarketClosed();
        if (!_mayMove(from)) revert NotRegistered(from);
        if (!_mayMove(to)) revert NotRegistered(to);
        if (frozen[from]) revert WalletFrozen(from);
        if (frozen[to]) revert WalletFrozen(to);
        address owner = from == address(0) ? to : from;
        if (r.ownStart && suspended[owner]) revert WalletSuspended(owner);
        if (r.payerEligible && !eligible[from]) revert NotEligible(from);
        if (r.payeeEligible && !eligible[to]) revert NotEligible(to);
    }

    /// @dev Zero is a mint or a burn.
    function _mayMove(address wallet) internal view returns (bool) {
        return wallet == address(0) || registered[wallet] || wallet == clearing;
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
        } else if (kind == DVP_CASH || kind == AWARD_PAYMENT || kind == NETTING) {
            (r.market, r.ownStart, r.payerEligible, r.payeeEligible, r.payerMinimum, r.payeeMaximum) =
            (true, true, true, true, true, true);
        } else if (kind == ROUND_IN) {
            // Each entry met the transfer limit when it was queued.
            (r.market, r.ownStart, r.payerEligible, r.payerMinimum) = (true, true, true, true);
        } else if (kind == ROUND_OUT) {
            // A round that collected its RD ends, whatever the market does.
            (r.payeeEligible, r.payeeMaximum) = (true, true);
        } else if (kind == COUPON) {
            r.payeeEligible = true;
        } else {
            // No rules of their own.
            if (
                kind != PRINCIPAL && kind != PROCEEDS_SWEEP && kind != PUAB_REPAY && kind != FEE && kind != ROUND_REFUND
            ) {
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
