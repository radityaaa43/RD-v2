// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ICouponModule} from "./ICouponModule.sol";

/// @title EntitlementBatch
/// @notice The `EntitlementBatch` commitment (spec §5.9 step 5, §2.8): the EIP-712 hash of an Entitlement list sorted by
///         Entitlement id, with its `eventId`. The Fixed Coupon Module and the RD core hook recompute it from the same
///         list in their own groups, which cannot read each other (spec §5.9 trust boundary).
library EntitlementBatch {
    /// @dev The one canonical commitment domain (spec §2.8): `RD-v2`, version 1, the sandbox chain id 1337 (never the
    ///      private EVM's), `verifyingContract` fixed per commitment kind. Same as apps/backend/src/commitments.ts.
    bytes32 internal constant DOMAIN_SEPARATOR = keccak256(
        abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("RD-v2"),
            keccak256("1"),
            1337,
            address(uint160(uint256(keccak256("RD-v2.EntitlementBatch"))))
        )
    );
    bytes32 internal constant ENTITLEMENT_TYPEHASH =
        keccak256("Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)");
    bytes32 internal constant BATCH_TYPEHASH = keccak256(
        "EntitlementBatch(uint16 schemaVersion,bytes32 eventId,Entitlement[] entitlements,bytes32 salt)Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)"
    );
    uint16 internal constant BATCH_SCHEMA_VERSION = 1;

    function commitment(bytes32 eventId, ICouponModule.Entitlement[] calldata entitlements, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        bytes32[] memory hashes = new bytes32[](entitlements.length);
        for (uint256 i; i < entitlements.length; i++) {
            ICouponModule.Entitlement calldata e = entitlements[i];
            hashes[i] = keccak256(abi.encode(ENTITLEMENT_TYPEHASH, e.entitlementId, e.beneficiary, e.amount));
        }
        bytes32 structHash = keccak256(
            abi.encode(BATCH_TYPEHASH, BATCH_SCHEMA_VERSION, eventId, keccak256(abi.encodePacked(hashes)), salt)
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }
}
