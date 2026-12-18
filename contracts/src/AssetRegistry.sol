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

    struct Registration {
        string seriesCode;
        string termsVersion;
        string termsManifestCid;
        string moduleVersion;
        address noto;
        address group;
        address hook;
    }

    struct AssetInstance {
        string seriesCode;
        string termsVersion;
        string termsManifestCid;
        string moduleVersion;
        address noto;
        address group;
        address hook;
        Status status;
    }

    error Unauthorized();
    error AlreadyRegistered();
    error NotRegistered();
    error SeriesHasLiveInstance();
    error InvalidStatus();

    event InstanceRegistered(bytes32 indexed instanceId, string seriesCode, address noto, address group, address hook);
    event StatusChanged(bytes32 indexed instanceId, Status from, Status to);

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

    /// @notice Registers an instance as `DEPLOYED`. A Series has at most one `DEPLOYED` or `ACTIVE` instance, so it
    ///         never has two active ones.
    function register(bytes32 instanceId, Registration calldata r) external onlyRegistrar {
        if (_instances[instanceId].status != Status.NONE) revert AlreadyRegistered();
        Status latest = _instances[latestInstance[r.seriesCode]].status;
        if (latest == Status.DEPLOYED || latest == Status.ACTIVE) revert SeriesHasLiveInstance();

        _instances[instanceId] = AssetInstance({
            seriesCode: r.seriesCode,
            termsVersion: r.termsVersion,
            termsManifestCid: r.termsManifestCid,
            moduleVersion: r.moduleVersion,
            noto: r.noto,
            group: r.group,
            hook: r.hook,
            status: Status.DEPLOYED
        });
        latestInstance[r.seriesCode] = instanceId;
        emit InstanceRegistered(instanceId, r.seriesCode, r.noto, r.group, r.hook);
        emit StatusChanged(instanceId, Status.NONE, Status.DEPLOYED);
    }

    /// @notice `DEPLOYED → ACTIVE`, only by the instance's own Pente group, from the transition that activates its hook.
    function activate(bytes32 instanceId) external {
        AssetInstance storage i = _instances[instanceId];
        if (msg.sender != i.group || i.group == address(0)) revert Unauthorized();
        if (i.status != Status.DEPLOYED) revert InvalidStatus();
        i.status = Status.ACTIVE;
        emit StatusChanged(instanceId, Status.DEPLOYED, Status.ACTIVE);
    }

    /// @notice The registrar's authorized status changes; it can never make an instance `DEPLOYED` or `ACTIVE`.
    function setStatus(bytes32 instanceId, Status to) external onlyRegistrar {
        AssetInstance storage i = _instances[instanceId];
        Status from = i.status;
        if (from == Status.NONE) revert NotRegistered();
        if (to == Status.NONE || to == Status.DEPLOYED || to == Status.ACTIVE) revert InvalidStatus();
        i.status = to;
        emit StatusChanged(instanceId, from, to);
    }
}
