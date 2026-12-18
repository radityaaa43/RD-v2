// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title RdCoreHook
/// @notice The only policy entry point for RD (spec §4.2, §4.3). Runs privately in RD's BI-only Pente group as the
///         hook of RD's Noto token. Noto stays canonical for ownership; the mirror here is derived from hook callbacks.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto;
///      the only external calls are the prepared Noto call (Noto address and expected selector) and the registry's
///      activation; no upstream `NotoLocks` is used. The transfer-lock path of a DvP leg (spec §5.0) is open; burn,
///      mint-lock, burn-lock and direct unlock paths are refused until they are delivered.
contract RdCoreHook is INotoHooks {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 internal constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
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
    error ConversionPaused();

    enum ConversionType {
        ISSUANCE,
        REDEMPTION
    }

    enum ReferenceStatus {
        NONE,
        REGISTERED,
        USED,
        VOIDED
    }

    /// @notice A funded Conversion Reference: the destination Wallet and amount Mock RTGS confirmed.
    struct ConversionReference {
        ConversionType conversionType;
        address wallet;
        uint256 amount;
        bytes32 rtgsConfirmation;
        ReferenceStatus status;
    }

    event Activated();
    event PolicyInitialized(uint256 policyVersion);
    event ConversionPauseSet(bool paused);

    /// @notice The instance's notary Signing Identity (`rd.notary`): the only caller of the Noto entry points.
    address public immutable notary;
    /// @notice `bi.rd.minter`: the only Signing Identity whose mint is accepted. It never registers or voids references.
    address public immutable minter;
    /// @notice `bi.rd.conversion.registrar`: registers Conversion References against verified Mock RTGS funding and
    ///         voids them under the approved compensation workflow.
    address public immutable conversionRegistrar;
    /// @notice `bi.policy.admin`: initializes and administers private policy.
    address public immutable policyAdmin;
    /// @notice The deployment identity: binds Noto and activates, orchestrated by BI's deployment saga.
    address public immutable deployer;
    address public immutable registry;
    bytes32 public immutable instanceId;

    address public noto;
    bool public active;
    /// @notice Zero until `bi.policy.admin` initializes private policy; activation needs it.
    uint256 public policyVersion;
    /// @notice The dedicated conversion pause (spec §4.3): blocks new RD Issuance and RD Redemption only, never transfers.
    bool public conversionPaused;

    /// @dev Keyed by the commitment the mint carries as its Noto `data`; the plaintext reference never goes on-ledger.
    mapping(bytes32 key => ConversionReference) internal _references;

    /// @notice The mirror: derived from hook callbacks and reconciled against Noto, never a source of ownership.
    ///         `balanceOf` is the unlocked balance; locked RD is in `lockedBalanceOf` until its lock is spent or returned.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;
    TransferLocks.Book internal _locks;

    constructor(
        address notary_,
        address minter_,
        address conversionRegistrar_,
        address policyAdmin_,
        address registry_,
        bytes32 instanceId_
    ) {
        if (registry_ == address(0)) revert InvalidConfiguration();
        address[5] memory ids = [msg.sender, notary_, minter_, conversionRegistrar_, policyAdmin_];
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
        deployer = msg.sender;
        registry = registry_;
        instanceId = instanceId_;
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        _;
    }

    modifier onlyConversionRegistrar() {
        if (msg.sender != conversionRegistrar) revert Unauthorized();
        _;
    }

    modifier onlyActive() {
        if (!active) revert NotActive();
        _;
    }

    /// @dev Every Noto entry point: from the notary, once active, for the bound Noto only.
    modifier fromNoto(PreparedTransaction calldata prepared) {
        if (msg.sender != notary) revert Unauthorized();
        if (!active) revert NotActive();
        if (prepared.contractAddress != noto) revert WrongNoto();
        _;
    }

    function bindNoto(address noto_) external onlyDeployer {
        if (noto != address(0)) revert AlreadyBound();
        if (noto_ == address(0)) revert InvalidConfiguration();
        noto = noto_;
    }

    /// @notice Initializes mandatory private policy once (spec §5.1 step 9). The RD policy parameters (eligibility,
    ///         limits, pause flags) extend this with the Garuda limits and policy administration ticket.
    function initializePolicy(uint256 policyVersion_) external {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (policyVersion != 0) revert AlreadyInitialized();
        if (policyVersion_ == 0) revert InvalidConfiguration();
        policyVersion = policyVersion_;
        emit PolicyInitialized(policyVersion_);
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

    /// @notice Sets or lifts the conversion pause. BI's backend sets it on an unexplained supply difference and lifts it
    ///         only after maker-checker (spec §5.4, §9.5); setting the value it already has changes nothing.
    function setConversionPaused(bool paused) external {
        if (msg.sender != policyAdmin) revert Unauthorized();
        conversionPaused = paused;
        emit ConversionPauseSet(paused);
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
    ) external onlyActive onlyConversionRegistrar {
        if (wallet == address(0) || _isSigningIdentity(wallet) || amount == 0 || rtgsConfirmation == bytes32(0)) {
            revert InvalidReference();
        }
        if (_references[key].status != ReferenceStatus.NONE) revert AlreadyRegistered();
        _references[key] =
            ConversionReference(conversionType, wallet, amount, rtgsConfirmation, ReferenceStatus.REGISTERED);
    }

    /// @notice Voids an unused reference, so its pending mint fails (void-before-compensate, spec §5.2).
    function voidConversionReference(bytes32 key) external onlyActive onlyConversionRegistrar {
        if (_references[key].status != ReferenceStatus.REGISTERED) revert InvalidReference();
        _references[key].status = ReferenceStatus.VOIDED;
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
        if (conversionPaused) revert ConversionPaused();
        if (data.length != 32) revert InvalidReference();
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        ConversionReference storage ref = _references[bytes32(data)];
        if (ref.status != ReferenceStatus.REGISTERED) revert InvalidReference();
        if (ref.conversionType != ConversionType.ISSUANCE || ref.wallet != to || ref.amount != amount) {
            revert ReferenceMismatch();
        }
        ref.status = ReferenceStatus.USED;

        totalSupply += amount;
        balanceOf[to] += amount;
        _submit(prepared, NOTO_MINT);
    }

    /// @notice A Wallet moves only its own RD. Eligibility, freeze, pause and limits arrive with the RD transfer ticket.
    function onTransfer(
        address sender,
        address from,
        address to,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (_isSigningIdentity(to)) revert InvalidRecipient();
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        _submit(prepared, NOTO_TRANSFER);
    }

    /// @dev The hook's Signing Identities never hold RD (spec §2.3). A mint reaches only a registered reference's Wallet,
    ///      which is checked at registration.
    function _isSigningIdentity(address account) internal view returns (bool) {
        return account == notary || account == minter || account == conversionRegistrar || account == policyAdmin
            || account == deployer;
    }

    /// @dev Passes the prepared Noto call on, only if it is the call this hook path expects.
    function _submit(PreparedTransaction calldata prepared, bytes4 selector) internal {
        if (prepared.encodedCall.length < 4 || bytes4(prepared.encodedCall[:4]) != selector) revert WrongNotoCall();
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }

    function onBurn(address, address, uint256, bytes calldata, PreparedTransaction calldata prepared)
        external
        view
        fromNoto(prepared)
    {
        revert Unsupported();
    }

    /// @notice A Wallet locks only its own RD, never more than its unlocked balance.
    function onLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        _locks.open(balanceOf, lockId, from, amount);
        _submit(prepared, NOTO_CREATE_LOCK);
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

    function onCreateBurnLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata prepared)
        external
        view
        fromNoto(prepared)
    {
        revert Unsupported();
    }

    /// @notice The lock's owner prepares its spend, for exactly the locked amount, never to a Signing Identity.
    function onPrepareUnlock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        for (uint256 i; i < recipients.length; i++) {
            if (_isSigningIdentity(recipients[i].to)) revert InvalidRecipient();
        }
        _locks.prepare(lockId, sender, recipients);
        _submit(prepared, NOTO_UPDATE_LOCK);
    }

    /// @notice The lock's owner delegates its prepared lock: to an atom, or to itself to recover it (spec §9.4).
    function onDelegateLock(address sender, bytes32 lockId, address delegate, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        _locks.delegate(lockId, sender, delegate);
        _submit(prepared, NOTO_DELEGATE_LOCK);
    }

    /// @notice After the delegate spent or cancelled a lock on Besu: updates the mirror, if the outcome is the prepared
    ///         spend or the return to the owner (spec §4.7 rule 7).
    function handleDelegateUnlock(address sender, bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata)
        external
    {
        if (msg.sender != notary) revert Unauthorized();
        if (!active) revert NotActive();
        _locks.settle(balanceOf, lockId, sender, recipients);
    }
}
