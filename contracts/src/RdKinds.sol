// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// What an RD movement is for. A kind is data, not an enum: the core hook passes it on and the modules interpret it, so a
// later module adds a kind without a new RD token.

// Conversions: RD comes into being or ends.
bytes32 constant ISSUANCE = "ISSUANCE";
bytes32 constant REDEMPTION = "REDEMPTION";
bytes32 constant PROCEEDS_SWEEP = "PROCEEDS_SWEEP";

// Servicing: the funding minted for one event, and what it pays.
bytes32 constant COUPON = "COUPON";
bytes32 constant PRINCIPAL = "PRINCIPAL";

// Payments of a Wallet.
bytes32 constant TRANSFER = "TRANSFER";
bytes32 constant PUAB_DISBURSE = "PUAB_DISBURSE";
bytes32 constant PUAB_REPAY = "PUAB_REPAY";
bytes32 constant FEE = "FEE";
bytes32 constant DVP_CASH = "DVP_CASH";
bytes32 constant AWARD_PAYMENT = "AWARD_PAYMENT";
