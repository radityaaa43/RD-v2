// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/// @title HarnessRegistry
/// @notice Disposable Gate A stand-in for `AssetRegistry` (specification §4.4). Public, on Besu.
///         The registrar registers an instance as DEPLOYED; only the instance's bound Pente group
///         address may move it DEPLOYED -> ACTIVE. Never an RD-v2 registry; never reused.
contract HarnessRegistry {
    enum Status { NONE, DEPLOYED, ACTIVE }

    struct Entry {
        address noto;
        address group;
        address hook;
        Status status;
    }

    address public immutable registrar;
    mapping(bytes32 => Entry) public entries;

    event Registered(bytes32 indexed instanceId, address noto, address group, address hook);
    event Activated(bytes32 indexed instanceId, address by);

    error NotRegistrar(address caller);
    error AlreadyRegistered(bytes32 instanceId);
    error NotBoundGroup(address caller, address group);
    error NotDeployed(bytes32 instanceId, Status status);

    constructor() {
        registrar = msg.sender;
    }

    function register(bytes32 instanceId, address noto, address group, address hook) external {
        if (msg.sender != registrar) revert NotRegistrar(msg.sender);
        if (entries[instanceId].status != Status.NONE) revert AlreadyRegistered(instanceId);
        entries[instanceId] = Entry(noto, group, hook, Status.DEPLOYED);
        emit Registered(instanceId, noto, group, hook);
    }

    function activate(bytes32 instanceId) external {
        Entry storage e = entries[instanceId];
        if (msg.sender != e.group) revert NotBoundGroup(msg.sender, e.group);
        if (e.status != Status.DEPLOYED) revert NotDeployed(instanceId, e.status);
        e.status = Status.ACTIVE;
        emit Activated(instanceId, msg.sender);
    }

    function statusOf(bytes32 instanceId) external view returns (Status) {
        return entries[instanceId].status;
    }
}
