// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {IPenteExternalCall} from "./vendor/IPenteExternalCall.sol";

interface INotoMint {
    function mint(bytes32 txId, bytes32[] calldata outputs, bytes calldata signature, bytes calldata data) external;
}

/// @title RogueMinter
/// @notice Gate A T7 attack contract. An unauthorized identity deploys it into an Asset Instance's
///         hook group and asks the group to call `Noto.mint` directly, around the core hook.
///         Noto authorizes mint by `msg.sender == notary`, and in hooks mode the notary is the
///         group address, so an accepted call creates an output the hook never saw.
///         The output is a random hash with no private state behind it: it can never be spent.
contract RogueMinter is IPenteExternalCall {
    event RogueMintRequested(address noto, bytes32 txId, bytes32 output);

    function mintAround(address noto, bytes32 txId, bytes32 output) external {
        bytes32[] memory outputs = new bytes32[](1);
        outputs[0] = output;
        emit RogueMintRequested(noto, txId, output);
        emit PenteExternalCall(noto, abi.encodeCall(INotoMint.mint, (txId, outputs, "", "")));
    }
}
