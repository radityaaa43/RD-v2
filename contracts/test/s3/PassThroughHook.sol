// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";

/// @title PassThroughHook
/// @notice S3 fixture for T33 (spec §11.3): a Noto hook with no policy, so a lock lifecycle runs through hooks mode exactly
///         as Noto prepares it. Disposable; never an RD-v2 hook.
contract PassThroughHook is INotoHooks {
    function onMint(address, address, uint256, bytes calldata, PreparedTransaction calldata p) external {
        _pass(p);
    }

    function onTransfer(address, address, address, uint256, bytes calldata, PreparedTransaction calldata p) external {
        _pass(p);
    }

    function onBurn(address, address, uint256, bytes calldata, PreparedTransaction calldata p) external {
        _pass(p);
    }

    function onLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata p) external {
        _pass(p);
    }

    function onPrepareMintUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata p
    ) external {
        _pass(p);
    }

    function onPrepareBurnUnlock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata p)
        external
    {
        _pass(p);
    }

    function onUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata, PreparedTransaction calldata p)
        external
    {
        _pass(p);
    }

    function onCreateTransferLock(
        address,
        bytes32,
        address,
        uint256,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata p
    ) external {
        _pass(p);
    }

    function onCreateMintLock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata p
    ) external {
        _pass(p);
    }

    function onCreateBurnLock(address, bytes32, address, uint256, bytes calldata, PreparedTransaction calldata p)
        external
    {
        _pass(p);
    }

    function onPrepareUnlock(
        address,
        bytes32,
        UnlockRecipient[] calldata,
        bytes calldata,
        PreparedTransaction calldata p
    ) external {
        _pass(p);
    }

    function onDelegateLock(address, bytes32, address, PreparedTransaction calldata p) external {
        _pass(p);
    }

    function handleDelegateUnlock(address, bytes32, UnlockRecipient[] calldata, bytes calldata) external {}

    function _pass(PreparedTransaction calldata p) internal {
        emit PenteExternalCall(p.contractAddress, p.encodedCall);
    }
}
