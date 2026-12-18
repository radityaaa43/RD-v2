// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title AssetRegistry
/// @notice The public directory of Asset Instances on Besu (spec §2.6, §4.4). It is never a source of ownership, and a
///         status change here alone never activates or stops an instance: the hook's private lifecycle does.
contract AssetRegistry {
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
        bool paused;
    }

    struct AssetInstance {
        Registration registration;
        Metadata metadata;
        Status status;
    }

    error Unauthorized();
    error AlreadyRegistered();
    error NotRegistered();
    error SeriesHasLiveInstance();
    error InvalidStatus();
    error InvalidMetadata();

    event InstanceRegistered(bytes32 indexed instanceId, string seriesCode, address noto, address group, address hook);
    event StatusChanged(bytes32 indexed instanceId, Status from, Status to);
    event MetadataUpdated(bytes32 indexed instanceId, Metadata metadata);

    /// @notice `bi.asset.registrar`; maker-checker on its writes is enforced by BI's backend.
    address public immutable registrar;

    mapping(bytes32 instanceId => AssetInstance) internal _instances;
    /// @notice The latest instance registered for each Series code.
    mapping(string seriesCode => bytes32 instanceId) public latestInstance;

    constructor(address registrar_) {
        registrar = registrar_;
    }

    modifier onlyRegistrar() {
        if (msg.sender != registrar) revert Unauthorized();
        _;
    }

    function instance(bytes32 instanceId) external view returns (AssetInstance memory) {
        return _instances[instanceId];
    }

    /// @notice Registers an instance as `DEPLOYED`. A Series gets a new instance only once its latest one is `RETIRED`
    ///         or `COMPROMISED`, so it never has two live ones.
    function register(bytes32 instanceId, Registration calldata registration) external onlyRegistrar {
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
        AssetInstance storage assetInstance = _instances[instanceId];
        address group = assetInstance.registration.group;
        if (msg.sender != group || group == address(0)) revert Unauthorized();
        if (assetInstance.status != Status.DEPLOYED) revert InvalidStatus();
        assetInstance.status = Status.ACTIVE;
        emit StatusChanged(instanceId, Status.DEPLOYED, Status.ACTIVE);
    }

    /// @notice The registrar's authorized status changes; it can never make an instance `DEPLOYED` or `ACTIVE`, and
    ///         `RETIRED` is final and a `COMPROMISED` instance only retires, so a replaced instance never comes back.
    ///         The lifecycle order between the other statuses arrives with the Series lifecycle.
    function setStatus(bytes32 instanceId, Status to) external onlyRegistrar {
        AssetInstance storage assetInstance = _instances[instanceId];
        Status from = assetInstance.status;
        if (from == Status.NONE) revert NotRegistered();
        if (
            from == Status.RETIRED || (from == Status.COMPROMISED && to != Status.RETIRED) || to == Status.NONE
                || to == Status.DEPLOYED || to == Status.ACTIVE
        ) {
            revert InvalidStatus();
        }
        assetInstance.status = to;
        emit StatusChanged(instanceId, from, to);
    }

    /// @notice Updates only the mutable metadata. The registration (identity, terms, Noto, group, hook and module
    ///         binding) and the status are not parameters, so no metadata update can change them.
    function updateMetadata(bytes32 instanceId, Metadata calldata metadata) external onlyRegistrar {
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
}
