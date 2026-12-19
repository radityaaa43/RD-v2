// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {EntitlementBatch} from "./EntitlementBatch.sol";
import {ICouponModule} from "./ICouponModule.sol";
import {LeaseGuard} from "./LeaseGuard.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title RdCoreHook
/// @notice The only policy entry point for RD (spec §4.2, §4.3). Runs privately in RD's BI-only Pente group as the
///         hook of RD's Noto token. Noto stays canonical for ownership; the mirror here is derived from hook callbacks.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto;
///      the only external calls are the prepared Noto call (Noto address and expected selector), the lease guard's check
///      before it on every new operation (§9.6) and the registry's activation; no upstream `NotoLocks` is used. The
///      transfer-lock path of a DvP leg (spec §5.0) and the RD Redemption burn-lock (spec §5.4: `createBurnLock`,
///      delegated only to `bi.rd.redemption`) are open, and so is a burn under a Primary Award proceeds sweep
///      authorization (spec §5.11); mint-lock, prepared burn of a plain lock and direct unlock paths are refused.
contract RdCoreHook is INotoHooks {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 internal constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    /// @dev One sen at ledger scale 4 (spec §2.7): every RD settlement amount is a multiple of it.
    uint256 internal constant SEN = 100;
    bytes4 internal constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));

    error InvalidConfiguration();
    error Unauthorized();
    error AlreadyBound();
    error NotoNotBound();
    error NotActive();
    error AlreadyActive();
    error WrongNoto();
    error WrongNotoCall();
    error Unsupported();
    error InvalidReference();
    error AlreadyRegistered();
    error ReferenceMismatch();
    error PolicyNotInitialized();
    error AlreadyInitialized();
    error InvalidRecipient();
    error StalePolicyVersion();
    error TokenPaused();
    error MarketClosed();
    error WalletFrozen();
    error CirculationLimitExceeded();
    error IssuanceLimitExceeded();
    error RedemptionLimitExceeded();
    error TransferLimitExceeded();
    error MaximumBalanceExceeded();
    error BelowMinimumBalance();
    error ConversionPaused();
    error InvalidDelegate();
    error NotEligible();
    error NotWholeSen();
    error InvalidAuthorization();
    error AlreadyFunded();
    error NotFunded();
    error AlreadyAuthorized();
    error InvalidEntitlements();
    error InvalidCommitment();
    error FundingMismatch();
    error PaymentNotAuthorized();
    error AuthorizationMismatch();
    error AuthorizationConsumed();
    error ReservedFunds();
    error NotInReconciliationOrPause();

    /// @dev `COUPON_FUNDING`: the Government's funding of one Coupon Event, minted to the Treasury Wallet (spec §5.9 step 6).
    ///      `REDEMPTION_FUNDING`: the Issuer's funding of one Redemption Event, minted to the Treasury Wallet (spec §5.10).
    enum ConversionType {
        ISSUANCE,
        REDEMPTION,
        COUPON_FUNDING,
        REDEMPTION_FUNDING
    }

    /// @notice The `ISSUANCE_PROCEEDS_SWEEP` Payment Authorization (spec §4.3, §5.11): `treasury` burns exactly `amount`
    ///         of its own RD, once, consumed in the same Pente transition as the Noto burn (T19-A).
    struct ProceedsSweepAuthorization {
        address treasury;
        uint256 amount;
        AuthorizationStatus status;
    }

    /// @notice A Coupon Event's funding: minted once to the Treasury Wallet and reserved for the event until paid out.
    ///         `commitment` is the `EntitlementBatch` commitment its authorizations produced; zero until authorized.
    struct CouponFunding {
        address treasury;
        uint256 amount;
        uint256 reserved;
        bytes32 commitment;
    }

    /// @notice A Redemption Event's funding (spec §5.10): minted once to the Treasury Wallet; `reserved` is what its
    ///         holders not yet paid still have allocated. A lock reserving a `REDEMPTION` authorization draws on it.
    struct RedemptionFunding {
        uint256 amount;
        uint256 reserved;
    }

    enum ReferenceStatus {
        NONE,
        REGISTERED,
        USED,
        VOIDED
    }

    /// @notice The typed Payment Authorizations of spec §4.3: `COUPON` (#100) and `REDEMPTION` (#101); sweep #95.
    enum PaymentType {
        COUPON,
        REDEMPTION,
        ISSUANCE_PROCEEDS_SWEEP
    }

    /// @notice The payment authorization lifecycle (spec §5.10, reserve-consume-release).
    enum AuthorizationStatus {
        NONE,
        AUTHORIZED,
        RESERVED,
        CONSUMED,
        RELEASED
    }

    /// @notice One single-use payment from the Treasury Wallet: its beneficiary and exact amount, the event it serves,
    ///         and while `RESERVED` the Treasury lock that holds it. A `COUPON` goes AUTHORIZED to CONSUMED only.
    struct PaymentAuthorization {
        PaymentType paymentType;
        bytes32 eventId;
        address beneficiary;
        uint256 amount;
        AuthorizationStatus status;
        bytes32 lockId;
    }

    /// @notice A funded Conversion Reference: the destination Wallet and amount Mock RTGS confirmed.
    struct ConversionReference {
        ConversionType conversionType;
        address wallet;
        uint256 amount;
        bytes32 rtgsConfirmation;
        ReferenceStatus status;
    }

    /// @notice BI's six Garuda limits for RD (spec §6.3), in raw ledger units. Zero means the limit is not active.
    struct Limits {
        uint256 totalCirculation;
        uint256 perIssuance;
        uint256 perRedemption;
        uint256 perTransfer;
        uint256 maximumBalance;
        uint256 minimumBalance;
    }

    event Activated();
    event PolicyInitialized(uint256 policyVersion);
    /// @notice The private audit trail (AC-13.1): every policy change with its version and the exact call that made it.
    event PolicyChanged(uint256 policyVersion, bytes change);
    event ConversionPauseSet(bool paused);
    event PaymentAuthorizationChanged(bytes32 indexed authorizationId, AuthorizationStatus status);
    /// @notice The private audit trail of a mirror correction (spec §9.7 control 6).
    event MirrorCorrected(bytes32[] settledLocks, TransferLocks.Adjustment[] adjustments);

    /// @notice The instance's notary Signing Identity (`rd.notary`): the only caller of the Noto entry points.
    address public immutable notary;
    /// @notice `bi.rd.minter`: the only Signing Identity whose mint is accepted. It never registers or voids references.
    address public immutable minter;
    /// @notice `bi.rd.conversion.registrar`: registers Conversion References against verified Mock RTGS funding and
    ///         voids them under the approved compensation workflow.
    address public immutable conversionRegistrar;
    /// @notice `bi.policy.admin`: initializes and administers private policy.
    address public immutable policyAdmin;
    /// @notice `bi.rd.redemption`: the only delegate of an RD Redemption burn-lock (AC-05.1). It burns or cancels the lock
    ///         on Besu and never owns RD.
    address public immutable redemptionDelegate;
    /// @notice `bi.coupon.servicer` (spec §4.3): registers coupon Payment Authorizations from approved terms, and nothing
    ///         else; it never holds RD. The `COUPON` transfers themselves are the Treasury Wallet's, under its authorizations.
    address public immutable couponServicer;
    /// @notice The recovery identity (spec §2.3, §9.7): mirror correction only, under BI's maker-checker; it holds no RD.
    address public immutable recovery;
    /// @notice `bi.rd.treasury`: the Treasury Wallet. A lock of its RD pays out only under a payment authorization.
    address public immutable treasury;
    /// @notice The deployment identity: binds Noto and activates, orchestrated by BI's deployment saga.
    address public immutable deployer;
    address public immutable registry;
    /// @notice The lease guard on Besu (spec §9.6), checked before the Noto call of every new operation.
    address public immutable leaseGuard;
    bytes32 public immutable instanceId;
    /// @dev The one canonical commitment domain (spec §2.8) for the configured `CHAIN_ID`, as the Fixed Coupon Module's.
    bytes32 internal immutable _domainSeparator;

    address public noto;
    bool public active;
    /// @notice Zero until `bi.policy.admin` initializes private policy; activation needs it. Every policy change
    ///         moves it up by one.
    uint256 public policyVersion;
    /// @notice The dedicated conversion pause (spec §4.3): blocks new RD Issuance and RD Redemption only, never transfers.
    bool public conversionPaused;

    Limits internal _limits;
    mapping(address wallet => bool) public frozen;
    /// @notice The RD eligibility registry (spec §6.1 rule 3): a transfer needs an eligible sender and recipient.
    mapping(address wallet => bool) public eligible;
    bool public paused;
    /// @notice The market status flag BI toggles (spec §6.1 rule 6); open from policy initialization.
    bool public marketOpen;

    /// @dev Keyed by the commitment the mint carries as its Noto `data`; the plaintext reference never goes on-ledger.
    mapping(bytes32 key => ConversionReference) internal _references;
    /// @dev Keyed by the commitment of the sweep's Conversion Reference, which the Noto burn carries as its `data`.
    mapping(bytes32 key => ProceedsSweepAuthorization) internal _sweeps;

    /// @dev The Coupon or Redemption Event each funding reference funds; set only by its funding registration.
    mapping(bytes32 key => bytes32 eventId) internal _fundingEvents;
    mapping(bytes32 eventId => CouponFunding) internal _couponFundings;
    mapping(bytes32 eventId => RedemptionFunding) internal _redemptionFundings;
    mapping(bytes32 entitlementId => PaymentAuthorization) internal _authorizations;
    /// @dev The opaque payment key a `COUPON` transfer carries as its Noto `data`, to its Entitlement id.
    mapping(bytes32 paymentKey => bytes32 entitlementId) internal _paymentKeys;
    /// @notice A Treasury Wallet: one that received coupon funding. It pays only under a Payment Authorization (§4.3).
    mapping(address wallet => bool) public treasuries;
    /// @notice RD a Wallet holds reserved for Coupon Events not yet paid: no lock or ordinary transfer may spend it.
    mapping(address wallet => uint256) public reservedOf;
    /// @dev The part of the Treasury Wallet's `reservedOf` that Redemption Events hold: its locks may draw on it.
    uint256 internal _redemptionReserved;

    /// @notice The mirror: derived from hook callbacks and reconciled against Noto, never a source of ownership.
    ///         `balanceOf` is the unlocked balance; locked RD is in `lockedBalanceOf` until its lock is spent or returned.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;
    TransferLocks.Book internal _locks;
    /// @notice A Wallet's committed incoming settlements: the prepared spends of locks addressed to it, not yet settled.
    ///         With its locked balance they count towards its maximum balance (spec §6.3).
    mapping(address wallet => uint256) public incomingOf;
    /// @dev The prepared non-owner recipients of each lock, so its incoming amounts are released when it settles.
    mapping(bytes32 lockId => UnlockRecipient[]) internal _incoming;
    /// @dev The RD Redemption burn-locks not yet settled: their prepared spend is the burn.
    mapping(bytes32 lockId => bool) internal _burnLocks;
    /// @dev The authorization each Treasury lock reserves, until its `handleDelegateUnlock` callback.
    mapping(bytes32 lockId => bytes32 authorizationId) internal _reservations;

    constructor(
        address notary_,
        address minter_,
        address conversionRegistrar_,
        address policyAdmin_,
        address redemptionDelegate_,
        address couponServicer_,
        address recovery_,
        address treasury_,
        address registry_,
        address leaseGuard_,
        bytes32 instanceId_,
        uint256 chainId_
    ) {
        if (registry_ == address(0) || leaseGuard_ == address(0) || chainId_ == 0) {
            revert InvalidConfiguration();
        }
        address[9] memory ids = [
            msg.sender,
            notary_,
            minter_,
            conversionRegistrar_,
            policyAdmin_,
            redemptionDelegate_,
            couponServicer_,
            recovery_,
            treasury_
        ];
        for (uint256 i; i < ids.length; i++) {
            if (ids[i] == address(0)) revert InvalidConfiguration();
            for (uint256 j = i + 1; j < ids.length; j++) {
                if (ids[i] == ids[j]) revert InvalidConfiguration();
            }
        }
        notary = notary_;
        minter = minter_;
        conversionRegistrar = conversionRegistrar_;
        policyAdmin = policyAdmin_;
        redemptionDelegate = redemptionDelegate_;
        couponServicer = couponServicer_;
        recovery = recovery_;
        treasury = treasury_;
        deployer = msg.sender;
        registry = registry_;
        leaseGuard = leaseGuard_;
        instanceId = instanceId_;
        _domainSeparator = EntitlementBatch.domainSeparator(chainId_);
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        _;
    }

    modifier onlyConversionRegistrar() {
        _onlyConversionRegistrar();
        _;
    }

    function _onlyConversionRegistrar() internal view {
        if (!active) revert NotActive();
        if (msg.sender != conversionRegistrar) revert Unauthorized();
    }

    /// @dev A policy change: by `bi.policy.admin` only, on initialized policy, to exactly the next version, audited.
    modifier policyChange(uint256 version) {
        _policyChange(version);
        _;
    }

    function _policyChange(uint256 version) internal {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (policyVersion == 0) revert PolicyNotInitialized();
        if (version != policyVersion + 1) revert StalePolicyVersion();
        policyVersion = version;
        emit PolicyChanged(version, msg.data);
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

    function bindNoto(address noto_) external onlyDeployer {
        if (noto != address(0)) revert AlreadyBound();
        if (noto_ == address(0)) revert InvalidConfiguration();
        noto = noto_;
    }

    /// @notice Initializes mandatory private policy once (spec §5.1 step 9): the Garuda limits, an open market.
    function initializePolicy(uint256 policyVersion_, Limits calldata limits_) external {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (policyVersion != 0) revert AlreadyInitialized();
        if (policyVersion_ == 0) revert InvalidConfiguration();
        _setLimits(limits_);
        marketOpen = true;
        policyVersion = policyVersion_;
        emit PolicyInitialized(policyVersion_);
    }

    function limits() external view returns (Limits memory) {
        return _limits;
    }

    // ---- Policy administration (spec §6.2): `bi.policy.admin` only, without redeploy, prospectively. No policy
    //      function reaches ledger scale (Noto's, fixed) or a Denomination (AC-13.2). ----

    function setLimits(uint256 version, Limits calldata limits_) external policyChange(version) {
        _setLimits(limits_);
    }

    function setPaused(uint256 version, bool paused_) external policyChange(version) {
        paused = paused_;
    }

    function setMarketOpen(uint256 version, bool open) external policyChange(version) {
        marketOpen = open;
    }

    function setFrozen(uint256 version, address wallet, bool frozen_) external policyChange(version) {
        frozen[wallet] = frozen_;
    }

    function setEligible(uint256 version, address wallet, bool eligible_) external policyChange(version) {
        eligible[wallet] = eligible_;
    }

    function _setLimits(Limits calldata l) internal {
        if (l.minimumBalance != 0 && l.maximumBalance != 0 && l.minimumBalance > l.maximumBalance) {
            revert InvalidConfiguration();
        }
        _limits = l;
    }

    /// @notice Activates the hook and, in the same Pente transition, moves the registry entry `DEPLOYED → ACTIVE`
    ///         (AC-02.5). Fails closed until Noto is bound and policy is initialized; if the registry refuses, the
    ///         whole transition reverts.
    function activate() external onlyDeployer {
        if (noto == address(0)) revert NotoNotBound();
        if (active) revert AlreadyActive();
        if (policyVersion == 0) revert PolicyNotInitialized();
        active = true;
        emit Activated();
        emit PenteExternalCall(registry, abi.encodeCall(AssetRegistry.activate, (instanceId)));
    }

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

    /// @notice Sets or lifts the conversion pause. BI's backend sets it on an unexplained supply difference and lifts it
    ///         only after maker-checker (spec §5.4, §9.5). A policy change like any other (spec §6.2): the next
    ///         `policyVersion`, in the `PolicyChanged` audit trail; setting the value it already has changes nothing else.
    function setConversionPaused(uint256 version, bool paused_) external policyChange(version) {
        conversionPaused = paused_;
        emit ConversionPauseSet(paused_);
    }

    function conversionReference(bytes32 key) external view returns (ConversionReference memory) {
        return _references[key];
    }

    /// @notice Records a Conversion Reference once Mock RTGS confirmed the funding; a key is registered only once.
    function registerConversionReference(
        bytes32 key,
        ConversionType conversionType,
        address wallet,
        uint256 amount,
        bytes32 rtgsConfirmation
    ) external onlyConversionRegistrar {
        if (conversionType == ConversionType.COUPON_FUNDING) revert InvalidReference(); // it needs its Coupon Event
        _registerReference(key, conversionType, wallet, amount, rtgsConfirmation);
    }

    /// @notice Registers the one funding Conversion Reference of a Coupon Event (spec §5.9 step 6) once Mock RTGS confirmed
    ///         the Government account's debit: its mint goes to the Treasury Wallet and is reserved for the event.
    function registerCouponFundingReference(
        bytes32 key,
        bytes32 eventId,
        address wallet,
        uint256 amount,
        bytes32 rtgsConfirmation
    ) external onlyConversionRegistrar {
        if (eventId == bytes32(0)) revert InvalidReference();
        if (_couponFundings[eventId].amount != 0) revert AlreadyFunded();
        _registerReference(key, ConversionType.COUPON_FUNDING, wallet, amount, rtgsConfirmation);
        _fundingEvents[key] = eventId;
    }

    /// @notice Registers the one funding Conversion Reference of a Redemption Event (spec §5.10) once Mock RTGS confirmed the
    ///         Issuer account's debit: its mint goes to the Treasury Wallet and is reserved for the event.
    function registerRedemptionFundingReference(bytes32 key, bytes32 eventId, uint256 amount, bytes32 rtgsConfirmation)
        external
        onlyConversionRegistrar
    {
        if (eventId == bytes32(0)) revert InvalidReference();
        if (_redemptionFundings[eventId].amount != 0) revert AlreadyFunded();
        _registerReference(key, ConversionType.REDEMPTION_FUNDING, treasury, amount, rtgsConfirmation);
        _fundingEvents[key] = eventId;
    }

    function redemptionFunding(bytes32 eventId) external view returns (RedemptionFunding memory) {
        return _redemptionFundings[eventId];
    }

    function _registerReference(
        bytes32 key,
        ConversionType conversionType,
        address wallet,
        uint256 amount,
        bytes32 rtgsConfirmation
    ) internal {
        // The hook pause is BI's containment of a COMPROMISED RD (spec §5.11, ADR-0021): no new conversion starts.
        if (paused) revert TokenPaused();
        if (wallet == address(0) || _isSigningIdentity(wallet) || amount == 0 || rtgsConfirmation == bytes32(0)) {
            revert InvalidReference();
        }
        if (amount % SEN != 0) revert NotWholeSen();
        if (_references[key].status != ReferenceStatus.NONE) revert AlreadyRegistered();
        _references[key] =
            ConversionReference(conversionType, wallet, amount, rtgsConfirmation, ReferenceStatus.REGISTERED);
    }

    function couponFunding(bytes32 eventId) external view returns (CouponFunding memory) {
        return _couponFundings[eventId];
    }

    function paymentAuthorization(bytes32 entitlementId) external view returns (PaymentAuthorization memory) {
        return _authorizations[entitlementId];
    }

    /// @notice The opaque `data` of a Coupon Payment: no Entitlement id or payment type appears on the base ledger.
    function couponPaymentKey(bytes32 entitlementId, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(PaymentType.COUPON, entitlementId, salt));
    }

    /// @notice Registers the Payment Authorizations of a funded Coupon Event (spec §5.9 step 7), by `bi.coupon.servicer`
    ///         from approved terms. The list must produce `commitment`, the `EntitlementBatch` commitment registered in the
    ///         Series' Fixed Coupon Module, and sum to exactly the funded total.
    function authorizeCouponPayments(
        bytes32 eventId,
        bytes32 salt,
        bytes32 commitment,
        ICouponModule.Entitlement[] calldata entitlements
    ) external onlyActive {
        if (msg.sender != couponServicer) revert Unauthorized();
        CouponFunding storage f = _couponFundings[eventId];
        if (f.amount == 0) revert NotFunded();
        if (f.commitment != bytes32(0)) revert AlreadyAuthorized();
        if (entitlements.length == 0) revert InvalidEntitlements();
        if (EntitlementBatch.commitment(_domainSeparator, eventId, entitlements, salt) != commitment) {
            revert InvalidCommitment();
        }
        uint256 total;
        for (uint256 i; i < entitlements.length; i++) {
            ICouponModule.Entitlement calldata e = entitlements[i];
            if (i > 0 && e.entitlementId <= entitlements[i - 1].entitlementId) revert InvalidEntitlements();
            if (
                e.beneficiary == address(0) || _isSigningIdentity(e.beneficiary) || e.amount == 0 || e.amount % SEN != 0
            ) {
                revert InvalidEntitlements();
            }
            if (_authorizations[e.entitlementId].status != AuthorizationStatus.NONE) revert AlreadyAuthorized();
            _authorizations[e.entitlementId] = PaymentAuthorization(
                PaymentType.COUPON, eventId, e.beneficiary, e.amount, AuthorizationStatus.AUTHORIZED, 0
            );
            _paymentKeys[couponPaymentKey(e.entitlementId, salt)] = e.entitlementId;
            total += e.amount;
        }
        if (total != f.amount) revert FundingMismatch();
        f.commitment = commitment;
    }

    /// @notice Voids an unused reference, so its pending mint fails (void-before-compensate, spec §5.2).
    function voidConversionReference(bytes32 key) external onlyConversionRegistrar {
        if (_references[key].status != ReferenceStatus.REGISTERED) revert InvalidReference();
        _references[key].status = ReferenceStatus.VOIDED;
    }

    function proceedsSweepAuthorization(bytes32 key) external view returns (ProceedsSweepAuthorization memory) {
        return _sweeps[key];
    }

    /// @notice Authorizes one proceeds sweep: the Treasury Wallet burns exactly `amount`, in whole sen, once per key.
    ///         `bi.rd.conversion.registrar` records it after BI's maker-checker approved the sweep; the Treasury Wallet
    ///         never authorizes itself.
    function authorizeProceedsSweep(bytes32 key, address wallet, uint256 amount) external onlyConversionRegistrar {
        if (wallet != treasury || amount == 0) revert InvalidAuthorization();
        if (amount % SEN != 0) revert NotWholeSen();
        if (_sweeps[key].status != AuthorizationStatus.NONE) revert AlreadyAuthorized();
        _sweeps[key] = ProceedsSweepAuthorization(wallet, amount, AuthorizationStatus.AUTHORIZED);
    }

    /// @notice Registers one single-use `REDEMPTION` Payment Authorization of Redemption Event `eventId` (spec §5.10), from
    ///         `bi.policy.admin`; an id is registered only once. Coupons are authorized by `authorizeCouponPayments`.
    ///         Not a policy change: `policyVersion` does not move.
    function registerPaymentAuthorization(
        bytes32 id,
        PaymentType paymentType,
        bytes32 eventId,
        address beneficiary,
        uint256 amount
    ) external onlyActive {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (paymentType != PaymentType.REDEMPTION) revert InvalidAuthorization();
        if (id == bytes32(0) || beneficiary == address(0) || _isSigningIdentity(beneficiary) || beneficiary == treasury)
        {
            revert InvalidAuthorization();
        }
        if (amount == 0 || amount % SEN != 0) revert InvalidAuthorization();
        if (_authorizations[id].status != AuthorizationStatus.NONE) revert AlreadyRegistered();
        _authorizations[id] =
            PaymentAuthorization(paymentType, eventId, beneficiary, amount, AuthorizationStatus.AUTHORIZED, 0);
        emit PaymentAuthorizationChanged(id, AuthorizationStatus.AUTHORIZED);
    }

    /// @notice Mints only for `bi.rd.minter`, consuming one registered issuance reference bound to `to` and `amount`.
    function onMint(
        address sender,
        address to,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != minter) revert Unauthorized();
        if (amount % SEN != 0) revert NotWholeSen();
        _requireOpen(to);
        if (conversionPaused) revert ConversionPaused();
        if (data.length != 32) revert InvalidReference();
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        ConversionReference storage ref = _references[bytes32(data)];
        if (ref.status != ReferenceStatus.REGISTERED) revert InvalidReference();
        if (ref.conversionType == ConversionType.REDEMPTION || ref.wallet != to || ref.amount != amount) {
            revert ReferenceMismatch();
        }
        ref.status = ReferenceStatus.USED;
        if (ref.conversionType == ConversionType.COUPON_FUNDING) {
            // casting to bytes32 is safe because data is exactly 32 bytes
            // forge-lint: disable-next-line(unsafe-typecast)
            CouponFunding storage f = _couponFundings[_fundingEvents[bytes32(data)]];
            if (f.amount != 0) revert AlreadyFunded();
            f.treasury = to;
            f.amount = amount;
            f.reserved = amount;
            reservedOf[to] += amount;
            treasuries[to] = true;
        } else if (ref.conversionType == ConversionType.REDEMPTION_FUNDING) {
            // casting to bytes32 is safe because data is exactly 32 bytes
            // forge-lint: disable-next-line(unsafe-typecast)
            RedemptionFunding storage r = _redemptionFundings[_fundingEvents[bytes32(data)]];
            if (r.amount != 0) revert AlreadyFunded();
            r.amount = amount;
            r.reserved = amount;
            reservedOf[to] += amount;
            _redemptionReserved += amount;
        }
        // A Redemption funding is not an RD Issuance: the per-issuance limit is not its own (spec §5.10, §6.3).
        if (ref.conversionType != ConversionType.REDEMPTION_FUNDING && _exceeds(amount, _limits.perIssuance)) {
            revert IssuanceLimitExceeded();
        }
        if (_exceeds(totalSupply + amount, _limits.totalCirculation)) revert CirculationLimitExceeded();
        _checkMaximumBalance(to, amount);

        totalSupply += amount;
        balanceOf[to] += amount;
        _submitNew(prepared, NOTO_MINT);
    }

    /// @notice A Wallet moves only its own RD (spec §5.3), in whole sen, unpaused, on an open market, between eligible
    ///         unfrozen Wallets, within BI's per-transfer and balance limits. Any refusal reverts the whole Noto
    ///         transfer (T5). The lock paths check eligibility too (a DvP RD leg); a mint reaches only a registered
    ///         reference's Wallet.
    function onTransfer(
        address sender,
        address from,
        address to,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (_isSigningIdentity(to)) revert InvalidRecipient();
        if (amount % SEN != 0) revert NotWholeSen();
        _requireOpen(from);
        _requireOpen(to);
        if (!eligible[from] || !eligible[to]) revert NotEligible();
        if (_exceeds(amount, _limits.perTransfer)) revert TransferLimitExceeded();
        if (from != to) _checkMaximumBalance(to, amount);
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes32 entitlementId = data.length == 32 ? _paymentKeys[bytes32(data)] : bytes32(0);
        if (entitlementId != bytes32(0)) _consumeCouponAuthorization(entitlementId, from, to, amount);
        else if (treasuries[from]) revert PaymentNotAuthorized();
        _checkMinimumBalance(from, amount);
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @dev A `COUPON` Treasury transfer (spec §5.9 step 9): consumes its single-use authorization in this transition,
    ///      so a transfer that fails on Besu leaves it authorized (T19-A), and releases the amount from the event's reserve.
    function _consumeCouponAuthorization(bytes32 entitlementId, address from, address to, uint256 amount) internal {
        PaymentAuthorization storage a = _authorizations[entitlementId];
        if (a.status == AuthorizationStatus.CONSUMED) revert AuthorizationConsumed();
        CouponFunding storage f = _couponFundings[a.eventId];
        if (f.treasury != from || a.beneficiary != to || a.amount != amount) revert AuthorizationMismatch();
        a.status = AuthorizationStatus.CONSUMED;
        f.reserved -= amount;
        reservedOf[from] -= amount;
    }

    /// @dev Pause, market close and freeze block new operations only (spec §6.4): never on a cancellation, a lock
    ///      recovery (prepare or delegate back to the owner) or `handleDelegateUnlock`.
    function _requireOpen(address wallet) internal view {
        if (paused) revert TokenPaused();
        if (!marketOpen) revert MarketClosed();
        if (frozen[wallet]) revert WalletFrozen();
    }

    /// @dev An inactive (zero) limit is never exceeded.
    function _exceeds(uint256 value, uint256 limit) internal pure returns (bool) {
        return limit != 0 && value > limit;
    }

    /// @dev Maximum balance counts locked balance and committed incoming settlements (spec §6.3).
    function _checkMaximumBalance(address wallet, uint256 incoming) internal view {
        if (_exceeds(
                balanceOf[wallet] + _locks.lockedBalanceOf[wallet] + incomingOf[wallet] + incoming,
                _limits.maximumBalance
            )) {
            revert MaximumBalanceExceeded();
        }
    }

    /// @dev Every outgoing path: RD reserved for a Coupon Event is never spent by it (spec §5.9), and the minimum balance
    ///      is checked against spendable balance after the operation (spec §6.3).
    function _checkMinimumBalance(address wallet, uint256 outgoing) internal view {
        _checkSpendable(wallet, outgoing, reservedOf[wallet]);
    }

    function _checkSpendable(address wallet, uint256 outgoing, uint256 reserved) internal view {
        if (reserved != 0 && balanceOf[wallet] < outgoing + reserved) revert ReservedFunds();
        uint256 min = _limits.minimumBalance;
        if (min != 0 && balanceOf[wallet] < outgoing + reserved + min) revert BelowMinimumBalance();
    }

    /// @dev The RD Redemption burn-lock path: BI's per-redemption and minimum balance limits.
    function _checkRedemption(address wallet, uint256 amount) internal view {
        if (_exceeds(amount, _limits.perRedemption)) revert RedemptionLimitExceeded();
        _checkMinimumBalance(wallet, amount);
    }

    /// @dev The hook's Signing Identities never hold RD (spec §2.3). A mint reaches only a registered reference's Wallet,
    ///      which is checked at registration.
    function _isSigningIdentity(address account) internal view returns (bool) {
        return account == notary || account == minter || account == conversionRegistrar || account == policyAdmin
            || account == redemptionDelegate || account == couponServicer || account == recovery || account == deployer;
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

    /// @notice The Primary Award proceeds sweep (spec §5.11): a Wallet burns its own RD only under a proceeds sweep
    ///         authorization for exactly that Wallet and amount, consumed in this transition, and never RD reserved for a
    ///         Coupon Event (AC-12.2). A new conversion: not while conversions are paused, unpaused, on an open market,
    ///         unfrozen.
    function onBurn(
        address sender,
        address from,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (data.length != 32) revert InvalidAuthorization();
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        ProceedsSweepAuthorization storage auth = _sweeps[bytes32(data)];
        if (auth.status != AuthorizationStatus.AUTHORIZED || auth.treasury != from || auth.amount != amount) {
            revert InvalidAuthorization();
        }
        if (conversionPaused) revert ConversionPaused();
        _requireOpen(from);
        _checkMinimumBalance(from, amount);
        auth.status = AuthorizationStatus.CONSUMED;
        balanceOf[from] -= amount;
        totalSupply -= amount;
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @notice A Wallet locks only its own RD, never more than its unlocked balance, unpaused, on an open market, eligible,
    ///         unfrozen, keeping its minimum spendable balance: a lock starts a new settlement.
    function onLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        _requireOpen(from);
        if (!eligible[from]) revert NotEligible();
        // The Treasury Wallet may lock its Redemption funding, never a Coupon Event's: such a lock pays out only under a
        // `REDEMPTION` authorization, whose reservation draws on its own event's funding (`_reserve`).
        uint256 reserved = reservedOf[from];
        _checkSpendable(from, amount, from == treasury ? reserved - _redemptionReserved : reserved);
        _locks.open(balanceOf, lockId, from, amount);
        _submitNew(prepared, NOTO_CREATE_LOCK);
    }

    function onPrepareMintUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onPrepareBurnUnlock(
        address,
        bytes32,
        address,
        uint256,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onCreateTransferLock(
        address,
        bytes32,
        address,
        uint256,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onCreateMintLock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    /// @notice RD Redemption step 2 (spec §5.4): the bank burn-locks its own RD with the burn prepared, in whole sen. A
    ///         new conversion: not while conversions are paused, unpaused, on an open market, unfrozen, within BI's
    ///         per-redemption limit and keeping the minimum spendable balance. The RD stays supply until the burn.
    function onCreateBurnLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (amount % SEN != 0) revert NotWholeSen();
        if (conversionPaused) revert ConversionPaused();
        _requireOpen(from);
        _checkRedemption(from, amount);
        _locks.open(balanceOf, lockId, from, amount);
        _locks.locks[lockId].spend = keccak256(abi.encode(new UnlockRecipient[](0)));
        _burnLocks[lockId] = true;
        _submitNew(prepared, NOTO_CREATE_LOCK);
    }

    /// @notice The lock's owner prepares its spend, for exactly the locked amount, never to a Signing Identity. A spend to
    ///         others is a new settlement: open eligible parties, BI's per-transfer limit, and each recipient's maximum balance with
    ///         the spend counted as its committed incoming settlement. A spend back to the owner is a recovery: no policy.
    ///         The Treasury Wallet's lock pays only its beneficiary, under the `REDEMPTION` authorization `data` names,
    ///         which it reserves (spec §5.10).
    function onPrepareUnlock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        for (uint256 i; i < recipients.length; i++) {
            if (_isSigningIdentity(recipients[i].to)) revert InvalidRecipient();
        }
        bool toOwner = _locks.prepare(lockId, sender, recipients);
        if (_burnLocks[lockId]) {
            // A burn-lock never becomes a payment: only its return to the owner, which ends it as a burn-lock.
            if (!toOwner) revert InvalidDelegate();
            delete _burnLocks[lockId];
        }
        if (!toOwner && sender == treasury) _reserve(lockId, recipients, data);
        _releaseIncoming(lockId); // a lock prepared again replaces its earlier spend
        if (!toOwner) {
            _requireOpen(sender);
            if (!eligible[sender]) revert NotEligible();
            uint256 outgoing;
            for (uint256 i; i < recipients.length; i++) {
                UnlockRecipient calldata r = recipients[i];
                if (r.to == sender) continue;
                _requireOpen(r.to);
                if (!eligible[r.to]) revert NotEligible();
                _checkMaximumBalance(r.to, r.amount);
                incomingOf[r.to] += r.amount;
                _incoming[lockId].push(r);
                outgoing += r.amount;
            }
            if (_exceeds(outgoing, _limits.perTransfer)) revert TransferLimitExceeded();
            _checkLease();
        }
        _submit(prepared, NOTO_UPDATE_LOCK);
    }

    /// @notice The lock's owner delegates its prepared lock: to an atom while open, or, once prepared back to itself, to
    ///         itself to recover it at any time (spec §6.4, §9.4). A burn-lock goes to `bi.rd.redemption` only, and nothing
    ///         else ever does (AC-05.1).
    function onDelegateLock(address sender, bytes32 lockId, address delegate, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        bool toOwner = _locks.delegate(lockId, sender, delegate);
        if (!toOwner && (_burnLocks[lockId] != (delegate == redemptionDelegate))) revert InvalidDelegate();
        if (!toOwner) {
            _requireOpen(sender);
            _checkLease();
        }
        _submit(prepared, NOTO_DELEGATE_LOCK);
    }

    /// @notice After the delegate spent or cancelled a lock on Besu: updates the mirror, if the outcome is the prepared
    ///         spend or the return to the owner (spec §4.7 rule 7). A burn reduces the supply by what nobody received.
    function handleDelegateUnlock(address, bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata)
        external
    {
        if (msg.sender != notary) revert Unauthorized();
        if (!active) revert NotActive();
        _releaseIncoming(lockId);
        uint256 locked = _locks.locks[lockId].amount;
        _locks.settle(balanceOf, lockId, recipients);
        uint256 received;
        for (uint256 i; i < recipients.length; i++) {
            received += recipients[i].amount;
        }
        totalSupply -= locked - received;
        delete _burnLocks[lockId];
        bytes32 id = _reservations[lockId];
        if (id != bytes32(0)) {
            // The spend paid the beneficiary: consumed. The whole lock back to the Treasury: released for a new attempt.
            bool returned = recipients.length == 1 && recipients[0].to == treasury;
            _settleAuthorization(id, returned ? AuthorizationStatus.RELEASED : AuthorizationStatus.CONSUMED);
            delete _reservations[lockId];
        }
    }

    /// @notice Mirror correction (spec §9.7, AC-14.3): a failed `handleDelegateUnlock` callback is final, so the recovery
    ///         identity, under BI's maker-checker, brings the mirror back to canonical Noto. It drops delegated locks Noto
    ///         has already ended (the lease guard checks each on Besu), then moves mirrored balances by the differences BI
    ///         read from Noto. It never calls Noto: canonical ownership and supply stay as they are. Only while the instance
    ///         is in reconciliation (a dropped lock is an unapplied unlock, so the startup barrier is closed) or paused (the
    ///         hook pause or the conversion pause). BI's backend reruns reconciliation afterwards.
    function correctMirror(bytes32[] calldata settledLocks, TransferLocks.Adjustment[] calldata adjustments)
        external
        onlyActive
    {
        if (msg.sender != recovery) revert Unauthorized();
        if (settledLocks.length == 0 && !paused && !conversionPaused) revert NotInReconciliationOrPause();
        uint256 returned = _credit(adjustments, treasury);
        for (uint256 i; i < settledLocks.length; i++) {
            bytes32 lockId = settledLocks[i];
            _releaseIncoming(lockId);
            delete _burnLocks[lockId];
            uint256 amount = _locks.drop(lockId);
            totalSupply -= amount;
            bytes32 id = _reservations[lockId];
            if (id != bytes32(0)) {
                // Noto's outcome as BI read it: the whole lock back in the Treasury and nothing to the beneficiary is a
                // return, RELEASED for a new attempt (spec §5.10). Anything else is taken as paid: never paid twice.
                bool back = returned >= amount && _credit(adjustments, _authorizations[id].beneficiary) < amount;
                if (back) returned -= amount;
                _settleAuthorization(id, back ? AuthorizationStatus.RELEASED : AuthorizationStatus.CONSUMED);
                delete _reservations[lockId];
            }
        }
        totalSupply = TransferLocks.adjust(balanceOf, totalSupply, adjustments);
        if (settledLocks.length > 0) {
            emit PenteExternalCall(leaseGuard, abi.encodeCall(LeaseGuard.requireUnlocked, (noto, settledLocks)));
        }
        emit MirrorCorrected(settledLocks, adjustments);
    }

    /// @dev What a mirror correction adds to `wallet`'s mirrored balance.
    function _credit(TransferLocks.Adjustment[] calldata adjustments, address wallet)
        internal
        pure
        returns (uint256 c)
    {
        for (uint256 i; i < adjustments.length; i++) {
            // casting to uint256 is safe because the amount is positive
            // forge-lint: disable-next-line(unsafe-typecast)
            if (adjustments[i].wallet == wallet && adjustments[i].amount > 0) c += uint256(adjustments[i].amount);
        }
    }

    /// @dev Reserves an `AUTHORIZED` or `RELEASED` `REDEMPTION` authorization for a Treasury lock paying exactly its
    ///      beneficiary. A `RESERVED` one is never reserved again, nor a lock that already reserves one.
    function _reserve(bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata data) internal {
        if (data.length != 32 || _reservations[lockId] != bytes32(0)) revert InvalidAuthorization();
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes32 id = bytes32(data);
        PaymentAuthorization storage a = _authorizations[id];
        if (a.status != AuthorizationStatus.AUTHORIZED && a.status != AuthorizationStatus.RELEASED) {
            revert InvalidAuthorization();
        }
        if (a.paymentType != PaymentType.REDEMPTION) revert InvalidAuthorization();
        if (recipients.length != 1 || recipients[0].to != a.beneficiary || recipients[0].amount != a.amount) {
            revert InvalidAuthorization();
        }
        if (_redemptionFundings[a.eventId].reserved < a.amount) revert NotFunded();
        a.lockId = lockId;
        _reservations[lockId] = id;
        _settleAuthorization(id, AuthorizationStatus.RESERVED);
    }

    /// @dev A `REDEMPTION` authorization's amount leaves its event's reserve when a lock reserves it and comes back when
    ///      it is released; a consumed one was paid, and its share stays out.
    function _settleAuthorization(bytes32 id, AuthorizationStatus status) internal {
        PaymentAuthorization storage a = _authorizations[id];
        RedemptionFunding storage r = _redemptionFundings[a.eventId];
        if (status == AuthorizationStatus.RESERVED) {
            r.reserved -= a.amount;
            reservedOf[treasury] -= a.amount;
            _redemptionReserved -= a.amount;
        } else {
            if (status == AuthorizationStatus.RELEASED) {
                r.reserved += a.amount;
                reservedOf[treasury] += a.amount;
                _redemptionReserved += a.amount;
            }
            a.lockId = 0;
        }
        a.status = status;
        emit PaymentAuthorizationChanged(id, status);
    }

    /// @dev Drops a lock's prepared spend from its recipients' committed incoming settlements.
    function _releaseIncoming(bytes32 lockId) internal {
        UnlockRecipient[] storage pending = _incoming[lockId];
        for (uint256 i; i < pending.length; i++) {
            incomingOf[pending[i].to] -= pending[i].amount;
        }
        delete _incoming[lockId];
    }
}
