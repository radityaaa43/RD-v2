// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title ICouponModule
/// @notice What the DFABI core hook asks of a coupon-bearing Contract Module (the Fixed Coupon Module, spec §4.1): Coupon
///         Event registration with its checkpoint binding and `EntitlementBatch` commitment (spec §5.9 step 5), and the
///         record of each Entitlement paid. Every mutator answers only the bound hook.
interface ICouponModule {
    /// @notice One Entitlement of a Coupon Event: the beneficiary's RD Settlement Wallet and the amount in raw RD units.
    struct Entitlement {
        bytes32 entitlementId;
        address beneficiary;
        uint256 amount;
    }

    /// @notice A Coupon Event's binding as one batch version registers it.
    struct CouponEvent {
        bytes32 eventId;
        /// The Record Date checkpoint: a Besu block number.
        uint64 checkpoint;
        /// The approved terms in force: keccak256 of the Terms Manifest CID.
        bytes32 termsReference;
        uint32 batchVersion;
        /// The approved `EntitlementBatch` commitment; the module recomputes it from the Entitlement list.
        bytes32 commitment;
        bytes32 salt;
    }

    /// @notice What the module holds for a Coupon Event: its fixed binding and the batch version in force.
    struct CouponEventRecord {
        uint64 checkpoint;
        bytes32 termsReference;
        uint32 batchVersion;
        bytes32 commitment;
    }

    function registerCouponEvent(CouponEvent calldata ev, Entitlement[] calldata entitlements) external;
    function recordEntitlementPayment(bytes32 eventId, bytes32 entitlementId) external;
}
