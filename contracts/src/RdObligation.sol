// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPenteExternalCall} from "paladin/domains/interfaces/IPenteExternalCall.sol";
import {Debit, DebitApproval, IRdObligation} from "./IRdModules.sol";
import {AWARD_PAYMENT, DVP_CASH, TRANSFER} from "./RdKinds.sol";
import {IHookModule} from "./CoreHook.sol";
import {INotoHooks} from "paladin/domains/interfaces/INotoHooks.sol";
import {MandateGuard} from "./MandateGuard.sol";
import {RdCoreHook} from "./RdCoreHook.sol";
import {HookModule} from "./HookModule.sol";
import {IAcceptances, RdPolicy} from "./RdPolicy.sol";
import {TransferLocks} from "./TransferLocks.sol";

/// @title RdObligation
/// @notice What a bank agreed BI may debit and in which order, and what it agreed to receive. The bank signs every term with
///         its RD Wallet's key; BI's operator only starts the payment: it chooses neither the amount, nor the payee, nor
///         which entry goes first, and it ends no entry whose period still runs.
/// @dev Pente has no clock and a module can be replaced, so periods and single use are checked on Besu by `MandateGuard`, in
///      the transaction of the private transition. `reached` is the latest time Besu confirmed: before it nothing that
///      ended counts any more. The signatures name the RD token, not this contract, so a later module honours them.
///      ponytail: one transfer per entry, and the order is found by reading all of a payer's entries. Netting and interbank
///      lending come with a later module, under the same interface.
contract RdObligation is HookModule, IRdObligation, IAcceptances {
    error UnknownPurpose();
    error InvalidTerms();
    error InvalidSignature();
    error AlreadySubmitted();
    error NotWaiting();
    error NotNext();
    error NotAsAgreed();
    error NotEnded();
    error NotAccepted();
    error OutsideTransferLimit();
    error OpenEntries(address payer);

    enum State {
        NONE,
        WAITING,
        SETTLED,
        CANCELLED,
        REJECTED
    }

    /// @notice What the payer signs. Among waiting entries, urgent ones go first, then the lower `priority`, then the
    ///         earlier one. The two times are Besu seconds.
    struct Terms {
        bytes32 kind;
        bool urgent;
        uint8 priority;
        address payer;
        address payee;
        uint256 amount;
        uint64 notBefore;
        uint64 expiry;
        bytes4 purposeCode;
        bytes32 contractRef;
        bytes32 nonce;
    }

    /// @dev `terms` holds the order as last changed; the id stays the one of the terms first signed. Every version of this
    ///      module answers `obligation` with this very layout.
    struct Obligation {
        Terms terms;
        State state;
        uint64 sequence;
    }

    /// @notice What a payee signs before RD is locked for it. Until `deadline` the lock counts towards what it may hold.
    struct Acceptance {
        address payer;
        address payee;
        uint256 amount;
        uint64 deadline;
        bytes32 nonce;
    }

    /// @notice An acceptance and the lock made under it.
    struct Accepted {
        Acceptance terms;
        bytes32 lockId;
        bool withdrawn;
    }

    /// @dev Not for a debit, which the hook runs: read `obligation` back (ADR-0020).
    event ObligationChanged(bytes32 indexed id, State state, bytes32 instructionCommitment);
    event AcceptanceWithdrawn(bytes32 indexed acceptance);

    bytes32 internal constant TERMS_TYPEHASH = keccak256(
        "RdDebit(bytes32 kind,bool urgent,uint8 priority,address payer,address payee,uint256 amount,uint64 notBefore,uint64 expiry,bytes4 purposeCode,bytes32 contractRef,bytes32 nonce)"
    );
    bytes32 internal constant CANCEL_TYPEHASH = keccak256("RdDebitCancellation(bytes32 id)");
    bytes32 internal constant ORDER_TYPEHASH =
        keccak256("RdDebitOrder(bytes32 id,bool urgent,uint8 priority,uint256 number)");
    bytes32 internal constant ACCEPTANCE_TYPEHASH =
        keccak256("RdAcceptance(address payer,address payee,uint256 amount,uint64 deadline,bytes32 nonce)");
    bytes32 internal constant WITHDRAWAL_TYPEHASH = keccak256("RdAcceptanceWithdrawal(bytes32 acceptance)");
    /// @dev Behind every urgent entry, whose rank is its priority.
    uint256 internal constant NOT_URGENT = 256;
    uint256 internal constant LAST = NOT_URGENT + type(uint8).max;

    uint256 public immutable chainId;
    /// @notice The module this one took over from. Its ended entries and its acceptances are still read there.
    address public previous;
    /// @notice The latest time Besu confirmed to have passed.
    uint64 public reached;
    uint64 internal _sequence;
    uint256 internal _proofs;
    mapping(bytes32 id => Obligation) internal _obligations;
    /// @notice How often the payer changed an entry's order: each signature counts once.
    mapping(bytes32 id => uint256) public orderChanges;
    mapping(address payer => bytes32[]) internal _waiting;
    /// @dev By the digest the payee signed: it knows that one, whatever its payer tells it of the lock.
    mapping(bytes32 acceptance => Accepted) internal _accepted;
    mapping(bytes32 acceptance => bool) internal _withdrawn;
    mapping(address payee => bytes32[]) internal _withdrawnFor;
    mapping(address payer => bytes32[]) internal _withdrawnBy;

    RdCoreHook public immutable core;

    constructor(RdCoreHook core_, uint256 chainId_) HookModule(core_, core_.OBLIGATION()) {
        core = core_;
        if (chainId_ == 0) revert InvalidTerms();
        chainId = chainId_;
    }

    // ---- Taking over ----

    /// @notice Takes every waiting entry over, in its place in the queue. The payers are the Wallets the policy lists, so a
    ///         policy module that lists them goes first. The first obligation module cannot list its entries: it is replaced
    ///         only while none waits.
    function takeOver(address previous_) external override(HookModule, IHookModule) onlyHook {
        if (previous_ == address(0)) return;
        previous = previous_;
        address[] memory payers = _policy().wallets();
        if (!_knowsAcceptances(previous_)) {
            for (uint256 i; i < payers.length; i++) {
                if (IFirstObligation(previous_).next(payers[i]) != bytes32(0)) revert OpenEntries(payers[i]);
            }
            return;
        }
        RdObligation old = RdObligation(previous_);
        (reached, _sequence) = (old.reached(), old.lastSequence());
        for (uint256 i; i < payers.length; i++) {
            bytes32[] memory ids = old.waitingOf(payers[i]);
            for (uint256 j; j < ids.length; j++) {
                _obligations[ids[j]] = old.obligation(ids[j]);
                orderChanges[ids[j]] = old.orderChanges(ids[j]);
            }
            _waiting[payers[i]] = ids;
        }
    }

    function lastSequence() external view returns (uint64) {
        return _sequence;
    }

    function knowsAcceptances() external pure returns (bool) {
        return true;
    }

    function _knowsAcceptances(address module) internal view returns (bool) {
        if (module == address(0)) return false;
        try IAcceptances(module).knowsAcceptances() returns (bool known) {
            return known;
        } catch {
            return false;
        }
    }

    // ---- Views ----

    /// @notice An entry, also one that ended under an earlier module.
    function obligation(bytes32 id) public view returns (Obligation memory o) {
        o = _obligations[id];
        if (o.state == State.NONE && previous != address(0)) o = RdObligation(previous).obligation(id);
    }

    function waitingOf(address payer) external view returns (bytes32[] memory) {
        return _waiting[payer];
    }

    /// @notice The payer's next entry at `time`, or zero: one that has not started, that ended or whose payee may not
    ///         receive it now waits for no turn.
    function next(address payer, uint64 time) external view returns (bytes32 first) {
        bytes32[] storage waiting = _waiting[payer];
        for (uint256 i; i < waiting.length; i++) {
            Obligation storage o = _obligations[waiting[i]];
            if (time < o.terms.notBefore || time >= o.terms.expiry || !payeeTakes(waiting[i])) continue;
            if (first == bytes32(0) || _before(o, _rank(_obligations[first].terms), _obligations[first].sequence)) {
                first = waiting[i];
            }
        }
    }

    /// @notice Whether policy lets the payee receive this entry as things stand. One it does not keeps its place and holds
    ///         nobody else up: what one bank may hold is no reason to stop the payments to another. That the payer is short
    ///         of RD does hold them up.
    function payeeTakes(bytes32 id) public view returns (bool) {
        Terms memory t = _obligations[id].terms;
        RdPolicy policy = _policy();
        if (policy.frozen(t.payee) || !policy.eligible(t.payee)) return false;
        uint256 max = policy.limitOf(t.payee, RdPolicy.LimitType.HOLDING).max;
        if (max == 0 || _ofBi(policy, t)) return true;
        return core.holdingOf(t.payee) + core.incomingOf(t.payee) + t.amount - withdrawnOf(t.payee) <= max;
    }

    /// @dev A transfer with a Wallet of BI answers to no limit.
    function _ofBi(RdPolicy policy, Terms memory t) internal view returns (bool) {
        return policy.biWallet(t.payer) || policy.biWallet(t.payee);
    }

    function _policy() internal view returns (RdPolicy) {
        return RdPolicy(core.moduleOf(core.POLICY()));
    }

    /// @notice The EIP-712 digest the payer signs, which is also the entry's id.
    function idOf(Terms calldata t) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(TERMS_TYPEHASH, t)));
    }

    function cancellationDigest(bytes32 id) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(CANCEL_TYPEHASH, id)));
    }

    /// @param number the entry's `orderChanges` plus one
    function orderDigest(bytes32 id, bool urgent, uint8 priority, uint256 number) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(ORDER_TYPEHASH, id, urgent, priority, number)));
    }

    function acceptanceDigest(Acceptance memory a) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(ACCEPTANCE_TYPEHASH, a)));
    }

    function withdrawalDigest(bytes32 acceptance) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(WITHDRAWAL_TYPEHASH, acceptance)));
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("RD-v2"),
                keccak256("1"),
                chainId,
                core.noto()
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    // ---- The queue ----

    /// @notice Queues a debit the payer signed. BI's backend relays it.
    function submit(Terms calldata t, bytes calldata signature)
        external
        onlyRole(core.OPERATOR())
        returns (bytes32 id)
    {
        if (t.kind != TRANSFER) revert UnknownPurpose();
        RdPolicy policy = _policy();
        if (
            t.amount == 0 || t.payer == t.payee || t.notBefore >= t.expiry || !policy.registered(t.payer)
                || !policy.registered(t.payee)
        ) revert InvalidTerms();
        id = idOf(t);
        _requireSigner(id, signature, t.payer);
        if (obligation(id).state != State.NONE) revert AlreadySubmitted();
        // One outside the limit could never be paid, and would hold up the rest until it ended.
        if (!_ofBi(policy, t)) {
            RdPolicy.Limit memory limit = policy.limitOf(t.payer, RdPolicy.LimitType.TRANSFER);
            if (t.amount < limit.min || (limit.max != 0 && t.amount > limit.max)) revert OutsideTransferLimit();
        }
        _obligations[id] = Obligation(t, State.WAITING, ++_sequence);
        _waiting[t.payer].push(id);
        emit ObligationChanged(id, State.WAITING, 0);
    }

    /// @notice Gives a waiting entry another priority, or makes it urgent, with the payer's signature. It keeps its time of
    ///         entry, and an urgent one stays urgent.
    function reorder(bytes32 id, bool urgent, uint8 priority, bytes calldata signature, bytes32 instructionCommitment)
        external
        onlyRole(core.OPERATOR())
    {
        Obligation storage o = _obligations[id];
        if (o.state != State.WAITING) revert NotWaiting();
        if (o.terms.urgent && !urgent) revert InvalidTerms();
        _requireSigner(orderDigest(id, urgent, priority, ++orderChanges[id]), signature, o.terms.payer);
        (o.terms.urgent, o.terms.priority) = (urgent, priority);
        emit ObligationChanged(id, State.WAITING, instructionCommitment);
    }

    /// @notice Withdraws a waiting debit, with the payer's signature.
    function cancel(bytes32 id, bytes calldata signature, bytes32 instructionCommitment)
        external
        onlyRole(core.OPERATOR())
    {
        _requireSigner(cancellationDigest(id), signature, _obligations[id].terms.payer);
        _end(id, State.CANCELLED);
        emit ObligationChanged(id, State.CANCELLED, instructionCommitment);
    }

    /// @notice Rejects entries whose period ended by `time`, which Besu confirms. A bank lets a transfer expire as the day
    ///         ends, so this is also the end of the day; BI ends no entry before.
    function reject(uint64 time, bytes32[] calldata ids, bytes32 instructionCommitment)
        external
        onlyRole(core.OPERATOR())
    {
        _reach(time);
        for (uint256 i; i < ids.length; i++) {
            if (_obligations[ids[i]].terms.expiry > reached) revert NotEnded();
            _end(ids[i], State.REJECTED);
            emit ObligationChanged(ids[i], State.REJECTED, instructionCommitment);
        }
    }

    /// @notice Tells this module that `time` has passed, which Besu confirms: entries that ended by then hold nothing up.
    function advance(uint64 time) external onlyRole(core.OPERATOR()) {
        _reach(time);
    }

    function _reach(uint64 time) internal {
        if (time <= reached) return;
        reached = time;
        _onMandateGuard(abi.encodeCall(MandateGuard.requireReached, (time)));
    }

    /// @dev Reverts on Besu unless `time` is still to come.
    function _requireAhead(uint64 time) internal {
        _onMandateGuard(
            abi.encodeCall(MandateGuard.consume, (keccak256(abi.encode(address(this), ++_proofs)), 0, time))
        );
    }

    function _onMandateGuard(bytes memory encodedCall) internal {
        emit IPenteExternalCall.PenteExternalCall(core.mandateGuard(), encodedCall);
    }

    /// @dev Reverts while another entry of `payer` goes first. One that ended holds nothing up, nor does one whose payee may
    ///      not receive it, nor one that has not started: Besu confirms that, so leaving one out needs no trust in who
    ///      started the payment.
    function _requireFirst(address payer, bytes32 id, uint256 rank, uint64 sequence) internal {
        bytes32[] storage waiting = _waiting[payer];
        for (uint256 i; i < waiting.length; i++) {
            Obligation storage o = _obligations[waiting[i]];
            if (waiting[i] == id || !_before(o, rank, sequence) || o.terms.expiry <= reached) continue;
            if (!payeeTakes(waiting[i])) continue;
            if (o.terms.notBefore <= reached) revert NotNext();
            _requireAhead(o.terms.notBefore);
        }
    }

    function _rank(Terms memory t) internal pure returns (uint256) {
        return t.urgent ? t.priority : NOT_URGENT + t.priority;
    }

    function _before(Obligation storage o, uint256 rank, uint64 sequence) internal view returns (bool) {
        uint256 own = _rank(o.terms);
        return own == rank ? o.sequence < sequence : own < rank;
    }

    /// @notice A Wallet pays itself, or locks its RD for a DvP its payee accepted. BI pays the payer's next entry, named in
    ///         `data`, exactly as signed. BI burns nobody's RD here: no such purpose is agreed.
    function authorizeDebit(Debit calldata d) external onlyHook returns (DebitApproval memory a) {
        if (d.sender == d.from) {
            a.kind = d.lockId == bytes32(0) ? _transfer(d) : _lock(d);
            return a;
        }
        if (d.to.length == 0) revert UnknownPurpose();
        bytes32 id = abi.decode(d.data, (bytes32));
        Obligation storage o = _obligations[id];
        if (o.state != State.WAITING || o.terms.payer != d.from) revert NotWaiting();
        Terms memory t = o.terms;
        _requireFirst(d.from, id, _rank(t), o.sequence);
        if (d.to.length != 1 || d.to[0].to != t.payee || d.amount != t.amount) revert NotAsAgreed();
        _end(id, State.SETTLED);
        return DebitApproval(t.kind, id, t.notBefore, t.expiry);
    }

    /// @dev A bank pays by itself only what goes before all it has waiting. Two words of `data` are the commitment and the
    ///      rank of the transfer, as of an entry; without a rank it goes last.
    function _transfer(Debit calldata d) internal returns (bytes32) {
        uint256 rank = LAST;
        if (d.data.length == 64) (, rank) = abi.decode(d.data, (bytes32, uint256));
        _requireFirst(d.from, 0, rank, type(uint64).max);
        return TRANSFER;
    }

    // ---- Acceptance ----

    /// @dev RD on its way counts towards what the payee may hold, so nobody locks RD for a bank that did not agree. Five
    ///      words of `data` are the acceptance's deadline and nonce and the payee's signature (r, s, v). Besu checks that it
    ///      is used once, before its deadline.
    function _lock(Debit calldata d) internal returns (bytes32) {
        if (d.data.length == 128 && bytes32(d.data[:32]) == AWARD_PAYMENT) {
            // An Award is paid to BI. To any other payee this would be a lock it never agreed to.
            for (uint256 i; i < d.to.length; i++) {
                if (!_policy().biWallet(d.to[i].to)) revert NotAccepted();
            }
            return AWARD_PAYMENT;
        }
        if (d.data.length == 0) revert NotAccepted();
        if (d.data.length != 160 || d.to.length != 1) revert UnknownPurpose();
        (uint64 deadline, bytes32 nonce, bytes32 r, bytes32 s, uint8 v) =
            abi.decode(d.data, (uint64, bytes32, bytes32, bytes32, uint8));
        Acceptance memory terms = Acceptance(d.from, d.to[0].to, d.amount, deadline, nonce);
        bytes32 digest = acceptanceDigest(terms);
        _requireRecovered(ecrecover(digest, v, r, s), terms.payee);
        _accepted[digest] = Accepted(terms, d.lockId, false);
        _onMandateGuard(abi.encodeCall(MandateGuard.consume, (digest, 0, deadline)));
        return DVP_CASH;
    }

    /// @notice An acceptance a lock was made under, also one of an earlier module.
    function acceptanceOf(bytes32 acceptance) public view returns (Accepted memory a) {
        a = _accepted[acceptance];
        if (a.lockId == bytes32(0) && _knowsAcceptances(previous)) a = RdObligation(previous).acceptanceOf(acceptance);
        a.withdrawn = a.withdrawn || _withdrawn[acceptance];
    }

    /// @notice What a lock made under this acceptance still keeps on its way to the payee, or zero.
    function openAmount(bytes32 acceptance) public view returns (uint256) {
        return _openAmount(acceptanceOf(acceptance));
    }

    /// @notice The payee, by its signature, no longer expects the RD of a lock whose deadline passed while its payer still
    ///         held it. The lock then counts for nothing, and its payer hands over no other before it took it back.
    function withdrawAcceptance(bytes32 acceptance, bytes calldata signature) external onlyRole(core.OPERATOR()) {
        Accepted memory a = acceptanceOf(acceptance);
        _requireSigner(withdrawalDigest(acceptance), signature, a.terms.payee);
        if (a.withdrawn || _openAmount(a) == 0 || core.lockOf(a.lockId).delegate != address(0)) revert NotWaiting();
        _withdrawn[acceptance] = true;
        _reach(a.terms.deadline);
        _add(_withdrawnFor[a.terms.payee], acceptance);
        _add(_withdrawnBy[a.terms.payer], acceptance);
        emit AcceptanceWithdrawn(acceptance);
    }

    /// @inheritdoc IAcceptances
    function withdrawnOf(address payee) public view returns (uint256 amount) {
        bytes32[] storage ids = _withdrawnFor[payee];
        for (uint256 i; i < ids.length; i++) {
            amount += openAmount(ids[i]);
        }
        if (_knowsAcceptances(previous)) amount += IAcceptances(previous).withdrawnOf(payee);
    }

    /// @inheritdoc IAcceptances
    function heldBack(address payer) external view returns (bool) {
        bytes32[] storage ids = _withdrawnBy[payer];
        for (uint256 i; i < ids.length; i++) {
            if (openAmount(ids[i]) != 0) return true;
        }
        return _knowsAcceptances(previous) && IAcceptances(previous).heldBack(payer);
    }

    /// @dev The hook tells no module that a lock was taken back, so this is read from the lock each time. The delegate says
    ///      nothing here: the hook has set it already when it asks whether the payer is held back, and a withdrawn lock is
    ///      never handed over.
    function _openAmount(Accepted memory a) internal view returns (uint256) {
        TransferLocks.Lock memory lock = core.lockOf(a.lockId);
        INotoHooks.UnlockRecipient[] memory to = new INotoHooks.UnlockRecipient[](1);
        to[0] = INotoHooks.UnlockRecipient(a.terms.payee, a.terms.amount);
        return lock.owner != address(0) && lock.spend == keccak256(abi.encode(to)) ? a.terms.amount : 0;
    }

    /// @dev In the place of one whose lock is gone, if there is any.
    function _add(bytes32[] storage ids, bytes32 acceptance) internal {
        for (uint256 i; i < ids.length; i++) {
            if (openAmount(ids[i]) != 0) continue;
            ids[i] = acceptance;
            return;
        }
        ids.push(acceptance);
    }

    // ---- Internals ----

    function _end(bytes32 id, State state) internal {
        Obligation storage o = _obligations[id];
        if (o.state != State.WAITING) revert NotWaiting();
        o.state = state;
        bytes32[] storage waiting = _waiting[o.terms.payer];
        for (uint256 i; i < waiting.length; i++) {
            if (waiting[i] != id) continue;
            waiting[i] = waiting[waiting.length - 1];
            waiting.pop();
            break;
        }
    }

    function _requireSigner(bytes32 digest, bytes calldata signature, address signer) internal pure {
        if (signature.length != 65) revert InvalidSignature();
        _requireRecovered(
            ecrecover(digest, uint8(signature[64]), bytes32(signature[:32]), bytes32(signature[32:64])), signer
        );
    }

    function _requireRecovered(address recovered, address signer) internal pure {
        if (recovered == address(0) || recovered != signer) revert InvalidSignature();
    }
}

/// @dev The first obligation module: it tells a payer's next entry, whatever its period, and lists none.
interface IFirstObligation {
    function next(address payer) external view returns (bytes32);
}
