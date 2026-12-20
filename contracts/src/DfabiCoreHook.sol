// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {AwardPayments, awardFingerprint} from "./AwardPayments.sol";
import {CoreHook} from "./CoreHook.sol";
import {AVAILABLE, CORPORATE_ACTION, ISeriesModule, LOCK_FOP, Payoff} from "./ISeriesModule.sol";
import {MandateGuard} from "./MandateGuard.sol";
import {RestrictedAtom} from "./RestrictedAtom.sol";
import {SeriesLifecycle} from "./SeriesLifecycle.sol";
import {SettlementDeadlineGuard} from "./SettlementDeadlineGuard.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title DfabiCoreHook
/// @notice What must always hold for one Series (spec §4.2, §4.3), whatever it pays: supply, where each unit is, locks, and
///         that units come into being only against the payment of their Award and end only against the payment of what they
///         are worth. It runs privately in the Series' BI-only Pente group as the hook of its Noto token. Noto stays
///         canonical for ownership. Every rule that may change is in the module (`ISeriesModule.sol`).
/// @dev BI takes units from a bank for one reason, redemption, and never moves them to anyone else.
contract DfabiCoreHook is CoreHook {
    using TransferLocks for TransferLocks.Book;

    /// @notice Prepares the issuance of approved Awards; it records none and never holds a unit.
    bytes32 public constant MINTER = "bi.dfabi.minter";
    /// @notice Registers cash-flow events from approved terms, and what was paid.
    bytes32 public constant SERVICER = "bi.coupon.servicer";
    /// @notice Burns a holding as it is redeemed.
    bytes32 public constant REDEEMER = "bi.dfabi.redemption";

    bytes32 public constant MODULE = "SeriesModule";

    error PolicyNotInitialized();
    error AlreadyInitialized();
    error StalePolicyVersion();
    error InvalidStatus();
    error StatusForbids();
    error SupplyOutstanding();
    error NotDenominationMultiple();
    error NotEligible();
    error WalletFrozen();
    error SeriesPaused();
    error MarketClosed();
    error InsufficientBalance();
    error ForbiddenContainer();
    error InvalidAward();
    error InvalidAwardState(AwardState state);
    error NotAsAwarded();

    /// @notice An Award's way: BI's two officers, the mint-lock, and the settlement. A lock its atom gave back leaves the
    ///         Award approved, to be tried again until its deadline.
    enum AwardState {
        NONE,
        PROPOSED,
        APPROVED,
        LOCKED,
        ISSUED,
        DEAD
    }

    /// @notice What one winner is issued, and what it pays for it into the Series' Treasury Wallet.
    struct AwardTerms {
        bytes32 trancheReference;
        /// The winner's DFABI Holding Wallet, and its RD Settlement Wallet.
        address winner;
        address payer;
        uint256 nominal;
        uint256 cash;
        /// Keeps the payment's fingerprint from being guessed on Besu.
        bytes32 salt;
        /// When the day's settlement ends, on Besu. The atom of the Award has the same deadline.
        uint64 deadline;
    }

    struct Award {
        AwardTerms terms;
        AwardState state;
    }

    /// @notice The Signing Identities, each a different key, and the Series, fixed at deployment.
    struct Configuration {
        Common common;
        address minter;
        address servicer;
        address redeemer;
        address guard;
        /// The RD instance that Awards are paid in and holders are redeemed in.
        bytes32 rdInstance;
        /// The Series Denomination in raw units at ledger scale 4 (ADR-0003).
        uint256 denomination;
    }

    event PolicyInitialized(uint256 policyVersion);
    /// @notice The private audit trail (AC-13.1): every policy change with its version and the exact call that made it.
    event PolicyChanged(uint256 policyVersion, bytes change);
    event StatusChanged(AssetRegistry.Status from, AssetRegistry.Status to, bytes32 instructionCommitment);
    event AwardProposed(bytes32 indexed awardId, bytes32 terms, bytes32 instructionCommitment);
    event AwardApproved(bytes32 indexed awardId, bytes32 instructionCommitment);
    event AwardRejected(bytes32 indexed awardId, bytes32 instructionCommitment);
    event AwardExpired(bytes32 indexed awardId);

    address public immutable guard;
    bytes32 public immutable rdInstance;
    uint256 public immutable denomination;

    /// @dev The private lifecycle status (spec §5.11) once active, mirrored in the registry.
    AssetRegistry.Status internal _status = AssetRegistry.Status.ACTIVE;
    /// @notice Zero until `bi.policy.admin` initializes private policy; activation needs it.
    uint256 public policyVersion;
    mapping(address wallet => bool) public eligible;
    /// @notice The per-Wallet freeze; private, never published in the registry.
    mapping(address wallet => bool) public frozen;
    /// @notice BI stopped the Series and can let it go on. Holders are still redeemed.
    bool public paused;
    /// @notice BI's market status flag (spec §6.1 row 6); closed until BI opens it.
    bool public marketOpen;

    /// @notice A Wallet's units that are neither available nor locked, by container.
    mapping(address wallet => mapping(bytes32 container => uint256)) public containerOf;
    /// @dev The sum of them, whatever containers a later module adds.
    mapping(address wallet => uint256) internal _contained;
    /// @notice What each open transfer-lock is for.
    mapping(bytes32 lockId => bytes32) public purposeOf;
    mapping(bytes32 awardId => Award) internal _awards;
    /// @notice The Award of each open mint-lock.
    mapping(bytes32 lockId => bytes32) public awardOf;

    constructor(Configuration memory c) CoreHook(c.common) {
        if (c.guard == address(0) || c.rdInstance == bytes32(0) || c.denomination == 0) revert InvalidConfiguration();
        _setKey(MINTER, c.minter);
        _setKey(SERVICER, c.servicer);
        _setKey(REDEEMER, c.redeemer);
        guard = c.guard;
        rdInstance = c.rdInstance;
        denomination = c.denomination;
    }

    /// @dev A policy change: by `bi.policy.admin`, on initialized policy, to exactly the next version, audited.
    modifier policyChange(uint256 version) {
        _policyChange(version);
        _;
    }

    function _policyChange(uint256 version) internal {
        _onlyRole(POLICY_ADMIN);
        if (policyVersion == 0) revert PolicyNotInitialized();
        if (version != policyVersion + 1) revert StalePolicyVersion();
        policyVersion = version;
        emit PolicyChanged(version, msg.data);
    }

    // ---- Views ----

    function status() public view returns (AssetRegistry.Status) {
        return active ? _status : AssetRegistry.Status.DEPLOYED;
    }

    function holdingOf(address wallet) public view override returns (uint256) {
        return super.holdingOf(wallet) + _contained[wallet];
    }

    function award(bytes32 awardId) external view returns (Award memory) {
        return _awards[awardId];
    }

    function _module() internal view returns (ISeriesModule) {
        return ISeriesModule(moduleOf[MODULE]);
    }

    // ---- Deployment ----

    function installModule(address module) external onlyDeployer {
        if (moduleOf[MODULE] != address(0)) revert AlreadyBound();
        _install(MODULE, module);
    }

    function _ready() internal view override returns (bool) {
        return moduleOf[MODULE] != address(0) && policyVersion != 0;
    }

    /// @dev A `COMPROMISED` Series is reconciled for evidence and never corrected (spec §9.7).
    function _stopped() internal view override returns (bool) {
        if (_status == AssetRegistry.Status.COMPROMISED) revert StatusForbids();
        return paused;
    }

    // ---- Policy ----

    function initializePolicy(uint256 version) external onlyRole(POLICY_ADMIN) {
        if (policyVersion != 0) revert AlreadyInitialized();
        if (version == 0) revert InvalidConfiguration();
        policyVersion = version;
        emit PolicyInitialized(version);
    }

    /// @dev The commitment of each change is in the call that `PolicyChanged` keeps.
    function setEligible(uint256 version, bytes32, address wallet, bool eligible_) external policyChange(version) {
        eligible[wallet] = eligible_;
    }

    function setFrozen(uint256 version, bytes32, address wallet, bool frozen_) external policyChange(version) {
        frozen[wallet] = frozen_;
    }

    function setPaused(uint256 version, bytes32, bool paused_) external policyChange(version) {
        paused = paused_;
    }

    function setMarketOpen(uint256 version, bytes32, bool open) external policyChange(version) {
        marketOpen = open;
    }

    /// @notice Moves units of a Wallet from one container to another, as the module allows. The Wallet keeps them.
    function moveUnits(uint256 version, bytes32, address wallet, bytes32 from, bytes32 to, uint256 amount)
        external
        policyChange(version)
    {
        _checkDenomination(amount);
        if (from == CORPORATE_ACTION || to == CORPORATE_ACTION || from == to) revert ForbiddenContainer();
        _module().checkContainers(from, to);
        _move(wallet, from, to, amount);
    }

    /// @notice Sets units of a redemption aside, from the container the module names. Units in an open lock are in none, so
    ///         the lock is settled or cancelled first.
    function setAside(address wallet, bytes32 from, uint256 amount) external {
        if (msg.sender != moduleOf[MODULE]) revert Unauthorized();
        _move(wallet, from, CORPORATE_ACTION, amount);
    }

    function _move(address wallet, bytes32 from, bytes32 to, uint256 amount) internal {
        if (from == AVAILABLE) {
            _take(wallet, amount);
            _contained[wallet] += amount;
        } else {
            containerOf[wallet][from] -= amount;
        }
        if (to == AVAILABLE) {
            balanceOf[wallet] += amount;
            _contained[wallet] -= amount;
        } else {
            containerOf[wallet][to] += amount;
        }
    }

    /// @notice BI's lifecycle status changes (spec §5.11), by the rule the registry mirrors (`SeriesLifecycle`). Only a
    ///         Series without a unit left retires, and the registry learns it from this transition alone. A delegated lock
    ///         may have issued units already, on Noto, whose callback the mirror still waits for. `COMPROMISED` is
    ///         for good, so it needs two keys: one paused the Series, the approver declares it. The approver also retires a
    ///         `COMPROMISED` Series, whose holders a new instance serves, here and in the registry.
    function setStatus(AssetRegistry.Status to, bytes32 instructionCommitment) external onlyActive {
        bool compromised = to == AssetRegistry.Status.COMPROMISED;
        bool wasCompromised = _status == AssetRegistry.Status.COMPROMISED;
        _onlyRole(compromised || wasCompromised ? APPROVER : POLICY_ADMIN);
        if (!SeriesLifecycle.allows(_status, to) || (compromised && !paused)) revert InvalidStatus();
        if (to == AssetRegistry.Status.RETIRED && !wasCompromised) {
            if (totalSupply != 0 || _locks.delegated.length != 0) revert SupplyOutstanding();
            _onBesu(registry, abi.encodeCall(AssetRegistry.retire, (instanceId)));
        }
        emit StatusChanged(_status, to, instructionCommitment);
        _status = to;
    }

    // ---- Awards: the only reason a unit comes into being ----

    /// @notice One officer records an Award, with its own key.
    function proposeAward(bytes32 awardId, AwardTerms calldata terms, bytes32 instructionCommitment)
        external
        onlyActive
        onlyRole(POLICY_ADMIN)
    {
        Award storage a = _awards[awardId];
        _requireState(a, AwardState.NONE);
        if (
            awardId == bytes32(0) || terms.winner == address(0) || terms.payer == address(0) || terms.cash == 0
                || terms.salt == bytes32(0) || terms.deadline == 0 || _isSigningIdentity(terms.winner)
        ) revert InvalidAward();
        _checkDenomination(terms.nominal);
        (a.terms, a.state) = (terms, AwardState.PROPOSED);
        emit AwardProposed(awardId, keccak256(abi.encode(terms)), instructionCommitment);
    }

    /// @notice A second officer, with another key, approves exactly the terms it names.
    function approveAward(bytes32 awardId, bytes32 terms, bytes32 instructionCommitment) external onlyRole(APPROVER) {
        Award storage a = _awards[awardId];
        _requireState(a, AwardState.PROPOSED);
        if (keccak256(abi.encode(a.terms)) != terms) revert InvalidAward();
        a.state = AwardState.APPROVED;
        emit AwardApproved(awardId, instructionCommitment);
    }

    /// @notice The second officer refuses a wrong Award, which can then be recorded again.
    function rejectAward(bytes32 awardId, bytes32 instructionCommitment) external onlyRole(APPROVER) {
        _requireState(_awards[awardId], AwardState.PROPOSED);
        delete _awards[awardId];
        emit AwardRejected(awardId, instructionCommitment);
    }

    /// @notice Prepares the issuance of one Award, which `data` names: its nominal to its winner, before its deadline. The
    ///         units exist only once the lock is spent.
    function onCreateMintLock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != keyOf[MINTER]) revert Unauthorized();
        bytes32 awardId = abi.decode(data, (bytes32));
        Award storage a = _awards[awardId];
        _requireState(a, AwardState.APPROVED);
        AwardTerms storage t = a.terms;
        if (recipients.length != 1 || recipients[0].to != t.winner || recipients[0].amount != t.nominal) {
            revert NotAsAwarded();
        }
        _requireInService();
        _requireWallet(t.winner);
        _module().reserveIssue(t.trancheReference, t.nominal);
        a.state = AwardState.LOCKED;
        awardOf[lockId] = awardId;
        _locks.openMint(lockId, sender, t.nominal, recipients);
        _onBesu(guard, abi.encodeCall(SettlementDeadlineGuard.checkMint, (instanceId, t.deadline)));
        _submitNew(address(0), prepared, ILockableCapability.createLock.selector);
    }

    /// @notice After its deadline an Award that nobody settled is dead: its mint-lock, still in BI's hands, is cancelled. One
    ///         key is enough, because Besu checks the time. Noto sends no callback for it.
    function expireAward(bytes32 lockId, bytes calldata encodedCall) external onlyActive onlyRole(MINTER) {
        bytes32 awardId = awardOf[lockId];
        if (awardId == bytes32(0) || _locks.locks[lockId].delegate != address(0)) revert InvalidDelegate();
        _settleMint(lockId, false);
        _awards[awardId].state = AwardState.DEAD;
        emit AwardExpired(awardId);
        _onBesu(mandateGuard, abi.encodeCall(MandateGuard.requireReached, (_awards[awardId].terms.deadline)));
        _submitOwn(lockId, encodedCall, ILockableCapability.cancelLock.selector);
    }

    /// @dev Issues a spent mint-lock's units, or gives its room in the Tranche back.
    function _settleMint(bytes32 lockId, bool issued) internal {
        Award storage a = _awards[awardOf[lockId]];
        a.state = issued ? AwardState.ISSUED : AwardState.APPROVED;
        _module().settleIssue(a.terms.trancheReference, a.terms.nominal, issued);
        delete awardOf[lockId];
        _locks.closeMint(lockId);
    }

    // ---- Movements of a Wallet's own units ----

    /// @notice A Wallet moves its own available units free of payment. The settlement guard then checks Besu time in the
    ///         same transaction (trading cutoff and freeze window).
    function onTransfer(
        address sender,
        address from,
        address to,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        UnlockRecipient[] memory recipients = new UnlockRecipient[](1);
        recipients[0] = UnlockRecipient(to, amount);
        _checkTrade(sender, from, amount, LOCK_FOP, recipients, data);
        _take(from, amount);
        balanceOf[to] += amount;
        _onBesu(guard, abi.encodeCall(SettlementDeadlineGuard.checkTransfer, (instanceId)));
        _submitNew(from, prepared, NOTO_TRANSFER);
    }

    /// @notice A Wallet locks its own available units, with the spend prepared. `data` starts with what the lock is for, and
    ///         the module decides whether that is allowed.
    function onCreateTransferLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        UnlockRecipient[] calldata recipients,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        bytes32 purpose = bytes32(data[:32]);
        _checkTrade(sender, from, amount, purpose, recipients, data);
        if (balanceOf[from] < amount) revert InsufficientBalance();
        _locks.open(balanceOf, lockId, from, amount);
        _locks.prepare(lockId, from, recipients);
        purposeOf[lockId] = purpose;
        _submitNew(from, prepared, ILockableCapability.createLock.selector);
    }

    /// @dev What every new movement needs; never applied to a return (§6.4).
    function _checkTrade(
        address sender,
        address from,
        uint256 amount,
        bytes32 purpose,
        UnlockRecipient[] memory recipients,
        bytes calldata data
    ) internal view {
        if (sender != from) revert Unauthorized();
        _requireInService();
        if (!marketOpen) revert MarketClosed();
        _requireWallet(from);
        for (uint256 i; i < recipients.length; i++) {
            address to = recipients[i].to;
            if (to == from || _isSigningIdentity(to)) revert InvalidRecipient();
            _requireWallet(to);
            _checkDenomination(recipients[i].amount);
        }
        _module().checkMovement(purpose, from, amount, recipients, data);
    }

    /// @dev A mint-lock is never the minter's to take back: its units exist only for the Award.
    function _takenBack(bytes32 lockId) internal override {
        if (awardOf[lockId] != bytes32(0)) revert Unsupported();
        delete purposeOf[lockId];
    }

    /// @notice A Wallet's lock goes only to an atom that settles a trade of this very Series under the rules for trades, from
    ///         an admitted settlement factory, which Besu checks in this transaction, or, once prepared back, to its owner.
    ///         A mint-lock goes only to the atom that already holds, and will spend, the
    ///         payment of its Award, before the deadline; never to the minter.
    function onDelegateLock(address sender, bytes32 lockId, address delegate, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        if (!_locks.delegate(lockId, sender, delegate)) {
            _requireInService();
            bytes32 awardId = awardOf[lockId];
            if (awardId == bytes32(0)) {
                _checkLease(sender);
                _requireWallet(sender);
                _onBesu(registry, abi.encodeCall(AssetRegistry.requireTradeContract, (delegate, instanceId)));
            } else {
                _checkLease(address(0));
                AwardTerms storage t = _awards[awardId].terms;
                _onBesu(guard, abi.encodeCall(SettlementDeadlineGuard.checkMint, (instanceId, t.deadline)));
                _requirePaid(delegate, t.payer, _module().treasury(), t.cash, awardId, t.salt);
            }
        }
        _submit(prepared, ILockableCapability.delegateLock.selector);
    }

    /// @dev Besu reverts unless `atom` holds, and will spend, the RD lock that pays exactly this.
    function _requirePaid(address atom, address payer, address payee, uint256 amount, bytes32 id, bytes32 salt)
        internal
    {
        bytes32 fingerprint = awardFingerprint(payer, payee, amount, noto, id, salt);
        _onBesu(awardPayments, abi.encodeCall(AwardPayments.requirePaid, (rdInstance, atom, fingerprint)));
    }

    function _settle(bytes32 lockId, UnlockRecipient[] calldata recipients) internal override {
        if (awardOf[lockId] == bytes32(0)) {
            _locks.settle(balanceOf, lockId, recipients);
            delete purposeOf[lockId];
            return;
        }
        // A cancelled mint-lock gives nobody anything.
        if (recipients.length != 0) {
            if (keccak256(abi.encode(recipients)) != _locks.locks[lockId].spend) {
                revert TransferLocks.UnexpectedUnlock();
            }
            balanceOf[recipients[0].to] += recipients[0].amount;
            totalSupply += recipients[0].amount;
        }
        _settleMint(lockId, recipients.length != 0);
    }

    // ---- Redemption: the only reason a unit ends ----

    /// @notice Redeems one holder: BI burns the units an event set aside, exactly once, and in the same Besu transaction the
    ///         atom that `data` names pays the holder. `data` is (event, atom, salt of the payment). The bank does nothing.
    ///         The atom names this hook's privacy group as an executor, and its only leg is the payment.
    function onBurn(
        address sender,
        address from,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != keyOf[REDEEMER]) revert Unauthorized();
        if (_status == AssetRegistry.Status.COMPROMISED || _status == AssetRegistry.Status.RETIRED) {
            revert StatusForbids();
        }
        if (frozen[from]) revert WalletFrozen();
        (bytes32 eventId, address atom, bytes32 salt) = abi.decode(data, (bytes32, address, bytes32));
        Payoff memory p = _module().redeem(eventId, from, amount);
        containerOf[from][CORPORATE_ACTION] -= amount;
        _contained[from] -= amount;
        totalSupply -= amount;
        _onBesu(guard, abi.encodeCall(SettlementDeadlineGuard.checkRedemption, (instanceId, p.due)));
        _requirePaid(atom, _module().treasury(), p.beneficiary, p.amount, p.entitlementId, salt);
        _submitNew(from, prepared, NOTO_TRANSFER);
        _onBesu(atom, abi.encodeCall(RestrictedAtom.execute, ()));
    }

    // Paths of Noto this hook never uses: no unit without an Award, and no holder burns its own.

    function onMint(address, address, uint256, bytes calldata, PreparedTransaction calldata) external pure {
        revert Unsupported();
    }

    function onCreateBurnLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata)
        external
        pure
    {
        revert Unsupported();
    }

    // ---- Internals ----

    /// @dev Noto ended a mint-lock without a callback: BI read that the winner received the units, or nobody did. The
    ///      adjustments credit the units themselves.
    function _correct(bytes32 lockId, uint256[] memory credits, TransferLocks.Adjustment[] calldata adjustments)
        internal
        override
    {
        bytes32 awardId = awardOf[lockId];
        if (awardId == bytes32(0)) {
            totalSupply -= _locks.drop(lockId);
            delete purposeOf[lockId];
            return;
        }
        if (_locks.locks[lockId].delegate == address(0)) revert TransferLocks.NotDelegated();
        AwardTerms storage t = _awards[awardId].terms;
        _settleMint(lockId, _take(credits, adjustments, t.winner, t.nominal, true));
    }

    function _take(address wallet, uint256 amount) internal {
        if (balanceOf[wallet] < amount) revert InsufficientBalance();
        balanceOf[wallet] -= amount;
    }

    function _requireState(Award storage a, AwardState state) internal view {
        if (a.state != state) revert InvalidAwardState(a.state);
    }

    function _requireInService() internal view {
        if (_status != AssetRegistry.Status.ACTIVE) revert StatusForbids();
        if (paused) revert SeriesPaused();
    }

    function _requireWallet(address wallet) internal view {
        if (!eligible[wallet]) revert NotEligible();
        if (frozen[wallet]) revert WalletFrozen();
    }

    function _checkDenomination(uint256 amount) internal view {
        if (amount == 0 || amount % denomination != 0) revert NotDenominationMultiple();
    }
}
