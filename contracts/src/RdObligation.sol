// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Debit, DebitApproval, IRdObligation} from "./IRdModules.sol";
import {AWARD_PAYMENT, DVP_CASH, TRANSFER} from "./RdKinds.sol";
import {RdCoreHook} from "./RdCoreHook.sol";
import {HookModule} from "./HookModule.sol";

/// @title RdObligation
/// @notice What a bank agreed BI may debit, and in which order. The bank signs every term with its RD Wallet's key; BI's
///         operator only starts the payment: it chooses neither the amount, nor the payee, nor which entry goes first.
/// @dev Pente has no clock and a module can be replaced, so the period and the single use are checked on Besu by
///      `MandateGuard`, under the entry's id, in the transaction of the transfer. The signature names the RD token, not
///      this contract, so a later module honours it.
///      ponytail: one transfer per entry. Netting and interbank lending come with a later module, under the same interface.
contract RdObligation is HookModule, IRdObligation {
    error UnknownPurpose();
    error InvalidTerms();
    error InvalidSignature();
    error AlreadySubmitted();
    error NotWaiting();
    error NotNext();
    error NotAsAgreed();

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

    struct Obligation {
        Terms terms;
        State state;
        uint64 sequence;
    }

    /// @dev Not for a debit, which the hook runs: read `obligation` back (ADR-0020).
    event ObligationChanged(bytes32 indexed id, State state, bytes32 instructionCommitment);

    bytes32 internal constant TERMS_TYPEHASH = keccak256(
        "RdDebit(bytes32 kind,bool urgent,uint8 priority,address payer,address payee,uint256 amount,uint64 notBefore,uint64 expiry,bytes4 purposeCode,bytes32 contractRef,bytes32 nonce)"
    );
    bytes32 internal constant CANCEL_TYPEHASH = keccak256("RdDebitCancellation(bytes32 id)");

    uint256 public immutable chainId;
    uint64 internal _sequence;
    mapping(bytes32 id => Obligation) internal _obligations;
    mapping(address payer => bytes32[]) internal _waiting;

    RdCoreHook public immutable core;

    constructor(RdCoreHook core_, uint256 chainId_) HookModule(core_, core_.OBLIGATION()) {
        core = core_;
        if (chainId_ == 0) revert InvalidTerms();
        chainId = chainId_;
    }

    function obligation(bytes32 id) external view returns (Obligation memory) {
        return _obligations[id];
    }

    /// @notice The EIP-712 digest the payer signs, which is also the entry's id.
    function idOf(Terms calldata t) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(TERMS_TYPEHASH, t)));
    }

    function cancellationDigest(bytes32 id) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(CANCEL_TYPEHASH, id)));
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

    /// @notice Queues a debit the payer signed. BI's backend relays it.
    function submit(Terms calldata t, bytes calldata signature)
        external
        onlyRole(core.OPERATOR())
        returns (bytes32 id)
    {
        if (t.kind != TRANSFER) revert UnknownPurpose();
        if (t.amount == 0 || t.payer == t.payee || t.notBefore >= t.expiry) revert InvalidTerms();
        id = idOf(t);
        _requireSigner(id, signature, t.payer);
        if (_obligations[id].state != State.NONE) revert AlreadySubmitted();
        _obligations[id] = Obligation(t, State.WAITING, ++_sequence);
        _waiting[t.payer].push(id);
        emit ObligationChanged(id, State.WAITING, 0);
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

    /// @notice Rejects what still waits at the end of the day, or after its period.
    function reject(bytes32[] calldata ids, bytes32 instructionCommitment) external onlyRole(core.OPERATOR()) {
        for (uint256 i; i < ids.length; i++) {
            _end(ids[i], State.REJECTED);
            emit ObligationChanged(ids[i], State.REJECTED, instructionCommitment);
        }
    }

    /// @notice The payer's next entry, or zero.
    function next(address payer) public view returns (bytes32 first) {
        bytes32[] storage waiting = _waiting[payer];
        for (uint256 i; i < waiting.length; i++) {
            if (first == bytes32(0) || _before(_obligations[waiting[i]], _obligations[first])) first = waiting[i];
        }
    }

    function _before(Obligation storage a, Obligation storage b) internal view returns (bool) {
        if (a.terms.urgent != b.terms.urgent) return a.terms.urgent;
        if (a.terms.priority != b.terms.priority) return a.terms.priority < b.terms.priority;
        return a.sequence < b.sequence;
    }

    /// @notice A Wallet pays itself, or locks its RD for a DvP. BI pays the payer's next entry, named in `data`, exactly as
    ///         signed. BI burns nobody's RD here: no such purpose is agreed.
    function authorizeDebit(Debit calldata d) external onlyHook returns (DebitApproval memory a) {
        if (d.sender == d.from) {
            if (d.lockId == bytes32(0)) a.kind = TRANSFER;
            else if (d.data.length == 0) a.kind = DVP_CASH;
            else if (d.data.length == 128 && bytes32(d.data[:32]) == AWARD_PAYMENT) a.kind = AWARD_PAYMENT;
            else revert UnknownPurpose();
            return a;
        }
        if (d.to.length == 0) revert UnknownPurpose();
        bytes32 id = abi.decode(d.data, (bytes32));
        Terms memory t = _obligations[id].terms;
        if (id != next(d.from)) revert NotNext();
        if (d.to.length != 1 || d.to[0].to != t.payee || d.amount != t.amount) revert NotAsAgreed();
        _end(id, State.SETTLED);
        return DebitApproval(t.kind, id, t.notBefore, t.expiry);
    }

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
        address recovered = ecrecover(digest, uint8(signature[64]), bytes32(signature[:32]), bytes32(signature[32:64]));
        if (recovered == address(0) || recovered != signer) revert InvalidSignature();
    }
}
