// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ILockableCapability} from "paladin/domains/interfaces/ILockableCapability.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {AwardPayments, awardFingerprint} from "./AwardPayments.sol";
import {CoreHook} from "./CoreHook.sol";
import {Debit, DebitApproval, IRdObligation, IRdPolicy, IRdServicing, Movement} from "./IRdModules.sol";
import {MandateGuard} from "./MandateGuard.sol";
import {ISSUANCE, PROCEEDS_SWEEP, REDEMPTION} from "./RdKinds.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title RdCoreHook
/// @notice What must always hold for RD (spec §4.2, §4.3): supply, balances, locks and single-use Conversion References.
///         It runs privately in RD's BI-only Pente group as the hook of RD's Noto token. Noto stays canonical for
///         ownership. RD never matures, so this contract is never replaced: every rule that may change is in a module
///         (`IRdModules.sol`).
contract RdCoreHook is CoreHook {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    /// @dev One sen at ledger scale 4 (spec §2.7): every RD settlement amount is a multiple of it.
    uint256 internal constant SEN = 100;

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

    bytes32 public constant POLICY = "RdPolicy";
    bytes32 public constant OBLIGATION = "RdObligation";
    bytes32 public constant SERVICING = "RdServicing";

    error InvalidReference();
    error AlreadyRegistered();
    error ReferenceMismatch();
    error TokenPaused();
    error NotWholeSen();
    error ReservedFunds();

    enum ReferenceStatus {
        NONE,
        REGISTERED,
        USED,
        VOIDED
    }

    /// @notice The Signing Identities, each a different key, and the contracts on Besu.
    struct Configuration {
        Common common;
        address minter;
        address conversionRegistrar;
        address redemptionDelegate;
        address servicer;
        address operator;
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
        /// What the hand-over records on Besu; zero for a lock that names nothing it pays for.
        bytes32 fingerprint;
        /// A lock whose prepared spend is the burn of an RD Redemption.
        bool burn;
        /// A lock that uses a servicing authorization.
        bool servicing;
        /// Its prepared recipients, whose committed incoming settlement it is.
        UnlockRecipient[] incoming;
    }

    /// @dev Keyed by the commitment the mint or burn carries as its Noto `data`; the plaintext reference never goes
    ///      on-ledger.
    mapping(bytes32 key => ConversionReference) internal _references;

    /// @notice A Wallet's committed incoming settlements: the prepared spends of locks addressed to it, not yet settled.
    mapping(address wallet => uint256) public incomingOf;
    mapping(bytes32 lockId => LockTerms) internal _terms;
    /// @notice The RD in burn-locks: supply until it is burned, but no longer there for the circulation minimum.
    uint256 public pendingBurn;
    /// @dev The Conversion Reference each confirmation was last registered for.
    mapping(bytes32 rtgsConfirmation => bytes32 key) internal _referenceOf;

    constructor(Configuration memory c) CoreHook(c.common) {
        _setKey(MINTER, c.minter);
        _setKey(CONVERSION_REGISTRAR, c.conversionRegistrar);
        _setKey(REDEMPTION_DELEGATE, c.redemptionDelegate);
        _setKey(SERVICER, c.servicer);
        _setKey(OPERATOR, c.operator);
    }

    /// @notice Installs the first modules, once, before activation.
    function installModules(address policy, address obligation, address servicing) external onlyDeployer {
        if (moduleOf[POLICY] != address(0)) revert AlreadyBound();
        _install(POLICY, policy);
        _install(OBLIGATION, obligation);
        _install(SERVICING, servicing);
    }

    function _ready() internal view override returns (bool) {
        return moduleOf[POLICY] != address(0) && _policy().policyVersion() != 0;
    }

    function _stopped() internal view override returns (bool) {
        return _policy().paused() || _policy().conversionPaused();
    }

    function _policy() internal view returns (IRdPolicy) {
        return IRdPolicy(moduleOf[POLICY]);
    }

    function _servicing() internal view returns (IRdServicing) {
        return IRdServicing(moduleOf[SERVICING]);
    }

    function conversionReference(bytes32 key) external view returns (ConversionReference memory) {
        return _references[key];
    }

    // ---- Conversion References ----

    /// @notice Records a Conversion Reference; a key is registered only once. Every mint needs the confirmation that its
    ///         funding arrived, and one confirmation funds one mint: another reference takes it over only once the first
    ///         is voided, for a new attempt on the same debit. An issuance and a sweep name no event; every other kind funds exactly one.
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
            key == bytes32(0) || kind == bytes32(0) || wallet == address(0) || _isSigningIdentity(wallet) || amount == 0
                || (rtgsConfirmation == bytes32(0)) != (kind == PROCEEDS_SWEEP)
                || (eventId == bytes32(0)) != (kind == ISSUANCE || kind == PROCEEDS_SWEEP)
        ) revert InvalidReference();
        if (amount % SEN != 0) revert NotWholeSen();
        if (_references[key].status != ReferenceStatus.NONE) revert AlreadyRegistered();
        if (rtgsConfirmation != bytes32(0)) {
            ReferenceStatus earlier = _references[_referenceOf[rtgsConfirmation]].status;
            if (earlier == ReferenceStatus.REGISTERED || earlier == ReferenceStatus.USED) revert AlreadyRegistered();
            _referenceOf[rtgsConfirmation] = key;
        }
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
        _submitNew(address(0), prepared, NOTO_MINT);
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
        _submitNew(from, prepared, NOTO_TRANSFER);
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
        _submitNew(from, prepared, NOTO_TRANSFER);
    }

    /// @notice A Wallet locks its own RD for a settlement, with the spend prepared: the RD leg of a DvP (spec §5.0).
    ///         `data` says what the lock is for, as the modules read it: empty, one word, or four. Four words are that word,
    ///         then the securities token, the Award or Entitlement and a salt; the hand-over then records on Besu, as a
    ///         fingerprint, what this lock pays for, so the hook of that Series can ask.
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
        _submitNew(from, prepared, ILockableCapability.createLock.selector);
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
        if (data.length == 128) {
            if (recipients.length != 1) revert InvalidRecipient();
            (, address securitiesNoto, bytes32 id, bytes32 salt) =
                abi.decode(data, (bytes32, address, bytes32, bytes32));
            t.fingerprint = awardFingerprint(from, recipients[0].to, amount, securitiesNoto, id, salt);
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
        pendingBurn += amount;
        _check(REDEMPTION, from, address(0), amount, amount, _spendable(from));
        _submitNew(from, prepared, ILockableCapability.createLock.selector);
    }

    /// @dev The lock then pays no Award and is no redemption.
    function _takenBack(bytes32 lockId) internal override {
        _endTerms(lockId, _locks.locks[lockId].amount);
        _terms[lockId].fingerprint = 0;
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
            _checkLease(sender);
            if (t.fingerprint != bytes32(0)) {
                _onBesu(
                    awardPayments,
                    abi.encodeCall(AwardPayments.recordPayment, (instanceId, delegate, lockId, t.fingerprint))
                );
            } else if (!t.burn) {
                _onBesu(registry, abi.encodeCall(AssetRegistry.requireSettlementContract, (delegate)));
            }
        }
        _submit(prepared, ILockableCapability.delegateLock.selector);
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
        address owner = lock.owner;
        _settle(lockId, recipients);
        _checkLease(owner);
        _submitOwn(lockId, encodedCall, ILockableCapability.spendLock.selector);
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

    /// @dev Noto's outcome of a payment's lock, as BI read it: the whole amount back with its payer and nothing to the
    ///      beneficiary is a return, free for a new attempt (spec §5.10). Anything else is taken as paid: never paid twice. A
    ///      lock prepared back to its owner can only return.
    function _correct(bytes32 lockId, uint256[] memory credits, TransferLocks.Adjustment[] calldata adjustments)
        internal
        override
    {
        address owner = _locks.locks[lockId].owner;
        uint256 amount = _locks.drop(lockId);
        totalSupply -= amount;
        LockTerms storage t = _terms[lockId];
        if (t.servicing) {
            bool back = t.incoming.length == 0
                || (!_take(credits, adjustments, t.incoming[0].to, amount, false)
                    && _take(credits, adjustments, owner, amount, true));
            _servicing().settlePayment(lockId, !back);
        }
        _endTerms(lockId, amount);
        delete _terms[lockId];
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
            _onBesu(mandateGuard, abi.encodeCall(MandateGuard.consume, (a.batchId, a.notBefore, a.expiry)));
        }
    }

    /// @dev Asks the policy about one recipient's part, on the balances as they are after it.
    function _check(bytes32 kind, address from, address to, uint256 amount, uint256 total, uint256 fromAfter) internal {
        uint256 toAfter = to == address(0) ? 0 : balanceOf[to] + _locks.lockedBalanceOf[to] + incomingOf[to];
        // A burn leaves the supply without what other burn-locks will take; anything else counts all there is.
        uint256 supplyAfter = to == address(0) ? totalSupply - pendingBurn : totalSupply;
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

    /// @dev A burn reduces the supply by what nobody received.
    function _settle(bytes32 lockId, UnlockRecipient[] calldata recipients) internal override {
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
        _endTerms(lockId, lock.amount);
        delete _terms[lockId];
    }

    /// @dev Ends what a lock was to do: its recipients' committed incoming settlements, or its burn.
    function _endTerms(bytes32 lockId, uint256 amount) internal {
        LockTerms storage t = _terms[lockId];
        for (uint256 i; i < t.incoming.length; i++) {
            incomingOf[t.incoming[i].to] -= t.incoming[i].amount;
        }
        delete t.incoming;
        if (t.burn) pendingBurn -= amount;
        t.burn = false;
    }
}
