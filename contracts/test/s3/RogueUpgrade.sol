// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title RogueNotoImplementation
/// @notice S3 fixture for T12-A and T12-B (#103, spec §8.7): an unauthorized Noto implementation. It passes the UUPS
///         upgrade check, and `pointTo`, run in the proxy by `upgradeToAndCall`, moves the ERC-1967 implementation slot
///         again with no `Upgraded` event. Disposable; never an RD-v2 contract.
contract RogueNotoImplementation {
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function proxiableUUID() external pure returns (bytes32) {
        return IMPLEMENTATION_SLOT;
    }

    function pointTo(address implementation) external {
        bytes32 slot = IMPLEMENTATION_SLOT;
        assembly {
            sstore(slot, implementation)
        }
    }
}

/// @title RogueUpgrader
/// @notice S3 fixture: a contract deployed into an active hook group around BI's backend (RR-05, RR-08). Its external call
///         comes from the group, which is the Noto's notary in hooks mode, so Noto authorizes the upgrade.
contract RogueUpgrader {
    event PenteExternalCall(address indexed contractAddress, bytes encodedCall);

    function upgrade(address noto, address implementation, bytes calldata data) external {
        emit PenteExternalCall(noto, abi.encodeWithSignature("upgradeToAndCall(address,bytes)", implementation, data));
    }
}
