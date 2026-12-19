// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title RogueMinter
/// @notice S3 fixture for T7 (c) (#81, spec §11.3): a contract deployed into RD's active hook group around BI's backend
///         (RR-05). Its external call comes from the group, which is the Noto's notary in hooks mode, so Noto mints
///         without the RD core hook seeing it: canonical supply grows, the hook's mirror does not. Disposable.
contract RogueMinter {
    event PenteExternalCall(address indexed contractAddress, bytes encodedCall);

    function mint(address noto, bytes32 txId, bytes32[] calldata outputs) external {
        emit PenteExternalCall(
            noto, abi.encodeWithSignature("mint(bytes32,bytes32[],bytes,bytes)", txId, outputs, "", "")
        );
    }
}
