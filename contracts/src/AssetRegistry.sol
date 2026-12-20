// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {KeyRing} from "./KeyRing.sol";
import {SeriesLifecycle} from "./SeriesLifecycle.sol";

/// @notice What a settlement factory answers about a contract: whether it made it, and what it settles.
interface ISettlementFactory {
    function isAtom(address account) external view returns (bool);
    /// @notice The Series whose trade `account` settles under the rules for trades; zero for any other contract.
    function tradeOf(address account) external view returns (bytes32 seriesInstance);
}

/// @title AssetRegistry
/// @notice The public directory of Asset Instances on Besu (spec §2.6, §4.4). It is never a source of ownership, and a
///         status change here alone never activates or stops an instance: the hook's private lifecycle does.
contract AssetRegistry is KeyRing {
    enum Status {
        NONE,
        DEPLOYED,
        ACTIVE,
        TRADING_CLOSED,
        MATURED,
        RETIRED,
        COMPROMISED
    }

    /// @notice Immutable once registered: the instance's identity, terms and contract binding (spec §2.6, §4.8).
    struct Registration {
        string seriesCode;
        /// What the asset is, and its ISIN; a token of money has none.
        string assetType;
        string isin;
        string termsVersion;
        string termsManifestCid;
        string moduleVersion;
        address noto;
        address group;
        address hook;
    }

    /// @notice What `bi.asset.registrar` may change after registration (§2.6, §4.4). Times are Besu seconds, read by
    ///         the public settlement guard; zero means not set. RD sets none of the bond dates.
    struct Metadata {
        uint64 tradingCutoff;
        uint64 maturityDate;
        /// The Record Date freeze window: from the Record Date checkpoint to the payment date.
        uint64 freezeWindowStart;
        uint64 freezeWindowEnd;
        /// BI stopped the instance and can let it go on: no settlement runs meanwhile, but a holder is still redeemed.
        bool suspended;
    }

    struct AssetInstance {
        Registration registration;
        Metadata metadata;
        Status status;
    }

    error AlreadyRegistered();
    error NotRegistered();
    error SeriesHasLiveInstance();
    error InvalidStatus();
    error InvalidMetadata();
    error InvalidFactory();
    error UnknownSettlementContract(address account);
    error NotATradeContract(address account);

    event InstanceRegistered(bytes32 indexed instanceId, string seriesCode, address noto, address group, address hook);
    event StatusChanged(bytes32 indexed instanceId, Status from, Status to);
    event MetadataUpdated(bytes32 indexed instanceId, Metadata metadata);
    event SettlementFactoryProposed(address indexed factory, bytes32 instructionCommitment);
    event SettlementFactorySet(address indexed factory, bool admitted);

    /// @notice `bi.asset.registrar`; maker-checker on its writes is enforced by BI's backend, except the admission of a
    ///         settlement factory, which needs the approver's key here.
    bytes32 public constant REGISTRAR = "bi.asset.registrar";
    /// @notice The key that renews the lease of every instance's `LeaseGuard`.
    bytes32 public constant LEASE_KEEPER = "bi.lease.keeper";

    mapping(bytes32 instanceId => AssetInstance) internal _instances;
    /// @notice The latest instance registered for each Series code.
    mapping(string seriesCode => bytes32 instanceId) public latestInstance;

    /// @notice The factories whose contracts may hold a lock. The factory is admitted, not the contract: each settlement
    ///         has a contract of its own. A short list: `requireSettlementContract` asks each one.
    address[] public settlementFactories;
    /// @notice The factory the registrar proposed and the approver has not confirmed yet.
    address public proposedFactory;

    constructor(address registrar_, address approver_, address keyRecovery_, address leaseKeeper_) KeyRing(REGISTRAR) {
        _setKey(REGISTRAR, registrar_);
        _setKey(APPROVER, approver_);
        _setKey(KEY_RECOVERY, keyRecovery_);
        _setKey(LEASE_KEEPER, leaseKeeper_);
    }

    function instance(bytes32 instanceId) external view returns (AssetInstance memory) {
        return _instances[instanceId];
    }

    /// @notice Registers an instance as `DEPLOYED`. A Series gets a new instance only once its latest one is `RETIRED`
    ///         or `COMPROMISED`, so it never has two live ones.
    function register(bytes32 instanceId, Registration calldata registration) external onlyRole(REGISTRAR) {
        if (_instances[instanceId].status != Status.NONE) revert AlreadyRegistered();
        Status latest = _instances[latestInstance[registration.seriesCode]].status;
        if (latest != Status.NONE && latest != Status.RETIRED && latest != Status.COMPROMISED) {
            revert SeriesHasLiveInstance();
        }

        AssetInstance storage assetInstance = _instances[instanceId];
        assetInstance.registration = registration;
        assetInstance.status = Status.DEPLOYED;
        latestInstance[registration.seriesCode] = instanceId;
        emit InstanceRegistered(
            instanceId, registration.seriesCode, registration.noto, registration.group, registration.hook
        );
        emit StatusChanged(instanceId, Status.NONE, Status.DEPLOYED);
    }

    /// @notice `DEPLOYED → ACTIVE`, only by the instance's own Pente group, from the transition that activates its hook.
    function activate(bytes32 instanceId) external {
        _fromGroup(instanceId, Status.DEPLOYED, Status.ACTIVE);
    }

    /// @notice `MATURED → RETIRED`, only by the instance's own Pente group, from the transition in which its hook found no
    ///         unit left. No key retires it here, because that would end the redemption of whoever still holds.
    function retire(bytes32 instanceId) external {
        _fromGroup(instanceId, Status.MATURED, Status.RETIRED);
    }

    function _fromGroup(bytes32 instanceId, Status from, Status to) internal {
        AssetInstance storage assetInstance = _instances[instanceId];
        address group = assetInstance.registration.group;
        if (msg.sender != group || group == address(0)) revert Unauthorized();
        if (assetInstance.status != from) revert InvalidStatus();
        assetInstance.status = to;
        emit StatusChanged(instanceId, from, to);
    }

    /// @notice Status changes: the hook's lifecycle mirrored (`SeriesLifecycle`), so it can never make an
    ///         instance `DEPLOYED` or `ACTIVE`, skip a status or take one back; `RETIRED` is final and a `COMPROMISED`
    ///         instance only retires, so a replaced instance never comes back. `COMPROMISED` is for good, so it needs two
    ///         keys: the registrar suspends the instance, which takes effect at once, and the approver then declares it.
    ///         The approver also retires it; any other instance retires only through its hook (`retire`).
    function setStatus(bytes32 instanceId, Status to) external {
        _onlyRole(to == Status.COMPROMISED || to == Status.RETIRED ? APPROVER : REGISTRAR);
        AssetInstance storage assetInstance = _instances[instanceId];
        Status from = assetInstance.status;
        if (from == Status.NONE) revert NotRegistered();
        if (!SeriesLifecycle.allows(from, to)) revert InvalidStatus();
        if (to == Status.COMPROMISED && !assetInstance.metadata.suspended) revert InvalidStatus();
        if (to == Status.RETIRED && from != Status.COMPROMISED) revert InvalidStatus();
        assetInstance.status = to;
        emit StatusChanged(instanceId, from, to);
    }

    /// @notice Updates only the mutable metadata. The registration (identity, terms, Noto, group, hook and module
    ///         binding) and the status are not parameters, so no metadata update can change them.
    function updateMetadata(bytes32 instanceId, Metadata calldata metadata) external onlyRole(REGISTRAR) {
        AssetInstance storage assetInstance = _instances[instanceId];
        if (assetInstance.status == Status.NONE) revert NotRegistered();
        if (assetInstance.status == Status.RETIRED) revert InvalidStatus();
        bool noWindow = metadata.freezeWindowStart == 0 && metadata.freezeWindowEnd == 0;
        if (!noWindow && (metadata.freezeWindowStart == 0 || metadata.freezeWindowStart >= metadata.freezeWindowEnd)) {
            revert InvalidMetadata();
        }
        assetInstance.metadata = metadata;
        emit MetadataUpdated(instanceId, metadata);
    }

    /// @notice The registrar proposes a factory; a new proposal replaces the one that waits.
    function proposeSettlementFactory(address factory, bytes32 instructionCommitment) external onlyRole(REGISTRAR) {
        if (factory.code.length == 0 || _factorySlot(factory) != 0) revert InvalidFactory();
        proposedFactory = factory;
        emit SettlementFactoryProposed(factory, instructionCommitment);
    }

    /// @notice The approver admits the factory that waits. It names the factory, so a proposal replaced in the meantime is
    ///         not confirmed by mistake.
    function confirmSettlementFactory(address factory) external onlyRole(APPROVER) {
        if (factory == address(0) || factory != proposedFactory) revert InvalidFactory();
        delete proposedFactory;
        settlementFactories.push(factory);
        emit SettlementFactorySet(factory, true);
    }

    /// @notice The registrar withdraws a factory alone, at once. It stops new delegations to the factory's contracts; a
    ///         lock one of them already holds stays with it.
    function withdrawSettlementFactory(address factory) external onlyRole(REGISTRAR) {
        uint256 slot = _factorySlot(factory);
        if (slot == 0) revert InvalidFactory();
        settlementFactories[slot - 1] = settlementFactories[settlementFactories.length - 1];
        settlementFactories.pop();
        emit SettlementFactorySet(factory, false);
    }

    /// @dev Index in `settlementFactories` plus one; zero when not there.
    function _factorySlot(address factory) internal view returns (uint256) {
        for (uint256 i = 0; i < settlementFactories.length; i++) {
            if (settlementFactories[i] == factory) return i + 1;
        }
        return 0;
    }

    /// @notice Reverts unless an admitted factory made `account`. A hook calls it in the transaction that hands a lock
    ///         over. It proves the contract's code, not what the contract holds.
    function requireSettlementContract(address account) external view {
        for (uint256 i = 0; i < settlementFactories.length; i++) {
            if (ISettlementFactory(settlementFactories[i]).isAtom(account)) return;
        }
        revert UnknownSettlementContract(account);
    }

    /// @notice Reverts unless an admitted factory made `account` to settle a trade of this very Series. A Series' hook calls
    ///         it as a bank hands a lock over: an atom made as an issuance would escape the freeze window and the cutoff.
    function requireTradeContract(address account, bytes32 seriesInstance) external view {
        for (uint256 i = 0; i < settlementFactories.length; i++) {
            if (ISettlementFactory(settlementFactories[i]).tradeOf(account) == seriesInstance) return;
        }
        revert NotATradeContract(account);
    }
}
