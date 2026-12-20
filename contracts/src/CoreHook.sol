// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {KeyRing} from "./KeyRing.sol";
import {LeaseGuard} from "./LeaseGuard.sol";
import {MandateGuard} from "./MandateGuard.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @notice What a core hook asks of any module when it installs it.
interface IHookModule {
    /// @notice Called once, in the transition that installs this module. It reverts unless the module is ready to take over
    ///         from `previous`, which is zero for the first one; the previous module then stays.
    function takeOver(address previous) external;
}

/// @title CoreHook
/// @notice What the RD hook and the hook of a Series share (spec §4.2, §4.3): BI's keys, the binding to one Noto, the mirror
///         and its locks, the lease, mirror correction, and the replacement of the modules that hold the rules. A core hook
///         is never replaced while its asset circulates; a module is, without touching a balance.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto. The
///      external calls are the prepared Noto call (Noto address and expected selector) and fixed contracts on Besu. A lock
///      returns to its owner without asking a module, so no module can hold an asset back.
abstract contract CoreHook is INotoHooks, KeyRing {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));

    /// @notice Administers policy and proposes modules.
    bytes32 public constant POLICY_ADMIN = "bi.policy.admin";
    /// @notice The recovery identity (spec §2.3, §9.7): mirror correction only, under BI's maker-checker.
    bytes32 public constant RECOVERY = "bi.recovery";

    error InvalidConfiguration();
    error AlreadyBound();
    error NotActive();
    error AlreadyActive();
    error NotReady();
    error WrongNoto();
    error WrongNotoCall();
    error Unsupported();
    error InvalidRecipient();
    error InvalidDelegate();
    error InvalidModule();
    error NotInReconciliationOrPause();

    /// @notice The Signing Identities every core hook has, each a different key, and the contracts on Besu.
    struct Common {
        /// Noto's notary, fixed with the token: the only caller of the Noto entry points.
        address notary;
        address policyAdmin;
        address approver;
        address keyRecovery;
        address recovery;
        address registry;
        address leaseGuard;
        address mandateGuard;
        address awardPayments;
        bytes32 instanceId;
    }

    struct ModuleProposal {
        address module;
        uint64 notBefore;
        bool confirmed;
    }

    event Activated();
    event ModuleProposed(bytes32 indexed slot, address module, uint64 notBefore, bytes32 instructionCommitment);
    event ModuleConfirmed(bytes32 indexed slot, address module);
    event ModuleInstalled(bytes32 indexed slot, address from, address to);
    /// @notice The private audit trail of a mirror correction (spec §9.7 control 6).
    event MirrorCorrected(
        bytes32[] settledLocks, TransferLocks.Adjustment[] adjustments, bytes32 instructionCommitment
    );

    address public immutable notary;
    /// @notice The deployment identity: binds Noto, installs the first modules and activates.
    address public immutable deployer;
    address public immutable registry;
    /// @notice The lease guard on Besu (spec §9.6), checked before the Noto call of every new operation.
    address public immutable leaseGuard;
    address public immutable mandateGuard;
    address public immutable awardPayments;
    bytes32 public immutable instanceId;

    address public noto;
    bool public active;

    mapping(bytes32 slot => address) public moduleOf;
    mapping(bytes32 slot => ModuleProposal) public moduleProposals;

    /// @notice The mirror: derived from hook callbacks and reconciled against Noto, never a source of ownership.
    ///         `balanceOf` is what a Wallet may spend; a locked amount is in `lockedBalanceOf` until its lock is spent or
    ///         returned.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;
    TransferLocks.Book internal _locks;

    constructor(Common memory c) KeyRing(POLICY_ADMIN) {
        if (
            c.registry == address(0) || c.leaseGuard == address(0) || c.mandateGuard == address(0)
                || c.awardPayments == address(0) || c.instanceId == bytes32(0)
        ) revert InvalidConfiguration();
        _setKey(POLICY_ADMIN, c.policyAdmin);
        _setKey(APPROVER, c.approver);
        _setKey(KEY_RECOVERY, c.keyRecovery);
        _setKey(RECOVERY, c.recovery);
        // Fixed identities, named so that they never take another role or hold the asset.
        _reserveKey("notary", c.notary);
        _reserveKey("deployer", msg.sender);
        notary = c.notary;
        deployer = msg.sender;
        registry = c.registry;
        leaseGuard = c.leaseGuard;
        mandateGuard = c.mandateGuard;
        awardPayments = c.awardPayments;
        instanceId = c.instanceId;
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        _;
    }

    modifier onlyActive() {
        if (!active) revert NotActive();
        _;
    }

    /// @dev Every Noto entry point: from the notary, once active, for the bound Noto only.
    modifier fromNoto(PreparedTransaction calldata prepared) {
        _fromNoto(prepared.contractAddress);
        _;
    }

    function _fromNoto(address target) internal view {
        if (msg.sender != notary) revert Unauthorized();
        if (!active) revert NotActive();
        if (target != noto) revert WrongNoto();
    }

    // ---- Deployment ----

    function bindNoto(address noto_) external onlyDeployer {
        if (noto != address(0)) revert AlreadyBound();
        if (noto_ == address(0)) revert InvalidConfiguration();
        noto = noto_;
    }

    /// @notice Activates the hook and, in the same Pente transition, moves the registry entry `DEPLOYED → ACTIVE`
    ///         (AC-02.5). Fails closed until Noto is bound, the modules are installed and policy is initialized; if the
    ///         registry refuses, the whole transition reverts.
    function activate() external onlyDeployer {
        if (active) revert AlreadyActive();
        if (noto == address(0) || !_ready()) revert NotReady();
        active = true;
        emit Activated();
        _onBesu(registry, abi.encodeCall(AssetRegistry.activate, (instanceId)));
    }

    /// @dev Whether the modules are installed and policy is initialized.
    function _ready() internal view virtual returns (bool);

    // ---- Modules: one key proposes, another confirms, and the module takes over from a set time on. What circulates, its
    //      locks and every used reference stay where they are. ----

    /// @notice A new proposal replaces the one that waits.
    function proposeModule(bytes32 slot, address module, uint64 notBefore, bytes32 instructionCommitment)
        external
        onlyRole(POLICY_ADMIN)
    {
        if (moduleOf[slot] == address(0) || module.code.length == 0) revert InvalidModule();
        moduleProposals[slot] = ModuleProposal(module, notBefore, false);
        emit ModuleProposed(slot, module, notBefore, instructionCommitment);
    }

    function confirmModule(bytes32 slot, address module, uint64 notBefore) external onlyRole(APPROVER) {
        ModuleProposal storage p = moduleProposals[slot];
        if (p.module == address(0) || p.module != module || p.notBefore != notBefore) revert InvalidModule();
        p.confirmed = true;
        emit ModuleConfirmed(slot, module);
    }

    /// @notice Installs a confirmed module. Besu refuses it before its time, and the module refuses it unless it is ready to
    ///         take over from the one in place; either way nothing changes.
    function replaceModule(bytes32 slot) external onlyRole(POLICY_ADMIN) {
        ModuleProposal memory p = moduleProposals[slot];
        if (!p.confirmed) revert InvalidModule();
        delete moduleProposals[slot];
        _install(slot, p.module);
        _onBesu(mandateGuard, abi.encodeCall(MandateGuard.requireReached, (p.notBefore)));
    }

    function _install(bytes32 slot, address module) internal {
        if (module.code.length == 0) revert InvalidModule();
        address previous = moduleOf[slot];
        moduleOf[slot] = module;
        IHookModule(module).takeOver(previous);
        emit ModuleInstalled(slot, previous, module);
    }

    // ---- Views ----

    function lockedBalanceOf(address wallet) external view returns (uint256) {
        return _locks.lockedBalanceOf[wallet];
    }

    /// @notice All a Wallet owns by the mirror, whatever it may do with it: what reconciliation compares with Noto.
    function holdingOf(address wallet) public view virtual returns (uint256) {
        return balanceOf[wallet] + _locks.lockedBalanceOf[wallet];
    }

    function lockOf(bytes32 lockId) external view returns (TransferLocks.Lock memory) {
        return _locks.locks[lockId];
    }

    /// @notice Every lock the mirror holds as delegated: BI's backend checks them all during post-restart event catch-up.
    function delegatedLocks() external view returns (bytes32[] memory) {
        return _locks.delegated;
    }

    // ---- Locks ----

    /// @notice A lock's owner takes it back: the spend is prepared again, only to the owner, and no policy stops it. The lock
    ///         then serves no settlement any more.
    function onPrepareUnlock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (!_locks.prepare(lockId, sender, recipients)) revert Unsupported();
        _takenBack(lockId);
        _submit(prepared, ILockableCapability.updateLock.selector);
    }

    function _takenBack(bytes32 lockId) internal virtual;

    /// @notice After the delegate spent or cancelled a lock on Besu: updates the mirror, if the outcome is the prepared
    ///         spend or the return to the owner (spec §4.7 rule 7). No policy applies: the ledger already settled.
    function handleDelegateUnlock(address, bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata)
        external
        onlyActive
    {
        if (msg.sender != notary) revert Unauthorized();
        _settle(lockId, recipients);
    }

    function _settle(bytes32 lockId, UnlockRecipient[] calldata recipients) internal virtual;

    // Paths of Noto neither hook uses: a lock and its spend are made in one step.

    function onLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata) external pure {
        revert Unsupported();
    }

    function onUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata)
        external
        pure
    {
        revert Unsupported();
    }

    function onPrepareMintUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata
    ) external pure {
        revert Unsupported();
    }

    function onPrepareBurnUnlock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata)
        external
        pure
    {
        revert Unsupported();
    }

    // ---- Mirror correction ----

    /// @notice Mirror correction (spec §9.7, AC-14.3): a failed `handleDelegateUnlock` callback is final, so the recovery
    ///         identity, under BI's maker-checker, brings the mirror back to canonical Noto. It drops delegated locks Noto
    ///         has already ended (the lease guard checks each on Besu), then moves mirrored balances by the differences BI
    ///         read from Noto. It never calls Noto: canonical ownership and supply stay as they are. Only while the instance
    ///         is in reconciliation (a dropped lock is an unapplied unlock, whose owner starts nothing) or stopped. The
    ///         adjustments are differences, so what other Wallets move meanwhile stays.
    ///         BI's backend reruns reconciliation afterwards.
    function correctMirror(
        bytes32[] calldata settledLocks,
        TransferLocks.Adjustment[] calldata adjustments,
        bytes32 instructionCommitment
    ) external onlyActive onlyRole(RECOVERY) {
        if (!_stopped() && settledLocks.length == 0) revert NotInReconciliationOrPause();
        uint256[] memory credits = new uint256[](adjustments.length);
        for (uint256 i; i < adjustments.length; i++) {
            // casting to uint256 is safe because the amount is positive
            // forge-lint: disable-next-line(unsafe-typecast)
            if (adjustments[i].amount > 0) credits[i] = uint256(adjustments[i].amount);
        }
        for (uint256 i; i < settledLocks.length; i++) {
            _correct(settledLocks[i], credits, adjustments);
        }
        totalSupply = TransferLocks.adjust(balanceOf, totalSupply, adjustments);
        if (settledLocks.length > 0) {
            _onBesu(leaseGuard, abi.encodeCall(LeaseGuard.requireUnlocked, (noto, settledLocks)));
        }
        emit MirrorCorrected(settledLocks, adjustments, instructionCommitment);
    }

    /// @dev Whether BI stopped new operations, so a correction cannot run beside one. It reverts where the mirror is
    ///      never corrected.
    function _stopped() internal view virtual returns (bool);

    /// @dev Drops one delegated lock that Noto ended.
    function _correct(bytes32 lockId, uint256[] memory credits, TransferLocks.Adjustment[] calldata adjustments)
        internal
        virtual;

    /// @dev Whether a correction still credits `wallet` with `amount`; `use` takes it out, so it explains one lock only.
    function _take(
        uint256[] memory credits,
        TransferLocks.Adjustment[] calldata adjustments,
        address wallet,
        uint256 amount,
        bool use
    ) internal pure returns (bool) {
        for (uint256 i; i < credits.length; i++) {
            if (adjustments[i].wallet != wallet || credits[i] < amount) continue;
            if (use) credits[i] -= amount;
            return true;
        }
        return false;
    }

    // ---- Internals ----

    /// @dev The hook's Signing Identities, past ones too, never hold the asset (spec §2.3).
    function _isSigningIdentity(address account) internal view returns (bool) {
        return roleOf[account] != bytes32(0);
    }

    /// @dev A call Pente makes on Besu in the transaction of this transition: if it reverts, so does all of it.
    function _onBesu(address target, bytes memory encodedCall) internal {
        emit PenteExternalCall(target, encodedCall);
    }

    /// @dev Passes the prepared Noto call on, only if it is the call this hook path expects.
    function _submit(PreparedTransaction calldata prepared, bytes4 selector) internal {
        if (prepared.encodedCall.length < 4 || bytes4(prepared.encodedCall[:4]) != selector) revert WrongNotoCall();
        _onBesu(prepared.contractAddress, prepared.encodedCall);
    }

    /// @dev A new operation of `wallet`: the lease guard first, then the Noto call, in one transition.
    function _submitNew(address wallet, PreparedTransaction calldata prepared, bytes4 selector) internal {
        _checkLease(wallet);
        _submit(prepared, selector);
    }

    /// @dev Passes on a call for a lock this hook's own group still holds, only if it is `selector` for that very lock.
    function _submitOwn(bytes32 lockId, bytes calldata encodedCall, bytes4 selector) internal {
        if (encodedCall.length < 36 || bytes4(encodedCall[:4]) != selector || bytes32(encodedCall[4:36]) != lockId) {
            revert WrongNotoCall();
        }
        _onBesu(noto, encodedCall);
    }

    /// @dev The lease and the startup barrier (spec §9.6): reverts the whole transition on Besu while either is closed. The
    ///      barrier asks about the locks of `wallet`, whose units move, and no other: any bank ends its own lock on Besu
    ///      when it likes, and that must not stop the rest. Until its callback arrives the mirror shows every other Wallet
    ///      no more than it has, still counts what is on its way to it, and keeps the room and the supply the lock took.
    ///      Zero, for what comes into being, asks for the lease alone.
    function _checkLease(address wallet) internal {
        _onBesu(leaseGuard, abi.encodeCall(LeaseGuard.check, (noto, _locks.delegatedBy[wallet])));
    }
}
