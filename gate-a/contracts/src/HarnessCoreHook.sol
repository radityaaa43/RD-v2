// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {INotoHooks} from "./vendor/INotoHooks.sol";

interface IHarnessRegistry {
    function activate(bytes32 instanceId) external;
}

/// @title HarnessCoreHook
/// @notice Disposable Gate A stand-in for the core policy hook (specification §4.2, §4.3, §4.7),
///         reduced to what T6 and T7 exercise: notary authentication, requester authorization,
///         set-once Noto binding, activation gating with an atomic registry update, a policy
///         flag, and a supply mirror. Lock operations are out of this harness and revert.
contract HarnessCoreHook is INotoHooks {
    address public immutable notary; // the notary Signing Identity: msg.sender of every Noto callback
    address public immutable deployer; // binds and activates (deployment identity)
    address public immutable policyAdmin; // changes policy flags
    address public immutable minter; // the only requester allowed to mint
    address public immutable registry;
    bytes32 public immutable instanceId;

    address public noto; // set once
    bool public active;
    bool public paused;
    uint256 public supply;
    mapping(address => uint256) public balanceOf;

    error NotNotary(address caller);
    error NotDeployer(address caller);
    error NotPolicyAdmin(address caller);
    error NotMinter(address requester);
    error NotOwner(address requester, address from);
    error NotActive();
    error IsPaused();
    error WrongNoto(address called, address bound);
    error AlreadyBound();
    error NotBound();
    error AlreadyActive();
    error InsufficientMirror(address from, uint256 balance, uint256 amount);
    error Unsupported();

    event Bound(address noto);
    event Activation(bytes32 instanceId);
    event Paused(bool paused);

    constructor(
        address notary_,
        address deployer_,
        address policyAdmin_,
        address minter_,
        address registry_,
        bytes32 instanceId_
    ) {
        notary = notary_;
        deployer = deployer_;
        policyAdmin = policyAdmin_;
        minter = minter_;
        registry = registry_;
        instanceId = instanceId_;
    }

    // ---- administration (own Signing Identities, not the notary) ----

    function bindNoto(address noto_) external {
        if (msg.sender != deployer) revert NotDeployer(msg.sender);
        if (noto != address(0)) revert AlreadyBound();
        noto = noto_;
        emit Bound(noto_);
    }

    function activate() external {
        if (msg.sender != deployer) revert NotDeployer(msg.sender);
        if (noto == address(0)) revert NotBound();
        if (active) revert AlreadyActive();
        active = true;
        emit Activation(instanceId);
        // Same Pente transition: the registry moves DEPLOYED -> ACTIVE, or the whole activation reverts.
        emit PenteExternalCall(registry, abi.encodeCall(IHarnessRegistry.activate, (instanceId)));
    }

    function setPaused(bool paused_) external {
        if (msg.sender != policyAdmin) revert NotPolicyAdmin(msg.sender);
        paused = paused_;
        emit Paused(paused_);
    }

    // ---- protocol-facing entry points ----

    modifier fromNoto(PreparedTransaction calldata prepared) {
        if (msg.sender != notary) revert NotNotary(msg.sender);
        if (!active) revert NotActive();
        if (prepared.contractAddress != noto) revert WrongNoto(prepared.contractAddress, noto);
        _;
    }

    function onMint(
        address sender,
        address to,
        uint256 amount,
        bytes calldata data, // named so callers can pass it by key; unused
        PreparedTransaction calldata prepared
    ) external override fromNoto(prepared) {
        data;
        if (sender != minter) revert NotMinter(sender);
        if (paused) revert IsPaused();
        supply += amount;
        balanceOf[to] += amount;
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }

    function onTransfer(
        address sender,
        address from,
        address to,
        uint256 amount,
        bytes calldata data, // named so callers can pass it by key; unused
        PreparedTransaction calldata prepared
    ) external override fromNoto(prepared) {
        data;
        if (sender != from) revert NotOwner(sender, from);
        if (paused) revert IsPaused();
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientMirror(from, bal, amount);
        balanceOf[from] = bal - amount;
        balanceOf[to] += amount;
        emit PenteExternalCall(prepared.contractAddress, prepared.encodedCall);
    }

    // ponytail: burn and every lock path are out of T6/T7 scope; the RD-v2 core hook implements them.
    function onBurn(address, address, uint256, bytes calldata, PreparedTransaction calldata) external pure override {
        revert Unsupported();
    }

    function onLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onPrepareMintUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onPrepareBurnUnlock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onCreateTransferLock(
        address, bytes32, address, uint256, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata
    ) external pure override {
        revert Unsupported();
    }

    function onCreateMintLock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onCreateBurnLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onPrepareUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata)
        external pure override
    {
        revert Unsupported();
    }

    function onDelegateLock(address, bytes32, address, PreparedTransaction calldata) external pure override {
        revert Unsupported();
    }

    function handleDelegateUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata) external view override {
        // Never reverts for the notary (interface rule); no lock exists in this harness.
        if (msg.sender != notary) revert NotNotary(msg.sender);
    }
}
