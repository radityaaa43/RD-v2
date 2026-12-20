// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {AwardPayments, awardFingerprint} from "./AwardPayments.sol";
import {Debit, DebitApproval, IRdModule, IRdObligation, IRdPolicy, IRdServicing, Movement} from "./IRdModules.sol";
import {KeyRing} from "./KeyRing.sol";
import {LeaseGuard} from "./LeaseGuard.sol";
import {MandateGuard} from "./MandateGuard.sol";
import {AWARD_PAYMENT, ISSUANCE, PROCEEDS_SWEEP, REDEMPTION} from "./RdKinds.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title RdCoreHook
/// @notice What must always hold for RD (spec §4.2, §4.3): supply, balances, locks and single-use Conversion References.
///         It runs privately in RD's BI-only Pente group as the hook of RD's Noto token. Noto stays canonical for
///         ownership; the mirror here is derived from hook callbacks. RD never matures, so this contract is never
///         replaced: every rule that may change is in a module (`IRdModules.sol`), and BI replaces a module without
///         touching a balance.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto. The
///      external calls are the prepared Noto call (Noto address and expected selector) and fixed contracts on Besu: the
///      registry, the lease guard before every new operation (§9.6), the mandate guard and the award payments. A lock
///      returns to its owner without asking a module, so no module can hold RD back.
contract RdCoreHook is INotoHooks, KeyRing {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    /// @dev One sen at ledger scale 4 (spec §2.7): every RD settlement amount is a multiple of it.
    uint256 internal constant SEN = 100;

    /// @notice Administers policy and proposes modules.
    bytes32 public constant POLICY_ADMIN = "bi.policy.admin";
    /// @notice The only Signing Identity whose mint is accepted. It never registers or voids references.
    bytes32 public constant MINTER = "bi.rd.minter";
    /// @notice Registers Conversion References against verified funding, and voids them.
    bytes32 public constant CONVERSION_REGISTRAR = "bi.rd.conversion.registrar";
    /// @notice The only delegate of an RD Redemption burn-lock (AC-05.1). It never owns RD.
    bytes32 public constant REDEMPTION_DELEGATE = "bi.rd.redemption";
    /// @notice Authorizes coupon and principal payments from approved terms.
    bytes32 public constant SERVICER = "bi.coupon.servicer";
    /// @notice Debits a bank, only as the bank agreed.
    bytes32 public constant OPERATOR = "bi.rd.operator";
    /// @notice The recovery identity (spec §2.3, §9.7): mirror correction only, under BI's maker-checker.
    bytes32 public constant RECOVERY = "bi.recovery";

    bytes32 public constant POLICY = "RdPolicy";
    bytes32 public constant OBLIGATION = "RdObligation";
    bytes32 public constant SERVICING = "RdServicing";

    error InvalidConfiguration();
    error AlreadyBound();
    error NotActive();
    error AlreadyActive();
    error NotReady();
    error WrongNoto();
    error WrongNotoCall();
    error Unsupported();
    error InvalidReference();
    error AlreadyRegistered();
    error ReferenceMismatch();
    error InvalidRecipient();
    error InvalidDelegate();
    error InvalidModule();
    error TokenPaused();
    error NotWholeSen();
    error ReservedFunds();
    error NotInReconciliationOrPause();

    enum ReferenceStatus {
        NONE,
        REGISTERED,
        USED,
        VOIDED
    }

    /// @notice The Signing Identities, each a different key, and the contracts on Besu.
    struct Configuration {
        /// Noto's notary, fixed with the token: the only caller of the Noto entry points.
        address notary;
        address policyAdmin;
        address approver;
        address keyRecovery;
        address minter;
        address conversionRegistrar;
        address redemptionDelegate;
        address servicer;
        address operator;
        address recovery;
        address registry;
        address leaseGuard;
        address mandateGuard;
        address awardPayments;
        bytes32 instanceId;
    }

    /// @notice A Conversion Reference: the one mint or sweep burn that Wallet, amount and confirmation allow.
    struct ConversionReference {
        bytes32 kind;
        address wallet;
        uint256 amount;
        bytes32 rtgsConfirmation;
        /// The event a funding is for; zero for an issuance or a sweep.
        bytes32 eventId;
        ReferenceStatus status;
    }

    /// @dev What the hook keeps of an open lock besides the mirror's own record.
    struct LockTerms {
        bytes32 kind;
        /// The Award payment recorded on Besu at the hand-over; zero for any other lock.
        bytes32 fingerprint;
        /// A lock whose prepared spend is the burn of an RD Redemption.
        bool burn;
        /// A lock that uses a servicing authorization.
        bool servicing;
        /// Its prepared recipients, whose committed incoming settlement it is.
        UnlockRecipient[] incoming;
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

    /// @dev Keyed by the commitment the mint or burn carries as its Noto `data`; the plaintext reference never goes
    ///      on-ledger.
    mapping(bytes32 key => ConversionReference) internal _references;

    /// @notice The mirror: derived from hook callbacks and reconciled against Noto, never a source of ownership.
    ///         `balanceOf` is the unlocked balance; locked RD is in `lockedBalanceOf` until its lock is spent or returned.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;
    TransferLocks.Book internal _locks;
    /// @notice A Wallet's committed incoming settlements: the prepared spends of locks addressed to it, not yet settled.
    mapping(address wallet => uint256) public incomingOf;
    mapping(bytes32 lockId => LockTerms) internal _terms;

    constructor(Configuration memory c) KeyRing(POLICY_ADMIN) {
        if (
            c.registry == address(0) || c.leaseGuard == address(0) || c.mandateGuard == address(0)
                || c.awardPayments == address(0)
        ) revert InvalidConfiguration();
        _setKey(POLICY_ADMIN, c.policyAdmin);
        _setKey(APPROVER, c.approver);
        _setKey(KEY_RECOVERY, c.keyRecovery);
        _setKey(MINTER, c.minter);
        _setKey(CONVERSION_REGISTRAR, c.conversionRegistrar);
        _setKey(REDEMPTION_DELEGATE, c.redemptionDelegate);
        _setKey(SERVICER, c.servicer);
        _setKey(OPERATOR, c.operator);
        _setKey(RECOVERY, c.recovery);
        // Fixed identities, named so that they never take another role or hold RD.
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

    /// @notice Installs the first modules, once, before activation.
    function installModules(address policy, address obligation, address servicing) external onlyDeployer {
        if (moduleOf[POLICY] != address(0)) revert AlreadyBound();
        _install(POLICY, policy);
        _install(OBLIGATION, obligation);
        _install(SERVICING, servicing);
    }

    /// @notice Activates the hook and, in the same Pente transition, moves the registry entry `DEPLOYED → ACTIVE`
    ///         (AC-02.5). Fails closed until Noto is bound, the modules are installed and policy is initialized; if the
    ///         registry refuses, the whole transition reverts.
    function activate() external onlyDeployer {
        if (active) revert AlreadyActive();
        if (noto == address(0) || moduleOf[POLICY] == address(0) || _policy().policyVersion() == 0) revert NotReady();
        active = true;
        emit Activated();
        emit PenteExternalCall(registry, abi.encodeCall(AssetRegistry.activate, (instanceId)));
    }

    // ---- Modules: one key proposes, another confirms, and the module takes over from a set time on. RD in circulation,
    //      its locks and the used references and mandates stay where they are. ----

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
        emit PenteExternalCall(mandateGuard, abi.encodeCall(MandateGuard.requireReached, (p.notBefore)));
    }

    function _install(bytes32 slot, address module) internal {
        if (module.code.length == 0) revert InvalidModule();
        address previous = moduleOf[slot];
        moduleOf[slot] = module;
        IRdModule(module).takeOver(previous);
        emit ModuleInstalled(slot, previous, module);
    }

    function _policy() internal view returns (IRdPolicy) {
        return IRdPolicy(moduleOf[POLICY]);
    }

    function _servicing() internal view returns (IRdServicing) {
        return IRdServicing(moduleOf[SERVICING]);
    }

    // ---- Views ----

    function lockedBalanceOf(address wallet) external view returns (uint256) {
        return _locks.lockedBalanceOf[wallet];
    }

    function lockOf(bytes32 lockId) external view returns (TransferLocks.Lock memory) {
        return _locks.locks[lockId];
    }

    /// @notice The locks the mirror holds as delegated: BI's backend checks them during post-restart event catch-up.
    function delegatedLocks() external view returns (bytes32[] memory) {
        return _locks.delegated;
    }

    function conversionReference(bytes32 key) external view returns (ConversionReference memory) {
        return _references[key];
    }

    // ---- Conversion References ----

    /// @notice Records a Conversion Reference; a key is registered only once. Every mint needs the confirmation that its
    ///         funding arrived. An issuance and a sweep name no event; every other kind funds exactly one.
    function registerConversionReference(
        bytes32 key,
        bytes32 kind,
        address wallet,
        uint256 amount,
        bytes32 rtgsConfirmation,
        bytes32 eventId
    ) external onlyActive onlyRole(CONVERSION_REGISTRAR) {
        // The hook pause is BI's containment of a COMPROMISED RD (spec §5.11, ADR-0021): no new conversion starts.
        if (_policy().paused()) revert TokenPaused();
        if (
            kind == bytes32(0) || wallet == address(0) || _isSigningIdentity(wallet) || amount == 0
                || (rtgsConfirmation == bytes32(0)) != (kind == PROCEEDS_SWEEP)
                || (eventId == bytes32(0)) != (kind == ISSUANCE || kind == PROCEEDS_SWEEP)
        ) revert InvalidReference();
        if (amount % SEN != 0) revert NotWholeSen();
        if (_references[key].status != ReferenceStatus.NONE) revert AlreadyRegistered();
        _references[key] =
            ConversionReference(kind, wallet, amount, rtgsConfirmation, eventId, ReferenceStatus.REGISTERED);
    }

    /// @notice Voids an unused reference, so its pending mint fails (void-before-compensate, spec §5.2). One that was never
    ///         registered is voided too: a registration that arrives late is then refused.
    function voidConversionReference(bytes32 key) external onlyActive onlyRole(CONVERSION_REGISTRAR) {
        if (uint8(_references[key].status) > uint8(ReferenceStatus.REGISTERED)) revert InvalidReference();
        _references[key].status = ReferenceStatus.VOIDED;
    }

    /// @dev Uses up the reference `data` names, for exactly this Wallet and amount.
    function _use(bytes calldata data, address wallet, uint256 amount, bool burn)
        internal
        returns (ConversionReference storage ref)
    {
        if (data.length != 32) revert InvalidReference();
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        ref = _references[bytes32(data)];
        if (ref.status != ReferenceStatus.REGISTERED) revert InvalidReference();
        if ((ref.kind == PROCEEDS_SWEEP) != burn || ref.wallet != wallet || ref.amount != amount) {
            revert ReferenceMismatch();
        }
        ref.status = ReferenceStatus.USED;
    }

    // ---- Noto entry points ----

    /// @notice Mints only for `bi.rd.minter`, using up one registered reference bound to `to` and `amount`. What funds an
    ///         event is set aside for it at once.
    function onMint(
        address sender,
        address to,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != keyOf[MINTER]) revert Unauthorized();
        ConversionReference storage ref = _use(data, to, amount, false);
        totalSupply += amount;
        balanceOf[to] += amount;
        if (ref.eventId != bytes32(0)) _servicing().reserve(ref.eventId, ref.kind, to, amount);
        _check(ref.kind, address(0), to, amount, amount, 0);
        _submitNew(prepared, NOTO_MINT);
    }

    /// @notice Moves RD for its owner, or for BI as the owner agreed. Any refusal reverts the whole Noto transfer (T5).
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
        _requireRecipients(from, recipients);
        (bytes32 kind,) = _authorize(Debit(sender, from, recipients, amount, 0, data));
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        _check(kind, from, to, amount, amount, _spendable(from));
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @notice The proceeds sweep (spec §5.11): a Wallet burns its own RD under a sweep's reference. A bank ends its RD only
    ///         through a burn-lock. BI burns a bank's RD only as the obligation module allows.
    function onBurn(
        address sender,
        address from,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        bytes32 kind = PROCEEDS_SWEEP;
        if (sender == from) _use(data, from, amount, true);
        else (kind,) = _authorize(Debit(sender, from, new UnlockRecipient[](0), amount, 0, data));
        balanceOf[from] -= amount;
        totalSupply -= amount;
        _check(kind, from, address(0), amount, amount, _spendable(from));
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @notice A Wallet locks its own RD for a settlement, with the spend prepared: the RD leg of a DvP (spec §5.0).
    ///         `data` says what the lock is for, as the modules read it. For an Award it is
    ///         (`AWARD_PAYMENT`, securities token, Award id, salt), and the payment is recorded on Besu at the hand-over.
    function onCreateTransferLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        UnlockRecipient[] calldata recipients,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        _requireRecipients(from, recipients);
        _locks.open(balanceOf, lockId, from, amount);
        _locks.prepare(lockId, from, recipients);
        _commit(lockId, from, amount, recipients, data);
        _submitNew(prepared, ILockableCapability.createLock.selector);
    }

    /// @dev What a new lock is for, and its recipients' committed incoming settlements.
    function _commit(
        bytes32 lockId,
        address from,
        uint256 amount,
        UnlockRecipient[] calldata recipients,
        bytes calldata data
    ) internal {
        LockTerms storage t = _terms[lockId];
        (t.kind, t.servicing) = _authorize(Debit(from, from, recipients, amount, lockId, data));
        if (data.length >= 32 && bytes32(data[:32]) == AWARD_PAYMENT) {
            if (recipients.length != 1) revert InvalidRecipient();
            (, address securitiesNoto, bytes32 awardId, bytes32 salt) =
                abi.decode(data, (bytes32, address, bytes32, bytes32));
            t.fingerprint = awardFingerprint(from, recipients[0].to, amount, securitiesNoto, awardId, salt);
        }
        uint256 fromAfter = _spendable(from);
        for (uint256 i; i < recipients.length; i++) {
            incomingOf[recipients[i].to] += recipients[i].amount;
            t.incoming.push(recipients[i]);
            _check(t.kind, from, recipients[i].to, recipients[i].amount, amount, fromAfter);
        }
    }

    /// @notice RD Redemption step 2 (spec §5.4): the bank burn-locks its own RD with the burn prepared. The RD stays supply
    ///         until the burn.
    function onCreateBurnLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (amount == 0 || amount % SEN != 0) revert NotWholeSen();
        _locks.open(balanceOf, lockId, from, amount);
        _locks.locks[lockId].spend = keccak256(abi.encode(new UnlockRecipient[](0)));
        _terms[lockId].kind = REDEMPTION;
        _terms[lockId].burn = true;
        _check(REDEMPTION, from, address(0), amount, amount, _spendable(from));
        _submitNew(prepared, ILockableCapability.createLock.selector);
    }

    /// @notice A lock's owner takes it back: the spend is prepared again, only to the owner, and no policy stops it. The lock
    ///         then pays no Award and is no redemption.
    function onPrepareUnlock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (!_locks.prepare(lockId, sender, recipients)) revert Unsupported();
        _releaseIncoming(lockId);
        LockTerms storage t = _terms[lockId];
        t.burn = false;
        t.fingerprint = 0;
        _submit(prepared, ILockableCapability.updateLock.selector);
    }

    /// @notice The owner hands its lock over. A burn-lock goes to `bi.rd.redemption` only, and nothing else ever does
    ///         (AC-05.1). Any other lock goes only to a contract of an admitted settlement factory, which Besu checks in
    ///         this transaction, or, once prepared back, to its owner.
    function onDelegateLock(address sender, bytes32 lockId, address delegate, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        if (!_locks.delegate(lockId, sender, delegate)) {
            LockTerms storage t = _terms[lockId];
            if (t.burn != (delegate == keyOf[REDEMPTION_DELEGATE])) revert InvalidDelegate();
            _policy().checkDelegation(t.kind, sender);
            _checkLease();
            if (t.fingerprint != bytes32(0)) {
                emit PenteExternalCall(
                    awardPayments,
                    abi.encodeCall(AwardPayments.recordPayment, (instanceId, delegate, lockId, t.fingerprint))
                );
            } else if (!t.burn) {
                emit PenteExternalCall(registry, abi.encodeCall(AssetRegistry.requireSettlementContract, (delegate)));
            }
        }
        _submit(prepared, ILockableCapability.delegateLock.selector);
    }

    /// @notice After the delegate spent or cancelled a lock on Besu: updates the mirror, if the outcome is the prepared
    ///         spend or the return to the owner (spec §4.7 rule 7). A burn reduces the supply by what nobody received.
    function handleDelegateUnlock(address, bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata)
        external
        onlyActive
    {
        if (msg.sender != notary) revert Unauthorized();
        _settle(lockId, recipients);
    }

    /// @notice Spends a lock still held here, for the obligation module: before a hand-over the spender on Besu is this
    ///         hook's own group. The spend must be the prepared one, so the module chooses the moment, never who is paid.
    ///         Noto sends no callback for it, so the mirror changes in the same transaction.
    function spendHeldLock(bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata encodedCall)
        external
        onlyActive
    {
        if (msg.sender != moduleOf[OBLIGATION]) revert Unauthorized();
        TransferLocks.Lock storage lock = _locks.locks[lockId];
        if (lock.delegate != address(0) || keccak256(abi.encode(recipients)) != lock.spend) revert InvalidDelegate();
        if (
            encodedCall.length < 36 || bytes4(encodedCall[:4]) != ILockableCapability.spendLock.selector
                || bytes32(encodedCall[4:36]) != lockId
        ) revert WrongNotoCall();
        _settle(lockId, recipients);
        _checkLease();
        emit PenteExternalCall(noto, encodedCall);
    }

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

    function onCreateMintLock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata
    ) external pure {
        revert Unsupported();
    }

    // ---- Mirror correction ----

    /// @notice Mirror correction (spec §9.7, AC-14.3): a failed `handleDelegateUnlock` callback is final, so the recovery
    ///         identity, under BI's maker-checker, brings the mirror back to canonical Noto. It drops delegated locks Noto
    ///         has already ended (the lease guard checks each on Besu), then moves mirrored balances by the differences BI
    ///         read from Noto. It never calls Noto: canonical ownership and supply stay as they are. Only while the instance
    ///         is in reconciliation (a dropped lock is an unapplied unlock, so the startup barrier is closed) or paused (the
    ///         hook pause or the conversion pause). BI's backend reruns reconciliation afterwards.
    function correctMirror(
        bytes32[] calldata settledLocks,
        TransferLocks.Adjustment[] calldata adjustments,
        bytes32 instructionCommitment
    ) external onlyActive onlyRole(RECOVERY) {
        if (settledLocks.length == 0 && !_policy().paused() && !_policy().conversionPaused()) {
            revert NotInReconciliationOrPause();
        }
        uint256[] memory credits = new uint256[](adjustments.length);
        for (uint256 i; i < adjustments.length; i++) {
            // casting to uint256 is safe because the amount is positive
            // forge-lint: disable-next-line(unsafe-typecast)
            if (adjustments[i].amount > 0) credits[i] = uint256(adjustments[i].amount);
        }
        for (uint256 i; i < settledLocks.length; i++) {
            bytes32 lockId = settledLocks[i];
            address owner = _locks.locks[lockId].owner;
            uint256 amount = _locks.drop(lockId);
            totalSupply -= amount;
            LockTerms storage t = _terms[lockId];
            if (t.servicing) {
                // Noto's outcome as BI read it: the whole payment back with its payer and nothing to the beneficiary is a
                // return, free for a new attempt (spec §5.10). Anything else is taken as paid: never paid twice. A lock
                // prepared back to its owner can only return.
                bool back = t.incoming.length == 0
                    || (!_take(credits, adjustments, t.incoming[0].to, amount, false)
                        && _take(credits, adjustments, owner, amount, true));
                _servicing().settlePayment(lockId, !back);
            }
            _releaseIncoming(lockId);
            delete _terms[lockId];
        }
        totalSupply = TransferLocks.adjust(balanceOf, totalSupply, adjustments);
        if (settledLocks.length > 0) {
            emit PenteExternalCall(leaseGuard, abi.encodeCall(LeaseGuard.requireUnlocked, (noto, settledLocks)));
        }
        emit MirrorCorrected(settledLocks, adjustments, instructionCommitment);
    }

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

    /// @dev Who may debit. A servicing payment runs under its authorization, by the Wallet itself. For anything else the
    ///      obligation module answers, and a debit by BI is also used up on Besu, whatever that module says.
    function _authorize(Debit memory d) internal returns (bytes32 kind, bool servicing) {
        kind = _servicing().authorizePayment(d);
        servicing = kind != bytes32(0);
        DebitApproval memory a;
        if (!servicing) {
            a = IRdObligation(moduleOf[OBLIGATION]).authorizeDebit(d);
            kind = a.kind;
        }
        if (d.sender != d.from) {
            if (d.sender != keyOf[OPERATOR] || a.batchId == bytes32(0)) revert Unauthorized();
            emit PenteExternalCall(
                mandateGuard, abi.encodeCall(MandateGuard.consume, (a.batchId, a.notBefore, a.expiry))
            );
        }
    }

    /// @dev Asks the policy about one recipient's part, on the balances as they are after it.
    function _check(bytes32 kind, address from, address to, uint256 amount, uint256 total, uint256 fromAfter) internal {
        uint256 toAfter = to == address(0) ? 0 : balanceOf[to] + _locks.lockedBalanceOf[to] + incomingOf[to];
        // The RD of a burn-lock is still supply until it is burned.
        uint256 supplyAfter = kind == REDEMPTION ? totalSupply - amount : totalSupply;
        _policy().check(Movement(kind, from, to, amount, total, supplyAfter, fromAfter, toAfter));
    }

    /// @dev What a payer may still spend: RD reserved for an event is never spent by anything else (spec §5.9).
    function _spendable(address wallet) internal view returns (uint256) {
        uint256 reserved = _servicing().reservedOf(wallet);
        if (balanceOf[wallet] < reserved) revert ReservedFunds();
        return balanceOf[wallet] - reserved;
    }

    /// @dev Whole sen, to others than the payer, and never to a Signing Identity (spec §2.3).
    function _requireRecipients(address from, UnlockRecipient[] memory recipients) internal view {
        if (recipients.length == 0) revert InvalidRecipient();
        for (uint256 i; i < recipients.length; i++) {
            address to = recipients[i].to;
            if (to == address(0) || to == from || _isSigningIdentity(to)) revert InvalidRecipient();
            if (recipients[i].amount == 0 || recipients[i].amount % SEN != 0) revert NotWholeSen();
        }
    }

    /// @dev The hook's Signing Identities, past ones too, never hold RD (spec §2.3).
    function _isSigningIdentity(address account) internal view returns (bool) {
        return roleOf[account] != bytes32(0);
    }

    function _settle(bytes32 lockId, UnlockRecipient[] calldata recipients) internal {
        TransferLocks.Lock memory lock = _locks.locks[lockId];
        _locks.settle(balanceOf, lockId, recipients);
        uint256 received;
        for (uint256 i; i < recipients.length; i++) {
            received += recipients[i].amount;
        }
        totalSupply -= lock.amount - received;
        if (_terms[lockId].servicing) {
            _servicing().settlePayment(lockId, recipients.length != 1 || recipients[0].to != lock.owner);
        }
        _releaseIncoming(lockId);
        delete _terms[lockId];
    }

    /// @dev Drops a lock's prepared spend from its recipients' committed incoming settlements.
    function _releaseIncoming(bytes32 lockId) internal {
        UnlockRecipient[] storage pending = _terms[lockId].incoming;
        for (uint256 i; i < pending.length; i++) {
            incomingOf[pending[i].to] -= pending[i].amount;
        }
        delete _terms[lockId].incoming;
    }

    /// @dev Passes the prepared Noto call on, only if it is the call this hook path expects.
    function _submit(PreparedTransaction calldata prepared, bytes4 selector) internal {
        if (prepared.encodedCall.length < 4 || bytes4(prepared.encodedCall[:4]) != selector) revert WrongNotoCall();
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }

    /// @dev A new operation: the lease guard first, then the Noto call, in one transition.
    function _submitNew(PreparedTransaction calldata prepared, bytes4 selector) internal {
        _checkLease();
        _submit(prepared, selector);
    }

    /// @dev The lease and the startup barrier (spec §9.6): reverts the whole transition on Besu while either is closed.
    function _checkLease() internal {
        emit PenteExternalCall(leaseGuard, abi.encodeCall(LeaseGuard.check, (noto, _locks.delegated)));
    }
}
