// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {DfabiCoreHook} from "./DfabiCoreHook.sol";
import {EntitlementBatch} from "./EntitlementBatch.sol";
import {HookModule} from "./HookModule.sol";
import {
    AVAILABLE,
    BLOCKED,
    HOLD_TO_MATURITY,
    ISeriesModule,
    LOCK_DVP,
    LOCK_FOP,
    Payoff,
    RESTRICTED
} from "./ISeriesModule.sol";

/// @title CashflowModule
/// @notice The rules of every kind of security (spec §4.1): how much each Tranche may issue, what a Series pays and when its
///         holders are redeemed. It knows no product and no rate. A product is the cash-flow events BI registers: none but
///         the redemption for a discount security, interest of any amount for a fixed, stepped, floating or indexed one, and
///         changes of the principal factor for one that amortises, capitalises interest or is written down.
/// @dev Every event binds the `EntitlementBatch` commitment, which this contract recomputes from the list and never takes on
///      trust. What a Wallet was paid is never erased, and a correction never lists it again.
contract CashflowModule is HookModule, ISeriesModule {
    using EntitlementBatch for bytes32;

    string public constant VERSION = "cashflow-module/1.0.0";

    /// @notice What an event does. `EARLY_REDEMPTION` is a call or a put, on a date of its own.
    enum Kind {
        NONE,
        INTEREST,
        PRINCIPAL,
        CAPITALISATION,
        WRITE_DOWN,
        REDEMPTION,
        EARLY_REDEMPTION
    }

    error InvalidTreasury();
    error InvalidChainId();
    error InvalidTranche();
    error CapExceeded();
    error UnknownPurpose();
    error WalletSuspended(address wallet);
    error InvalidPayee();
    error InvalidMovement();
    error ForbiddenContainers();
    error StatusForbids();
    error NotProposed();
    error StaleBatchVersion();
    error EventBindingMismatch();
    error InvalidEntitlements();
    error InvalidHoldings();
    error InvalidCommitment();
    error InvalidFactor();
    error InvalidAmount();
    error InvalidDate();
    error UnknownEntitlement();
    error EntitlementAlreadyPaid();

    struct Tranche {
        uint256 cap;
        /// Issued, or about to be: a mint-lock takes its room at once.
        uint256 used;
        uint256 issued;
    }

    /// @notice One cash-flow event, as one batch version registers it.
    struct CashflowEvent {
        bytes32 eventId;
        Kind kind;
        uint32 batchVersion;
        /// The Record Date checkpoint: a Besu block number.
        uint64 checkpoint;
        /// For an early redemption, the Besu time it runs from; zero for any other.
        uint64 due;
        /// The approved terms in force, and any reference rate fixed under them.
        bytes32 termsReference;
        /// The principal factor once the event is registered, in units of `ONE`.
        uint256 factorAfter;
        /// For a redemption, the price of one unit of outstanding principal, in units of `ONE`; zero for any other.
        uint256 price;
        /// The approved `EntitlementBatch` commitment, and its salt.
        bytes32 commitment;
        bytes32 salt;
    }

    /// @notice For a redemption, the holding each Entitlement of the list ends, at the same position.
    struct Holding {
        address holder;
        uint256 nominal;
    }

    struct EventRecord {
        CashflowEvent terms;
        uint256 factorBefore;
        /// The supply at registration: what a change of the factor is measured on.
        uint256 supply;
        uint256 paid;
    }

    struct EntitlementRecord {
        address beneficiary;
        uint256 amount;
        /// Payable only while this is the batch version in force.
        uint32 batchVersion;
        bool paid;
    }

    struct Redemption {
        bytes32 entitlementId;
        uint256 nominal;
    }

    event TrancheApproved(bytes32 indexed trancheReference, uint256 cap, bytes32 instructionCommitment);
    event PayeeSet(address indexed holder, address indexed rdWallet, bytes32 instructionCommitment);
    event SuspensionSet(address indexed wallet, bool suspended, bytes32 instructionCommitment);
    event EventProposed(bytes32 indexed eventId, bytes32 proposal, bytes32 instructionCommitment);
    event EventRegistered(
        bytes32 indexed eventId, Kind kind, uint32 batchVersion, bytes32 commitment, bytes32 instructionCommitment
    );
    event EntitlementPaymentRecorded(bytes32 indexed eventId, bytes32 indexed entitlementId);

    uint256 public constant ONE = 1e18;
    /// @dev One rupiah at ledger scale 4: the most that rounding may change a holder's amount.
    uint256 internal constant RUPIAH = 10_000;

    DfabiCoreHook public immutable core;
    address public immutable treasury;
    bytes32 internal immutable _domainSeparator;

    /// @notice The part of the nominal still owed. Instalments and write-downs lower it, capitalised interest raises it.
    ///         It never reaches zero here: what is left is redeemed, so that no unit stays behind.
    uint256 public factor = ONE;
    /// @notice The RD Wallet that is paid what a holder is owed. The servicer lists payments, and has no say in this.
    mapping(address holder => address rdWallet) public payeeOf;
    /// @dev For how many holders an RD Wallet is the payee.
    mapping(address rdWallet => uint256) internal _payees;
    /// @notice Starts nothing new with its units, but receives units and is paid. The hook's freeze stops both.
    mapping(address wallet => bool) public suspended;
    mapping(bytes32 trancheReference => Tranche) internal _tranches;
    mapping(bytes32 eventId => EventRecord) internal _events;
    mapping(bytes32 eventId => mapping(bytes32 entitlementId => EntitlementRecord)) internal _entitlements;
    mapping(bytes32 eventId => mapping(address holder => Redemption)) internal _redemptions;
    /// @notice What the servicer proposed and the approver has not confirmed yet.
    mapping(bytes32 eventId => bytes32) public proposals;

    /// @param chainId the configured `CHAIN_ID`, the same in every Organization, never the private EVM's.
    constructor(DfabiCoreHook core_, address treasury_, uint256 chainId) HookModule(core_, core_.MODULE()) {
        if (treasury_ == address(0) || core_.roleOf(treasury_) != bytes32(0)) revert InvalidTreasury();
        if (chainId == 0) revert InvalidChainId();
        core = core_;
        treasury = treasury_;
        _domainSeparator = EntitlementBatch.domainSeparator(chainId);
    }

    // ---- Views ----

    function tranche(bytes32 trancheReference) external view returns (Tranche memory) {
        return _tranches[trancheReference];
    }

    function eventOf(bytes32 eventId) external view returns (EventRecord memory) {
        return _events[eventId];
    }

    function entitlementOf(bytes32 eventId, bytes32 entitlementId) external view returns (EntitlementRecord memory) {
        return _entitlements[eventId][entitlementId];
    }

    function redemptionOf(bytes32 eventId, address holder) external view returns (Redemption memory) {
        return _redemptions[eventId][holder];
    }

    // ---- Issuance ----

    /// @notice Approves a Tranche with its cap, once. A further Tranche reopens the Series.
    function approveTranche(bytes32 trancheReference, uint256 cap, bytes32 instructionCommitment)
        external
        onlyRole(hook.POLICY_ADMIN())
    {
        if (trancheReference == bytes32(0) || cap == 0 || cap % core.denomination() != 0) {
            revert InvalidTranche();
        }
        if (_tranches[trancheReference].cap != 0) revert InvalidTranche();
        _tranches[trancheReference].cap = cap;
        emit TrancheApproved(trancheReference, cap, instructionCommitment);
    }

    function reserveIssue(bytes32 trancheReference, uint256 amount) external onlyHook {
        Tranche storage t = _tranches[trancheReference];
        if (t.cap == 0) revert InvalidTranche();
        if (amount > t.cap - t.used) revert CapExceeded();
        t.used += amount;
    }

    function settleIssue(bytes32 trancheReference, uint256 amount, bool issued) external onlyHook {
        Tranche storage t = _tranches[trancheReference];
        if (issued) t.issued += amount;
        else t.used -= amount;
    }

    // ---- Holders ----

    /// @notice Says which RD Wallet belongs to a holder; the zero address takes it away. A list already registered stays.
    function setPayee(address holder, address rdWallet, bytes32 instructionCommitment)
        external
        onlyRole(hook.POLICY_ADMIN())
    {
        if (holder == address(0) || rdWallet == treasury || core.roleOf(rdWallet) != bytes32(0)) {
            revert InvalidPayee();
        }
        address before = payeeOf[holder];
        if (before != address(0)) _payees[before]--;
        if (rdWallet != address(0)) _payees[rdWallet]++;
        payeeOf[holder] = rdWallet;
        emit PayeeSet(holder, rdWallet, instructionCommitment);
    }

    function setSuspended(address wallet, bool suspended_, bytes32 instructionCommitment)
        external
        onlyRole(hook.POLICY_ADMIN())
    {
        suspended[wallet] = suspended_;
        emit SuspensionSet(wallet, suspended_, instructionCommitment);
    }

    // ---- Movements ----

    /// @notice Delivery versus payment and free of payment, to one recipient. A lock for anything else, such as collateral,
    ///         comes with a later module.
    function checkMovement(
        bytes32 purpose,
        address from,
        uint256,
        INotoHooks.UnlockRecipient[] calldata recipients,
        bytes calldata
    ) external view {
        if (purpose != LOCK_DVP && purpose != LOCK_FOP) {
            revert UnknownPurpose();
        }
        if (suspended[from]) revert WalletSuspended(from);
        if (recipients.length != 1) revert InvalidMovement();
    }

    /// @notice BI sets units aside and lets them go: for itself, or, held to maturity, as the bank asked.
    function checkContainers(bytes32 from, bytes32 to) external pure {
        if (from != AVAILABLE) (from, to) = (to, from);
        if (from != AVAILABLE || (to != BLOCKED && to != RESTRICTED && to != HOLD_TO_MATURITY)) {
            revert ForbiddenContainers();
        }
    }

    // ---- Cash-flow events ----

    /// @notice Registers a cash-flow event, or corrects one with the next batch version: a correction keeps everything but
    ///         the list, and lists only what is not paid yet. A write-down, an early redemption and a redemption that is not
    ///         at par take from the holders or may, so they need two keys: the servicer's call only proposes them, and they
    ///         count once the approver makes the same call.
    function registerEvent(
        CashflowEvent calldata ev,
        EntitlementBatch.Entitlement[] calldata entitlements,
        Holding[] calldata holdings,
        bytes32 instructionCommitment
    ) external {
        AssetRegistry.Status status = core.status();
        if (
            status == AssetRegistry.Status.DEPLOYED || status == AssetRegistry.Status.RETIRED
                || status == AssetRegistry.Status.COMPROMISED
        ) revert StatusForbids();
        if (
            ev.kind == Kind.WRITE_DOWN || ev.kind == Kind.EARLY_REDEMPTION
                || (ev.kind == Kind.REDEMPTION && ev.price != ONE)
        ) {
            bytes32 proposal = keccak256(abi.encode(ev, entitlements, holdings));
            if (msg.sender != core.keyOf(core.APPROVER())) {
                _onlyRole(core.SERVICER());
                proposals[ev.eventId] = proposal;
                emit EventProposed(ev.eventId, proposal, instructionCommitment);
                return;
            }
            _onlyRole(core.APPROVER());
            if (proposals[ev.eventId] != proposal) revert NotProposed();
            delete proposals[ev.eventId];
        } else {
            _onlyRole(core.SERVICER());
        }
        _open(ev);
        if (ev.kind == Kind.CAPITALISATION || ev.kind == Kind.WRITE_DOWN) {
            // Nobody is paid, so there is nothing to list and nothing to correct.
            if (ev.batchVersion != 1) revert StaleBatchVersion();
            if (entitlements.length != 0 || holdings.length != 0) revert InvalidEntitlements();
        } else {
            _list(ev, entitlements);
            if (ev.kind == Kind.REDEMPTION || ev.kind == Kind.EARLY_REDEMPTION) {
                _redeemable(ev, entitlements, holdings);
            } else if (holdings.length != 0) {
                revert InvalidHoldings();
            }
        }
        emit EventRegistered(ev.eventId, ev.kind, ev.batchVersion, ev.commitment, instructionCommitment);
    }

    /// @dev The event's terms and what it does to the principal factor, once.
    function _open(CashflowEvent calldata ev) internal {
        EventRecord storage r = _events[ev.eventId];
        if (ev.eventId == bytes32(0) || ev.batchVersion != r.terms.batchVersion + 1) revert StaleBatchVersion();
        if (ev.batchVersion == 1) {
            uint256 before = factor;
            if (ev.kind == Kind.NONE) revert InvalidFactor();
            if (ev.kind == Kind.CAPITALISATION) {
                if (ev.factorAfter <= before) revert InvalidFactor();
            } else if (ev.kind == Kind.PRINCIPAL || ev.kind == Kind.WRITE_DOWN) {
                if (ev.factorAfter >= before || ev.factorAfter == 0) revert InvalidFactor();
            } else if (ev.factorAfter != before) {
                revert InvalidFactor();
            }
            if ((ev.due != 0) != (ev.kind == Kind.EARLY_REDEMPTION)) revert InvalidDate();
            r.factorBefore = before;
            r.supply = core.totalSupply();
            factor = ev.factorAfter;
        } else if (_binding(ev) != _binding(r.terms)) {
            revert EventBindingMismatch();
        }
        r.terms = ev;
    }

    /// @dev What a correction keeps.
    function _binding(CashflowEvent memory ev) internal pure returns (bytes32) {
        return keccak256(abi.encode(ev.kind, ev.checkpoint, ev.due, ev.termsReference, ev.factorAfter, ev.price));
    }

    /// @dev Records who is paid what. Strictly sorted by Entitlement id, so none is there twice. The instalments of an
    ///      amortising Series add up to what the factor lost.
    function _list(CashflowEvent calldata ev, EntitlementBatch.Entitlement[] calldata entitlements) internal {
        if (entitlements.length == 0) revert InvalidEntitlements();
        uint256 total;
        for (uint256 i; i < entitlements.length; i++) {
            EntitlementBatch.Entitlement calldata e = entitlements[i];
            if (i > 0 && e.entitlementId <= entitlements[i - 1].entitlementId) revert InvalidEntitlements();
            if (_payees[e.beneficiary] == 0 || e.amount == 0) revert InvalidEntitlements();
            if (_entitlements[ev.eventId][e.entitlementId].paid) revert EntitlementAlreadyPaid();
            _entitlements[ev.eventId][e.entitlementId] =
                EntitlementRecord(e.beneficiary, e.amount, ev.batchVersion, false);
            total += e.amount;
        }
        if (_domainSeparator.commitment(ev.eventId, entitlements, ev.salt) != ev.commitment) {
            revert InvalidCommitment();
        }
        if (ev.kind == Kind.PRINCIPAL) {
            EventRecord storage r = _events[ev.eventId];
            uint256 owed = r.supply * (r.factorBefore - ev.factorAfter) / ONE;
            _near(total + r.paid, owed, entitlements.length * RUPIAH);
        }
    }

    /// @dev Who is redeemed for how much: each holder once, for its outstanding principal at the event's price, paid to
    ///      its own RD Wallet. At maturity trading is closed. The list need not hold every unit: one stuck in a bank's lock
    ///      must not hold up the other banks, so it waits for an event of its own. The hook sets the units aside.
    function _redeemable(
        CashflowEvent calldata ev,
        EntitlementBatch.Entitlement[] calldata entitlements,
        Holding[] calldata holdings
    ) internal {
        if (holdings.length != entitlements.length) {
            revert InvalidHoldings();
        }
        bool maturity = ev.kind == Kind.REDEMPTION;
        if (maturity && core.status() == AssetRegistry.Status.ACTIVE) revert StatusForbids();
        for (uint256 i; i < holdings.length; i++) {
            (address holder, uint256 nominal) = (holdings[i].holder, holdings[i].nominal);
            Redemption storage r = _redemptions[ev.eventId][holder];
            if (nominal == 0 || nominal % core.denomination() != 0) revert InvalidHoldings();
            if (entitlements[i].beneficiary != payeeOf[holder]) revert InvalidPayee();
            if (ev.batchVersion == 1) {
                if (r.nominal != 0) revert InvalidHoldings();
                _setAside(holder, nominal, maturity);
                r.nominal = nominal;
            } else if (r.nominal != nominal || _entitlements[ev.eventId][r.entitlementId].paid) {
                revert InvalidHoldings();
            }
            r.entitlementId = entitlements[i].entitlementId;
            _near(entitlements[i].amount, nominal * ev.factorAfter / ONE * ev.price / ONE, RUPIAH);
        }
    }

    /// @dev From what is available and, once the Series ends, from wherever the units are, but for those in an open lock.
    function _setAside(address holder, uint256 nominal, bool everywhere) internal {
        bytes32[4] memory containers = [AVAILABLE, HOLD_TO_MATURITY, RESTRICTED, BLOCKED];
        for (uint256 i; i < (everywhere ? 4 : 1) && nominal != 0; i++) {
            uint256 held = i == 0 ? core.balanceOf(holder) : core.containerOf(holder, containers[i]);
            uint256 part = held < nominal ? held : nominal;
            if (part != 0) core.setAside(holder, containers[i], part);
            nominal -= part;
        }
        if (nominal != 0) revert InvalidHoldings();
    }

    function _near(uint256 amount, uint256 owed, uint256 slack) internal pure {
        if (amount > owed + slack || amount + slack < owed) revert InvalidAmount();
    }

    /// @notice Records once that an Entitlement of the batch version in force was paid in RD. One that ends a holding is
    ///         recorded by the burn itself. A payment that settled stays recordable on a `COMPROMISED` Series.
    function recordEntitlementPayment(bytes32 eventId, bytes32 entitlementId) external onlyRole(core.SERVICER()) {
        Kind kind = _events[eventId].terms.kind;
        if (kind == Kind.REDEMPTION || kind == Kind.EARLY_REDEMPTION) revert UnknownEntitlement();
        if (core.status() == AssetRegistry.Status.RETIRED) revert StatusForbids();
        _pay(eventId, entitlementId);
        emit EntitlementPaymentRecorded(eventId, entitlementId);
    }

    function redeem(bytes32 eventId, address holder, uint256 nominal) external onlyHook returns (Payoff memory) {
        Redemption storage r = _redemptions[eventId][holder];
        if (nominal == 0 || r.nominal != nominal) revert InvalidHoldings();
        EntitlementRecord storage e = _pay(eventId, r.entitlementId);
        return Payoff(r.entitlementId, e.beneficiary, e.amount, _events[eventId].terms.due);
    }

    function _pay(bytes32 eventId, bytes32 entitlementId) internal returns (EntitlementRecord storage e) {
        EventRecord storage r = _events[eventId];
        e = _entitlements[eventId][entitlementId];
        if (e.paid) revert EntitlementAlreadyPaid();
        if (e.batchVersion == 0 || e.batchVersion != r.terms.batchVersion) revert UnknownEntitlement();
        e.paid = true;
        r.paid += e.amount;
    }
}
