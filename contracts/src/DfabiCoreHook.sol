// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {IContractModule} from "./IContractModule.sol";
import {SettlementDeadlineGuard} from "./SettlementDeadlineGuard.sol";

/// @title DfabiCoreHook
/// @notice The only policy entry point of one DFABI Series (spec §4.2, §4.3). Runs privately in the Series' BI-only
///         Pente group as the hook of its Noto token, beside the one Contract Module bound at deployment. Noto stays
///         canonical for ownership; the mirror here is derived from hook callbacks.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto;
///      the only external calls are the prepared Noto call (Noto address and expected selector), the public settlement
///      guard and the registry's activation. Lock, burn and unlock paths are refused until they are delivered; those
///      that name an owner check the owner's own Signing Identity first, so nothing ever burns or moves a holding for
///      its owner.
contract DfabiCoreHook is INotoHooks {
    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));

    /// @notice Noto's `decimals()` for every Asset Instance (ADR-0003): 1 raw unit = Rp0.0001. Never configurable.
    uint8 public constant LEDGER_SCALE = 4;

    error InvalidConfiguration();
    error Unauthorized();
    error AlreadyBound();
    error NotoNotBound();
    error ModuleNotBound();
    error NotActive();
    error AlreadyActive();
    error PolicyNotInitialized();
    error AlreadyInitialized();
    error WrongNoto();
    error WrongNotoCall();
    error Unsupported();
    error InvalidStatus();
    error StatusForbids();
    error InvalidRecipient();
    error InvalidTrancheReference();
    error NotDenominationMultiple();
    error NotEligible();
    error WalletFrozen();
    error SeriesPaused();
    error MarketClosed();
    error InsufficientBalance();

    /// @notice The Series configuration, fixed at deployment.
    struct Configuration {
        address notary;
        /// `bi.dfabi.minter`: the only Signing Identity whose mint is accepted; never holds a balance.
        address minter;
        /// `bi.custodian`: the only Wallet a mint reaches; what it holds is issuer inventory.
        address custodian;
        /// `bi.policy.admin`: private policy, Tranche approval and the lifecycle status.
        address policyAdmin;
        address registry;
        address guard;
        bytes32 instanceId;
        address module;
        /// The Series Denomination in raw units at `LEDGER_SCALE`.
        uint256 denomination;
        /// The cumulative Series supply cap in raw units, a Denomination multiple. Reopening is [Extended] (AC-X.1),
        /// so nothing raises it after deployment.
        uint256 cumulativeCap;
    }

    event Activated();
    event PolicyInitialized(uint256 policyVersion);
    event StatusChanged(AssetRegistry.Status from, AssetRegistry.Status to);
    /// @notice Policy changes (spec §6.2): each carries the `policyVersion` it created and, for a flag, the old and new
    ///         value. The hook emits them, never the module (ADR-0020).
    event TrancheApproved(uint256 policyVersion, bytes32 trancheReference, uint256 cap);
    event MintAuthorized(uint256 policyVersion, bytes32 trancheReference, uint256 amount);
    event EligibilityChanged(uint256 policyVersion, address wallet, bool from, bool to);
    event FreezeChanged(uint256 policyVersion, address wallet, bool from, bool to);
    event PauseChanged(uint256 policyVersion, bool from, bool to);
    event MarketStatusChanged(uint256 policyVersion, bool from, bool to);

    address public immutable notary;
    address public immutable minter;
    address public immutable custodian;
    address public immutable policyAdmin;
    /// @notice The deployment identity: binds Noto and activates, orchestrated by BI's deployment saga.
    address public immutable deployer;
    address public immutable registry;
    address public immutable guard;
    bytes32 public immutable instanceId;
    /// @notice The Contract Module, bound at deployment and never swapped.
    IContractModule public immutable module;
    /// @notice The module's runtime code hash at deployment: the artifact hash the saga checks against the approved
    ///         module version.
    bytes32 public immutable moduleCodehash;
    /// @notice Fixed at deployment (spec §6.2); no policy function changes it.
    uint256 public immutable denomination;
    /// @notice Fixed at deployment: every Tranche of the Series mints within it.
    uint256 public immutable cumulativeCap;

    address public noto;
    /// @notice The private lifecycle status (spec §5.11), mirrored in the registry.
    AssetRegistry.Status public status = AssetRegistry.Status.DEPLOYED;
    /// @notice Zero until `bi.policy.admin` initializes private policy; activation needs it.
    uint256 public policyVersion;

    mapping(address wallet => bool) public eligible;
    /// @notice The per-Wallet freeze; private, never published in the registry.
    mapping(address wallet => bool) public frozen;
    bool public paused;
    /// @notice BI's market status flag (spec §6.1 row 6); closed until BI opens it.
    bool public marketOpen;

    /// @notice The mirror: derived from hook callbacks and reconciled against Noto, never a source of ownership.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;

    constructor(Configuration memory c) {
        if (
            c.registry == address(0) || c.guard == address(0) || c.module == address(0) || c.denomination == 0
                || c.instanceId == bytes32(0) || c.cumulativeCap == 0 || c.cumulativeCap % c.denomination != 0
        ) {
            revert InvalidConfiguration();
        }
        address[5] memory ids = [msg.sender, c.notary, c.minter, c.custodian, c.policyAdmin];
        for (uint256 i; i < ids.length; i++) {
            if (ids[i] == address(0)) revert InvalidConfiguration();
            for (uint256 j = i + 1; j < ids.length; j++) {
                if (ids[i] == ids[j]) revert InvalidConfiguration();
            }
        }
        notary = c.notary;
        minter = c.minter;
        custodian = c.custodian;
        policyAdmin = c.policyAdmin;
        deployer = msg.sender;
        registry = c.registry;
        guard = c.guard;
        instanceId = c.instanceId;
        module = IContractModule(c.module);
        moduleCodehash = c.module.codehash;
        denomination = c.denomination;
        cumulativeCap = c.cumulativeCap;
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        _;
    }

    modifier onlyPolicyAdmin() {
        if (msg.sender != policyAdmin) revert Unauthorized();
        _;
    }

    /// @dev A policy change applies prospectively under the next `policyVersion`; none before initialization, which
    ///      would open activation.
    modifier policyChange() {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (policyVersion == 0) revert PolicyNotInitialized();
        policyVersion++;
        _;
    }

    /// @dev Every Noto entry point: from the notary, once activated, for the bound Noto only.
    modifier fromNoto(PreparedTransaction calldata prepared) {
        if (msg.sender != notary) revert Unauthorized();
        if (status == AssetRegistry.Status.DEPLOYED) revert NotActive();
        if (prepared.contractAddress != noto) revert WrongNoto();
        _;
    }

    function moduleVersion() external view returns (string memory) {
        return module.VERSION();
    }

    /// @notice DFABI in `bi.custodian`: unsold issuer inventory, never circulating supply.
    function custodianInventory() external view returns (uint256) {
        return balanceOf[custodian];
    }

    /// @notice DFABI held outside `bi.custodian`.
    function circulatingSupply() external view returns (uint256) {
        return totalSupply - balanceOf[custodian];
    }

    // ---- deployment ----

    function bindNoto(address noto_) external onlyDeployer {
        if (noto != address(0)) revert AlreadyBound();
        if (noto_ == address(0)) revert InvalidConfiguration();
        noto = noto_;
    }

    /// @notice Activates the hook and, in the same Pente transition, moves the registry entry `DEPLOYED → ACTIVE`.
    ///         Fails closed until Noto is bound, the module answers this hook and policy is initialized.
    function activate() external onlyDeployer {
        if (status != AssetRegistry.Status.DEPLOYED) revert AlreadyActive();
        if (noto == address(0)) revert NotoNotBound();
        if (module.hook() != address(this)) revert ModuleNotBound();
        if (policyVersion == 0) revert PolicyNotInitialized();
        _setStatus(AssetRegistry.Status.ACTIVE);
        emit Activated();
        emit PenteExternalCall(registry, abi.encodeCall(AssetRegistry.activate, (instanceId)));
    }

    // ---- private policy (`bi.policy.admin`) ----

    function initializePolicy(uint256 policyVersion_) external onlyPolicyAdmin {
        if (policyVersion != 0) revert AlreadyInitialized();
        if (policyVersion_ == 0) revert InvalidConfiguration();
        policyVersion = policyVersion_;
        emit PolicyInitialized(policyVersion_);
    }

    /// @notice Approves a Tranche under its Tranche Reference with its cap, fixed once approved, within the
    ///         cumulative Series cap fixed at deployment.
    function approveTranche(bytes32 trancheReference, uint256 cap) external policyChange {
        _checkDenomination(cap);
        module.approveTranche(trancheReference, cap, cumulativeCap);
        emit TrancheApproved(policyVersion, trancheReference, cap);
    }

    /// @notice Authorizes, once, the amount `bi.dfabi.minter` may mint for a Tranche: the total approved Award Nominal.
    function authorizeMint(bytes32 trancheReference, uint256 amount) external policyChange {
        _checkDenomination(amount);
        module.authorizeMint(trancheReference, amount);
        emit MintAuthorized(policyVersion, trancheReference, amount);
    }

    function setEligible(address wallet, bool eligible_) external policyChange {
        emit EligibilityChanged(policyVersion, wallet, eligible[wallet], eligible_);
        eligible[wallet] = eligible_;
    }

    function setFrozen(address wallet, bool frozen_) external policyChange {
        emit FreezeChanged(policyVersion, wallet, frozen[wallet], frozen_);
        frozen[wallet] = frozen_;
    }

    function setPaused(bool paused_) external policyChange {
        emit PauseChanged(policyVersion, paused, paused_);
        paused = paused_;
    }

    function setMarketOpen(bool open) external policyChange {
        emit MarketStatusChanged(policyVersion, marketOpen, open);
        marketOpen = open;
    }

    /// @notice BI's lifecycle status changes, by the registry's rule: never back to `DEPLOYED` or `ACTIVE`, `RETIRED`
    ///         is final and `COMPROMISED` only retires. The lifecycle order arrives with the Series lifecycle ticket.
    function setStatus(AssetRegistry.Status to) external onlyPolicyAdmin {
        AssetRegistry.Status from = status;
        if (
            from == AssetRegistry.Status.DEPLOYED || from == AssetRegistry.Status.RETIRED
                || (from == AssetRegistry.Status.COMPROMISED && to != AssetRegistry.Status.RETIRED)
                || to <= AssetRegistry.Status.ACTIVE
        ) {
            revert InvalidStatus();
        }
        _setStatus(to);
    }

    // ---- Noto entry points ----

    /// @notice Mints only for `bi.dfabi.minter`, only to `bi.custodian`, while `ACTIVE`, consuming the Tranche
    ///         Reference that `data` names for exactly its authorized amount within the caps (the module decides).
    function onMint(
        address sender,
        address to,
        uint256 amount,
        bytes calldata data,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != minter) revert Unauthorized();
        if (status != AssetRegistry.Status.ACTIVE) revert StatusForbids();
        if (to != custodian) revert InvalidRecipient();
        if (data.length != 32) revert InvalidTrancheReference();
        _checkDenomination(amount);
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        module.issue(bytes32(data), amount);

        totalSupply += amount;
        balanceOf[to] += amount;
        _submit(prepared, NOTO_MINT);
    }

    /// @notice A Wallet moves only its own spendable DFABI, while `ACTIVE`, unpaused and the market is open, between
    ///         eligible unfrozen Wallets, in Denomination multiples; the public settlement guard then checks Besu
    ///         time in the same transaction (trading cutoff and freeze window).
    function onTransfer(
        address sender,
        address from,
        address to,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        if (status != AssetRegistry.Status.ACTIVE) revert StatusForbids();
        if (paused) revert SeriesPaused();
        if (!marketOpen) revert MarketClosed();
        if (_isSigningIdentity(to)) revert InvalidRecipient();
        if (!eligible[from] || !eligible[to]) revert NotEligible();
        if (frozen[from] || frozen[to]) revert WalletFrozen();
        _checkDenomination(amount);
        if (balanceOf[from] < amount) revert InsufficientBalance();

        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit PenteExternalCall(guard, abi.encodeCall(SettlementDeadlineGuard.checkTransfer, (instanceId)));
        _submit(prepared, NOTO_TRANSFER);
    }

    /// @dev No forced burn: only the holder's own Signing Identity may ever burn its holding. The inventory burn and
    ///      the Redemption burn-lock arrive with their tickets.
    function onBurn(address sender, address from, uint256, bytes calldata, PreparedTransaction calldata prepared)
        external
        view
        fromNoto(prepared)
    {
        if (sender != from) revert Unauthorized();
        revert Unsupported();
    }

    function onLock(
        address sender,
        bytes32,
        address from,
        uint256,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        revert Unsupported();
    }

    function onCreateTransferLock(
        address sender,
        bytes32,
        address from,
        uint256,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        revert Unsupported();
    }

    function onCreateBurnLock(
        address sender,
        bytes32,
        address from,
        uint256,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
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

    function onPrepareMintUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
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

    /// @dev Spec §5.6: no `createMintLock`; inventory is minted to `bi.custodian`.
    function onCreateMintLock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onPrepareUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external view fromNoto(prepared) {
        revert Unsupported();
    }

    function onDelegateLock(address, bytes32, address, PreparedTransaction calldata prepared)
        external
        view
        fromNoto(prepared)
    {
        revert Unsupported();
    }

    /// @dev No lock path is delivered yet, so no delegated unlock can exist to report.
    function handleDelegateUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata) external view {
        if (msg.sender != notary) revert Unauthorized();
        if (status == AssetRegistry.Status.DEPLOYED) revert NotActive();
        revert Unsupported();
    }

    // ---- internal ----

    function _setStatus(AssetRegistry.Status to) internal {
        emit StatusChanged(status, to);
        status = to;
    }

    function _checkDenomination(uint256 amount) internal view {
        if (amount == 0 || amount % denomination != 0) revert NotDenominationMultiple();
    }

    /// @dev The hook's Signing Identities never hold DFABI (spec §2.3); `bi.custodian` is a Wallet, not one of them.
    function _isSigningIdentity(address account) internal view returns (bool) {
        return account == notary || account == minter || account == policyAdmin || account == deployer;
    }

    /// @dev Passes the prepared Noto call on, only if it is the call this hook path expects.
    function _submit(PreparedTransaction calldata prepared, bytes4 selector) internal {
        if (prepared.encodedCall.length < 4 || bytes4(prepared.encodedCall[:4]) != selector) revert WrongNotoCall();
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }
}
