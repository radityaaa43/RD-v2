// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title EntitlementBatch
/// @notice The `EntitlementBatch` commitment (spec §5.9 step 5, §2.8): the EIP-712 hash of an Entitlement list sorted by
///         Entitlement id, with its `eventId`. The Series' module and the RD servicing module recompute it from the same
///         list in their own groups, which cannot read each other (spec §5.9 trust boundary).
library EntitlementBatch {
    /// @notice One Entitlement: the beneficiary's RD Settlement Wallet and the amount in raw RD units.
    struct Entitlement {
        bytes32 entitlementId;
        address beneficiary;
        uint256 amount;
    }

    /// @dev The one canonical commitment domain (spec §2.8): `RD-v2`, version 1, the configured `CHAIN_ID` (never the
    ///      private EVM's, so never `block.chainid`), `verifyingContract` fixed per commitment kind. Same as
    ///      apps/backend/src/commitments.ts.
    function domainSeparator(uint256 chainId) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RD-v2"),
                keccak256("1"),
                chainId,
                address(uint160(uint256(keccak256("RD-v2.EntitlementBatch"))))
            )
        );
    }

    bytes32 internal constant ENTITLEMENT_TYPEHASH =
        keccak256("Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)");
    bytes32 internal constant BATCH_TYPEHASH = keccak256(
        "EntitlementBatch(uint16 schemaVersion,bytes32 eventId,Entitlement[] entitlements,bytes32 salt)Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)"
    );
    uint16 internal constant BATCH_SCHEMA_VERSION = 1;

    function commitment(bytes32 separator, bytes32 eventId, Entitlement[] calldata entitlements, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        bytes32[] memory hashes = new bytes32[](entitlements.length);
        for (uint256 i; i < entitlements.length; i++) {
            Entitlement calldata e = entitlements[i];
            hashes[i] = keccak256(abi.encode(ENTITLEMENT_TYPEHASH, e.entitlementId, e.beneficiary, e.amount));
        }
        bytes32 structHash = keccak256(
            abi.encode(BATCH_TYPEHASH, BATCH_SCHEMA_VERSION, eventId, keccak256(abi.encodePacked(hashes)), salt)
        );
        return keccak256(abi.encodePacked("\x19\x01", separator, structHash));
    }
}
