// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {IContractModule} from "./IContractModule.sol";
import {ICouponModule} from "./ICouponModule.sol";
import {LeaseGuard} from "./LeaseGuard.sol";
import {SeriesLifecycle} from "./SeriesLifecycle.sol";
import {SettlementDeadlineGuard} from "./SettlementDeadlineGuard.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title DfabiCoreHook
/// @notice The only policy entry point of one DFABI Series (spec §4.2, §4.3). Runs privately in the Series' BI-only
///         Pente group as the hook of its Noto token, beside the one Contract Module bound at deployment. Noto stays
///         canonical for ownership; the mirror here is derived from hook callbacks.
/// @dev Security standard §4.7: every Noto entry point checks `msg.sender == notary`, activation and the bound Noto;
///      the only external calls are the prepared Noto call (Noto address and expected selector), the public settlement
///      guard, the lease guard before every new operation (§9.6) and the registry's activation. The transfer-lock
///      path of a DvP leg (spec §5.0) and the holder's Redemption burn-lock (§5.10) are open: policy gates each new
///      step, never the return of a lock to its owner (§6.4). The inventory burn of `bi.custodian` is open (§5.6); other
///      burn, mint-lock and direct unlock paths are refused until they are delivered; those that name an owner check
///      the owner's own Signing Identity first, so nothing ever burns or moves a holding for its owner.
contract DfabiCoreHook is INotoHooks {
    using TransferLocks for TransferLocks.Book;

    bytes4 internal constant NOTO_MINT = bytes4(keccak256("mint(bytes32,bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_TRANSFER = bytes4(keccak256("transfer(bytes32,bytes32[],bytes32[],bytes,bytes)"));
    bytes4 internal constant NOTO_CREATE_LOCK = bytes4(keccak256("createLock(bytes,bytes32,bytes32,bytes)"));
    bytes4 internal constant NOTO_UPDATE_LOCK = bytes4(keccak256("updateLock(bytes32,bytes,bytes32,bytes32,bytes)"));
    bytes4 internal constant NOTO_DELEGATE_LOCK = bytes4(keccak256("delegateLock(bytes32,bytes,address,bytes)"));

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
    error NotInReconciliationOrPause();
    error SupplyOutstanding();
    error InventoryTransfer();
    error AwardOutstanding();
    error StalePolicyVersion();

    /// @notice The Series configuration, fixed at deployment.
    struct Configuration {
        address notary;
        /// `bi.dfabi.minter`: the only Signing Identity whose mint is accepted; never holds a balance.
        address minter;
        /// `bi.custodian`: the only Wallet a mint reaches; what it holds is issuer inventory.
        address custodian;
        /// `bi.policy.admin`: private policy, Tranche approval and the lifecycle status.
        address policyAdmin;
        /// `bi.coupon.servicer`: registers Coupon Events and records Entitlement payments from approved terms; nothing else.
        address couponServicer;
        /// The recovery identity (spec §2.3, §9.7): mirror correction only, under BI's maker-checker.
        address recovery;
        address registry;
        address guard;
        /// The lease guard (spec §9.6), checked before the Noto call of every new operation.
        address leaseGuard;
        bytes32 instanceId;
        address module;
        /// The Series Denomination in raw units at `LEDGER_SCALE`.
        uint256 denomination;
    }

    event Activated();
    event PolicyInitialized(uint256 policyVersion);
    /// @notice The private audit trail (AC-13.1): every policy change with its version and the exact call that made it.
    event PolicyChanged(uint256 policyVersion, bytes change);
    event StatusChanged(AssetRegistry.Status from, AssetRegistry.Status to);
    event CouponEventRegistered(
        bytes32 indexed eventId, uint32 batchVersion, uint64 checkpoint, bytes32 termsReference, bytes32 commitment
    );
    event EntitlementPaymentRecorded(bytes32 indexed eventId, bytes32 indexed entitlementId);
    /// @notice Policy changes (spec §6.2): each carries the `policyVersion` it created and, for a flag, the old and new
    ///         value. The hook emits them, never the module (ADR-0020).
    event TrancheApproved(uint256 policyVersion, bytes32 trancheReference, uint256 cap);
    event MintAuthorized(uint256 policyVersion, bytes32 trancheReference, uint256 amount);
    event EligibilityChanged(uint256 policyVersion, address wallet, bool from, bool to);
    event FreezeChanged(uint256 policyVersion, address wallet, bool from, bool to);
    event PauseChanged(uint256 policyVersion, bool from, bool to);
    event MarketStatusChanged(uint256 policyVersion, bool from, bool to);
    /// @notice The private audit trail of a mirror correction (spec §9.7 control 6).
    event MirrorCorrected(bytes32[] settledLocks, TransferLocks.Adjustment[] adjustments);

    address public immutable notary;
    address public immutable minter;
    address public immutable custodian;
    address public immutable policyAdmin;
    address public immutable couponServicer;
    address public immutable recovery;
    /// @notice The deployment identity: binds Noto and activates, orchestrated by BI's deployment saga.
    address public immutable deployer;
    address public immutable registry;
    address public immutable guard;
    address public immutable leaseGuard;
    bytes32 public immutable instanceId;
    /// @notice The Contract Module, bound at deployment and never swapped.
    IContractModule public immutable module;
    /// @notice The module's runtime code hash at deployment: the artifact hash the saga checks against the approved
    ///         module version.
    bytes32 public immutable moduleCodehash;
    /// @notice Fixed at deployment (spec §6.2); no policy function changes it.
    uint256 public immutable denomination;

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
    ///         `balanceOf` is the spendable balance; locked DFABI is in `lockedBalanceOf` until its lock is settled.
    mapping(address wallet => uint256) public balanceOf;
    uint256 public totalSupply;
    TransferLocks.Book internal _locks;
    /// @dev The Redemption burn-locks not yet settled (spec §5.10): their prepared spend is the burn of the holding.
    mapping(bytes32 lockId => bool) internal _burnLocks;

    constructor(Configuration memory c) {
        if (
            c.registry == address(0) || c.guard == address(0) || c.leaseGuard == address(0) || c.module == address(0)
                || c.denomination == 0 || c.instanceId == bytes32(0)
        ) {
            revert InvalidConfiguration();
        }
        address[7] memory ids =
            [msg.sender, c.notary, c.minter, c.custodian, c.policyAdmin, c.couponServicer, c.recovery];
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
        couponServicer = c.couponServicer;
        recovery = c.recovery;
        deployer = msg.sender;
        registry = c.registry;
        guard = c.guard;
        leaseGuard = c.leaseGuard;
        instanceId = c.instanceId;
        module = IContractModule(c.module);
        moduleCodehash = c.module.codehash;
        denomination = c.denomination;
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        _;
    }

    modifier onlyPolicyAdmin() {
        if (msg.sender != policyAdmin) revert Unauthorized();
        _;
    }

    modifier onlyCouponServicer() {
        if (msg.sender != couponServicer) revert Unauthorized();
        _;
    }

    /// @dev A policy change applies prospectively under exactly the next `policyVersion`, audited, as in the RD core
    ///      hook; none before initialization, which would open activation.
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

    /// @notice DFABI held outside `bi.custodian`: a locked Award leg is still inventory until it settles.
    function circulatingSupply() external view returns (uint256) {
        return totalSupply - balanceOf[custodian] - _locks.lockedBalanceOf[custodian];
    }

    function lockedBalanceOf(address wallet) external view returns (uint256) {
        return _locks.lockedBalanceOf[wallet];
    }

    /// @notice The locks the mirror holds as delegated: BI's backend checks them during post-restart event catch-up.
    function delegatedLocks() external view returns (bytes32[] memory) {
        return _locks.delegated;
    }

    function lockOf(bytes32 lockId) external view returns (TransferLocks.Lock memory) {
        return _locks.locks[lockId];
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
    ///         cumulative Series cap. The first approval fixes the cumulative cap; the module refuses any other value
    ///         later, so nothing raises it: reopening is [Extended] (AC-X.1).
    function approveTranche(uint256 version, bytes32 trancheReference, uint256 cap, uint256 cumulativeCap)
        external
        policyChange(version)
    {
        _checkDenomination(cap);
        _checkDenomination(cumulativeCap);
        module.approveTranche(trancheReference, cap, cumulativeCap);
        emit TrancheApproved(policyVersion, trancheReference, cap);
    }

    /// @notice Authorizes, once, the amount `bi.dfabi.minter` may mint for a Tranche: the total approved Award Nominal.
    function authorizeMint(uint256 version, bytes32 trancheReference, uint256 amount) external policyChange(version) {
        _checkDenomination(amount);
        module.authorizeMint(trancheReference, amount);
        emit MintAuthorized(policyVersion, trancheReference, amount);
    }

    function setEligible(uint256 version, address wallet, bool eligible_) external policyChange(version) {
        emit EligibilityChanged(policyVersion, wallet, eligible[wallet], eligible_);
        eligible[wallet] = eligible_;
    }

    function setFrozen(uint256 version, address wallet, bool frozen_) external policyChange(version) {
        emit FreezeChanged(policyVersion, wallet, frozen[wallet], frozen_);
        frozen[wallet] = frozen_;
    }

    function setPaused(uint256 version, bool paused_) external policyChange(version) {
        emit PauseChanged(policyVersion, paused, paused_);
        paused = paused_;
    }

    function setMarketOpen(uint256 version, bool open) external policyChange(version) {
        emit MarketStatusChanged(policyVersion, marketOpen, open);
        marketOpen = open;
    }

    /// @notice BI's lifecycle status changes (spec §5.11), by the rule the registry mirrors (`SeriesLifecycle`), once
    ///         active. Retirement is refused while the mirror holds any DFABI, locked or inventory included: zero supply is
    ///         necessary, never sufficient, and BI's backend checks the rest of the conditions before it asks.
    function setStatus(AssetRegistry.Status to) external onlyPolicyAdmin {
        if (status == AssetRegistry.Status.DEPLOYED || !SeriesLifecycle.allows(status, to)) revert InvalidStatus();
        if (to == AssetRegistry.Status.RETIRED && totalSupply != 0) revert SupplyOutstanding();
        _setStatus(to);
    }

    // ---- Coupon Events (`bi.coupon.servicer`; coupon-bearing modules only, spec §5.9) ----

    /// @notice Registers a Coupon Event's batch version in the Fixed Coupon Module, which checks the commitment against
    ///         the Entitlement list. Not before activation, nor once the Series is `RETIRED` or `COMPROMISED`. A module
    ///         without Coupon Events (the Discount Module) has no such function, so the call reverts.
    function registerCouponEvent(
        ICouponModule.CouponEvent calldata ev,
        ICouponModule.Entitlement[] calldata entitlements
    ) external onlyCouponServicer {
        if (status == AssetRegistry.Status.DEPLOYED) {
            revert NotActive();
        }
        if (status == AssetRegistry.Status.RETIRED || status == AssetRegistry.Status.COMPROMISED) {
            revert StatusForbids();
        }
        ICouponModule(address(module)).registerCouponEvent(ev, entitlements);
        emit CouponEventRegistered(ev.eventId, ev.batchVersion, ev.checkpoint, ev.termsReference, ev.commitment);
    }

    /// @notice Records, once, that an Entitlement was paid by its RD Treasury transfer. A payment that settled stays
    ///         recordable on a `COMPROMISED` Series, so payment history is never lost; nothing is recorded once `RETIRED`.
    function recordEntitlementPayment(bytes32 eventId, bytes32 entitlementId) external onlyCouponServicer {
        if (status == AssetRegistry.Status.DEPLOYED) revert NotActive();
        if (status == AssetRegistry.Status.RETIRED) revert StatusForbids();
        ICouponModule(address(module)).recordEntitlementPayment(eventId, entitlementId);
        emit EntitlementPaymentRecorded(eventId, entitlementId);
    }

    // ---- Noto entry points ----

    /// @notice Mints only for `bi.dfabi.minter`, only to `bi.custodian`, while `ACTIVE` and unpaused, consuming the Tranche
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
        if (paused) revert SeriesPaused();
        if (to != custodian) revert InvalidRecipient();
        if (data.length != 32) revert InvalidTrancheReference();
        _checkDenomination(amount);
        // casting to bytes32 is safe because data is exactly 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        module.issue(bytes32(data), amount);

        totalSupply += amount;
        balanceOf[to] += amount;
        emit PenteExternalCall(guard, abi.encodeCall(SettlementDeadlineGuard.checkMint, (instanceId)));
        _submitNew(prepared, NOTO_MINT);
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
        // Inventory leaves `bi.custodian` only as a Primary Award leg against RD (spec §5.6: M = N_s + N_b).
        if (from == custodian) revert InventoryTransfer();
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
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @notice The inventory burn (spec §5.6): `bi.custodian` burns its own unsold, spendable inventory once
    ///         distribution is terminal (no Award leg still locked), while `ACTIVE`, in Denomination multiples. Noto v1.0.0 submits a burn as its
    ///         `transfer`. No forced burn: only the holder's own Signing Identity may ever burn its holding; a bank's
    ///         burn is the Redemption burn-lock, which arrives with its ticket.
    function onBurn(address sender, address from, uint256 amount, bytes calldata, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        if (sender != from) revert Unauthorized();
        if (from != custodian) revert Unsupported();
        if (status != AssetRegistry.Status.ACTIVE) revert StatusForbids();
        _checkDenomination(amount);
        if (balanceOf[from] < amount) revert InsufficientBalance();
        // ponytail: an open custodian lock is the Award the hook can see; an Award not yet locked is the backend's to check.
        if (_locks.lockedBalanceOf[from] != 0) revert AwardOutstanding();
        balanceOf[from] -= amount;
        totalSupply -= amount;
        _submitNew(prepared, NOTO_TRANSFER);
    }

    /// @notice A new DvP leg: a Wallet locks only its own spendable DFABI, while `ACTIVE` and unpaused, eligible and
    ///         unfrozen, in Denomination multiples.
    function onLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        _checkNewOperation(from);
        // Spec §5.8: a bank's DvP leg needs the Series' market open; the custodian's Primary Award leg does not.
        if (from != custodian && !marketOpen) revert MarketClosed();
        _checkDenomination(amount);
        if (balanceOf[from] < amount) revert InsufficientBalance();
        _locks.open(balanceOf, lockId, from, amount);
        _submitNew(prepared, NOTO_CREATE_LOCK);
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

    /// @notice The Redemption atom's DFABI leg (spec §5.10): a holder burn-locks its own spendable DFABI, with the burn
    ///         prepared, only once the Series is `TRADING_CLOSED` or `MATURED`. The public settlement guard keeps the
    ///         burn from executing before Maturity; nobody but the holder's own Signing Identity ever burn-locks it.
    function onCreateBurnLock(
        address sender,
        bytes32 lockId,
        address from,
        uint256 amount,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        if (sender != from) revert Unauthorized();
        _checkRedemption(from);
        _checkDenomination(amount);
        if (balanceOf[from] < amount) revert InsufficientBalance();
        _locks.open(balanceOf, lockId, from, amount);
        _locks.locks[lockId].spend = keccak256(abi.encode(new UnlockRecipient[](0)));
        _burnLocks[lockId] = true;
        _submitNew(prepared, NOTO_CREATE_LOCK);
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

    /// @notice The lock's owner prepares its spend for exactly the locked amount. A spend to other Wallets is a new
    ///         operation, checked like a transfer; preparing the lock back to its owner is recovery and always allowed.
    function onPrepareUnlock(
        address sender,
        bytes32 lockId,
        UnlockRecipient[] calldata recipients,
        bytes calldata,
        PreparedTransaction calldata prepared
    ) external fromNoto(prepared) {
        bool toOwner = _locks.prepare(lockId, sender, recipients);
        if (_burnLocks[lockId]) {
            // A burn-lock never becomes a transfer: only its return to the owner, which ends it as a burn-lock.
            if (!toOwner) revert InvalidRecipient();
            delete _burnLocks[lockId];
        }
        if (!toOwner) {
            _checkNewOperation(sender);
            for (uint256 i; i < recipients.length; i++) {
                address to = recipients[i].to;
                if (_isSigningIdentity(to)) revert InvalidRecipient();
                if (!eligible[to]) revert NotEligible();
                if (frozen[to]) revert WalletFrozen();
                _checkDenomination(recipients[i].amount);
            }
            _checkLease();
        }
        _submit(prepared, NOTO_UPDATE_LOCK);
    }

    /// @notice The lock's owner delegates its prepared lock. To an atom it is a new operation; to itself, once prepared
    ///         back to itself, it is a step of recovering the lock (spec §9.4) and always allowed.
    function onDelegateLock(address sender, bytes32 lockId, address delegate, PreparedTransaction calldata prepared)
        external
        fromNoto(prepared)
    {
        if (!_locks.delegate(lockId, sender, delegate)) {
            if (_burnLocks[lockId]) _checkRedemption(sender);
            else _checkNewOperation(sender);
            _checkLease();
        }
        _submit(prepared, NOTO_DELEGATE_LOCK);
    }

    /// @notice After the delegate spent or cancelled a lock on Besu: updates the mirror, if the outcome is the prepared
    ///         spend or the return to the owner (spec §4.7 rule 7). No policy applies: the ledger already settled. A
    ///         Redemption burn reduces the supply by what nobody received.
    function handleDelegateUnlock(address, bytes32 lockId, UnlockRecipient[] calldata recipients, bytes calldata)
        external
    {
        if (msg.sender != notary) revert Unauthorized();
        if (status == AssetRegistry.Status.DEPLOYED) revert NotActive();
        uint256 locked = _locks.locks[lockId].amount;
        _locks.settle(balanceOf, lockId, recipients);
        uint256 received;
        for (uint256 i; i < recipients.length; i++) {
            received += recipients[i].amount;
        }
        totalSupply -= locked - received;
        delete _burnLocks[lockId];
    }

    /// @notice Mirror correction (spec §9.7, AC-14.3), as in the RD core hook: the recovery identity drops delegated locks
    ///         Noto has already ended and moves mirrored balances to canonical Noto, never calling Noto. Only while the
    ///         Series is in reconciliation (a dropped lock closes the startup barrier) or paused.
    function correctMirror(bytes32[] calldata settledLocks, TransferLocks.Adjustment[] calldata adjustments) external {
        if (msg.sender != recovery) revert Unauthorized();
        if (status == AssetRegistry.Status.DEPLOYED) revert NotActive();
        // A COMPROMISED Series is reconciled for evidence and never corrected (spec §9.7).
        if (status == AssetRegistry.Status.COMPROMISED) revert StatusForbids();
        if (settledLocks.length == 0 && !paused) revert NotInReconciliationOrPause();
        for (uint256 i; i < settledLocks.length; i++) {
            delete _burnLocks[settledLocks[i]];
            totalSupply -= _locks.drop(settledLocks[i]);
        }
        totalSupply = TransferLocks.adjust(balanceOf, totalSupply, adjustments);
        if (settledLocks.length > 0) {
            emit PenteExternalCall(leaseGuard, abi.encodeCall(LeaseGuard.requireUnlocked, (noto, settledLocks)));
        }
        emit MirrorCorrected(settledLocks, adjustments);
    }

    // ---- internal ----

    function _setStatus(AssetRegistry.Status to) internal {
        emit StatusChanged(status, to);
        status = to;
    }

    /// @dev What every new settlement step of `wallet` needs; never applied to cancellation or recovery (§6.4).
    function _checkNewOperation(address wallet) internal view {
        if (status != AssetRegistry.Status.ACTIVE) revert StatusForbids();
        if (paused) revert SeriesPaused();
        if (!eligible[wallet]) revert NotEligible();
        if (frozen[wallet]) revert WalletFrozen();
    }

    /// @dev A Redemption step of the holder (spec §5.11): `TRADING_CLOSED` or `MATURED`, unpaused, unfrozen. Eligibility is
    ///      for trading; it never takes away the right to be repaid.
    function _checkRedemption(address wallet) internal view {
        if (status != AssetRegistry.Status.TRADING_CLOSED && status != AssetRegistry.Status.MATURED) {
            revert StatusForbids();
        }
        if (paused) revert SeriesPaused();
        if (frozen[wallet]) revert WalletFrozen();
    }

    function _checkDenomination(uint256 amount) internal view {
        if (amount == 0 || amount % denomination != 0) revert NotDenominationMultiple();
    }

    /// @dev The hook's Signing Identities never hold DFABI (spec §2.3); `bi.custodian` is a Wallet, not one of them.
    function _isSigningIdentity(address account) internal view returns (bool) {
        return account == notary || account == minter || account == policyAdmin || account == couponServicer
            || account == recovery || account == deployer;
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

    /// @dev Passes the prepared Noto call on, only if it is the call this hook path expects.
    function _submit(PreparedTransaction calldata prepared, bytes4 selector) internal {
        if (prepared.encodedCall.length < 4 || bytes4(prepared.encodedCall[:4]) != selector) revert WrongNotoCall();
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }
}
