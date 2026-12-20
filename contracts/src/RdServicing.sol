// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EntitlementBatch} from "./EntitlementBatch.sol";
import {Debit, IRdPolicy, IRdServicing} from "./IRdModules.sol";
import {RdCoreHook} from "./RdCoreHook.sol";
import {HookModule} from "./HookModule.sol";

/// @title RdServicing
/// @notice The RD set aside for coupons and principal (spec §4.3, §5.9, §5.10). One funding per event, minted by the hook
///         and reserved here; one single-use authorization per beneficiary, all registered at once from the approved
///         Entitlement list, so they sum to exactly the funding. What an event pays for is a name, so a new kind of cash
///         flow needs no new RD contract.
contract RdServicing is HookModule, IRdServicing {
    error NotFunded();
    error AlreadyFunded();
    error AlreadyAuthorized();
    error InvalidEntitlements();
    error InvalidCommitment();
    error FundingMismatch();
    error PaymentNotAuthorized();
    error AuthorizationMismatch();

    /// @notice The payment authorization lifecycle (spec §5.10, reserve-consume-release). A transfer goes from AUTHORIZED to
    ///         CONSUMED at once; a lock is RESERVED in between, and RELEASED when it came back unpaid.
    enum AuthorizationStatus {
        NONE,
        AUTHORIZED,
        RESERVED,
        CONSUMED,
        RELEASED
    }

    /// @notice An event's funding. `commitment` is the `EntitlementBatch` commitment its authorizations produced; zero until
    ///         authorized.
    struct Funding {
        bytes32 kind;
        address wallet;
        uint256 amount;
        /// What is not yet paid, nor in a lock that pays it.
        uint256 reserved;
        bytes32 commitment;
    }

    struct PaymentAuthorization {
        bytes32 eventId;
        address beneficiary;
        uint256 amount;
        AuthorizationStatus status;
        /// The lock that holds the payment while `RESERVED`.
        bytes32 lockId;
    }

    /// @dev The only event: what the hook calls here is read back from `paymentAuthorization` (ADR-0020).
    event PaymentsAuthorized(bytes32 indexed eventId, bytes32 commitment);

    /// @notice The Wallet that holds the funds of issuers other than BI: it pays only under an authorization.
    address public immutable treasury;
    /// @dev The one canonical commitment domain (spec §2.8) for the configured `CHAIN_ID`, as the Series' module's.
    bytes32 internal immutable _domainSeparator;

    mapping(address wallet => uint256) public reservedOf;
    mapping(bytes32 eventId => Funding) internal _fundings;
    mapping(bytes32 entitlementId => PaymentAuthorization) internal _authorizations;
    /// @dev The opaque key a payment carries as its Noto `data`, to its Entitlement id.
    mapping(bytes32 paymentKey => bytes32 entitlementId) internal _paymentKeys;
    mapping(bytes32 lockId => bytes32 entitlementId) internal _reservations;

    RdCoreHook public immutable core;

    constructor(RdCoreHook core_, address treasury_, uint256 chainId) HookModule(core_, core_.SERVICING()) {
        core = core_;
        if (treasury_ == address(0) || core_.roleOf(treasury_) != bytes32(0) || chainId == 0) revert Unauthorized();
        treasury = treasury_;
        _domainSeparator = EntitlementBatch.domainSeparator(chainId);
    }

    function funding(bytes32 eventId) external view returns (Funding memory) {
        return _fundings[eventId];
    }

    function paymentAuthorization(bytes32 entitlementId) external view returns (PaymentAuthorization memory) {
        return _authorizations[entitlementId];
    }

    /// @notice The opaque `data` of a payment: no Entitlement id appears on the base ledger.
    function paymentKey(bytes32 entitlementId, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(entitlementId, salt));
    }

    function reserve(bytes32 eventId, bytes32 kind, address wallet, uint256 amount) external onlyHook {
        if (_fundings[eventId].amount != 0) revert AlreadyFunded();
        _fundings[eventId] = Funding(kind, wallet, amount, amount, bytes32(0));
        reservedOf[wallet] += amount;
    }

    /// @notice Registers the payments of a funded event (spec §5.9 step 7), by the servicer from approved terms. The list
    ///         must produce `commitment`, the one registered in the Series' Contract Module, and sum to the funding.
    function authorize(
        bytes32 eventId,
        bytes32 salt,
        bytes32 commitment,
        EntitlementBatch.Entitlement[] calldata entitlements
    ) external onlyRole(core.SERVICER()) {
        IRdPolicy policy = IRdPolicy(core.moduleOf(core.POLICY()));
        Funding storage f = _fundings[eventId];
        if (f.amount == 0) revert NotFunded();
        if (f.commitment != bytes32(0)) revert AlreadyAuthorized();
        if (EntitlementBatch.commitment(_domainSeparator, eventId, entitlements, salt) != commitment) {
            revert InvalidCommitment();
        }
        uint256 total;
        for (uint256 i; i < entitlements.length; i++) {
            EntitlementBatch.Entitlement calldata e = entitlements[i];
            if (i > 0 && e.entitlementId <= entitlements[i - 1].entitlementId) revert InvalidEntitlements();
            // Another key than the servicer's says which Wallets hold RD. The hook refuses a payment to a Signing Identity,
            // to its own payer or not in whole sen: refused here, before the list is final.
            if (
                !policy.registered(e.beneficiary) || e.beneficiary == f.wallet
                    || core.roleOf(e.beneficiary) != bytes32(0) || e.amount == 0 || e.amount % 100 != 0
            ) revert InvalidEntitlements();
            if (_authorizations[e.entitlementId].status != AuthorizationStatus.NONE) revert AlreadyAuthorized();
            _authorizations[e.entitlementId] =
                PaymentAuthorization(eventId, e.beneficiary, e.amount, AuthorizationStatus.AUTHORIZED, 0);
            _paymentKeys[paymentKey(e.entitlementId, salt)] = e.entitlementId;
            total += e.amount;
        }
        if (total != f.amount) revert FundingMismatch();
        f.commitment = commitment;
        emit PaymentsAuthorized(eventId, commitment);
    }

    /// @notice A payment is a debit that names an authorization of this very Wallet, by its payment key. It pays exactly the
    ///         beneficiary and the amount, once, in the transition of the Noto operation: one that fails on Besu leaves the
    ///         authorization unused (T19-A).
    function authorizePayment(Debit calldata d) external onlyHook returns (bytes32) {
        bytes32 id = d.data.length == 32 || d.data.length == 128 ? _paymentKeys[bytes32(d.data[:32])] : bytes32(0);
        if (id == bytes32(0)) {
            if (d.from == treasury) revert PaymentNotAuthorized();
            return 0;
        }
        PaymentAuthorization storage a = _authorizations[id];
        if (a.status != AuthorizationStatus.AUTHORIZED && a.status != AuthorizationStatus.RELEASED) {
            revert PaymentNotAuthorized();
        }
        Funding storage f = _fundings[a.eventId];
        if (
            d.sender != d.from || d.from != f.wallet || d.to.length != 1 || d.to[0].to != a.beneficiary
                || d.amount != a.amount
        ) revert AuthorizationMismatch();
        f.reserved -= a.amount;
        reservedOf[f.wallet] -= a.amount;
        if (d.lockId == bytes32(0)) {
            a.status = AuthorizationStatus.CONSUMED;
        } else {
            a.lockId = d.lockId;
            _reservations[d.lockId] = id;
            a.status = AuthorizationStatus.RESERVED;
        }
        return f.kind;
    }

    function settlePayment(bytes32 lockId, bool paid) external onlyHook {
        bytes32 id = _reservations[lockId];
        delete _reservations[lockId];
        PaymentAuthorization storage a = _authorizations[id];
        a.lockId = 0;
        if (!paid) {
            Funding storage f = _fundings[a.eventId];
            f.reserved += a.amount;
            reservedOf[f.wallet] += a.amount;
        }
        a.status = paid ? AuthorizationStatus.CONSUMED : AuthorizationStatus.RELEASED;
    }
}
