// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ICouponModule} from "./ICouponModule.sol";
import {TrancheModule} from "./TrancheModule.sol";

/// @title FixedCouponModule
/// @notice The Contract Module of an SBN Series (spec §4.1): issuance by Tranche as `TrancheModule`, plus Coupon Events
///         (spec §5.9). A Coupon Event binds its `eventId`, Record Date checkpoint, approved terms reference and the
///         `EntitlementBatch` commitment, which the module recomputes from the approved Entitlement list and never takes
///         on trust. A correction is the next batch version of the same event and checkpoint; a paid Entitlement is
///         never re-registered and its payment record is never erased. Payment itself is an RD transfer under the RD
///         hook's Payment Authorization: this module only records, on BI's word, that an Entitlement was paid.
contract FixedCouponModule is TrancheModule, ICouponModule {
    string public constant VERSION = "fixed-coupon-module/1.0.0";

    /// @dev The one canonical commitment domain (spec §2.8): `RD-v2`, version 1, the configured `CHAIN_ID` (never the
    ///      private EVM's, so never `block.chainid`), `verifyingContract` fixed per commitment kind. Same as
    ///      apps/backend/src/commitments.ts. Set once at construction; storage, not `immutable`, so the deployed code
    ///      stays the artifact's and the deployment saga's code hash check holds.
    bytes32 internal domainSeparator;

    /// @param chainId_ the configured `CHAIN_ID`, the same in every Organization.
    constructor(uint256 chainId_) {
        if (chainId_ == 0) revert InvalidChainId();
        deployer = msg.sender;
        domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RD-v2"),
                keccak256("1"),
                chainId_,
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

    error InvalidChainId();
    error InvalidEntitlements();
    error InvalidCommitment();
    error StaleBatchVersion();
    error CouponEventBindingMismatch();
    error EntitlementAlreadyPaid();
    error UnknownEntitlement();

    mapping(bytes32 eventId => CouponEventRecord) internal _events;
    /// @notice The batch version that last registered an Entitlement; payable only while it is the version in force.
    mapping(bytes32 eventId => mapping(bytes32 entitlementId => uint32)) public entitlementVersion;
    mapping(bytes32 eventId => mapping(bytes32 entitlementId => bool)) public paid;

    function couponEvent(bytes32 eventId) external view returns (CouponEventRecord memory) {
        return _events[eventId];
    }

    /// @notice The `EntitlementBatch` EIP-712 hash of an Entitlement list (sorted by Entitlement id) with its `eventId`.
    function entitlementBatchCommitment(bytes32 eventId, Entitlement[] calldata entitlements, bytes32 salt)
        public
        view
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
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    /// @notice Registers batch version 1 of a Coupon Event with its binding, or a correction as the next version of the
    ///         same event, checkpoint and terms. Refuses a list not strictly sorted by Entitlement id, a commitment the
    ///         list does not produce, and any Entitlement already paid.
    function registerCouponEvent(CouponEvent calldata ev, Entitlement[] calldata entitlements) external onlyHook {
        CouponEventRecord storage recorded = _events[ev.eventId];
        if (ev.batchVersion != recorded.batchVersion + 1) revert StaleBatchVersion();
        if (
            recorded.batchVersion != 0
                && (ev.checkpoint != recorded.checkpoint || ev.termsReference != recorded.termsReference)
        ) {
            revert CouponEventBindingMismatch();
        }
        if (entitlements.length == 0) revert InvalidEntitlements();
        for (uint256 i; i < entitlements.length; i++) {
            Entitlement calldata e = entitlements[i];
            if (i > 0 && e.entitlementId <= entitlements[i - 1].entitlementId) revert InvalidEntitlements();
            if (e.beneficiary == address(0) || e.amount == 0) revert InvalidEntitlements();
            if (paid[ev.eventId][e.entitlementId]) revert EntitlementAlreadyPaid();
            entitlementVersion[ev.eventId][e.entitlementId] = ev.batchVersion;
        }
        if (entitlementBatchCommitment(ev.eventId, entitlements, ev.salt) != ev.commitment) revert InvalidCommitment();
        _events[ev.eventId] = CouponEventRecord({
            checkpoint: ev.checkpoint,
            termsReference: ev.termsReference,
            batchVersion: ev.batchVersion,
            commitment: ev.commitment
        });
    }

    /// @notice Records once that an Entitlement of the batch version in force was paid.
    function recordEntitlementPayment(bytes32 eventId, bytes32 entitlementId) external onlyHook {
        uint32 version = entitlementVersion[eventId][entitlementId];
        if (version == 0 || version != _events[eventId].batchVersion) revert UnknownEntitlement();
        if (paid[eventId][entitlementId]) revert EntitlementAlreadyPaid();
        paid[eventId][entitlementId] = true;
    }
}
