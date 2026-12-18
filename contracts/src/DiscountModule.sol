// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {TrancheModule} from "./TrancheModule.sol";

/// @title DiscountModule
/// @notice The Contract Module of an SRBI Series (spec §4.1, §4.2): discount issuance by Tranche, the rules of
///         `TrancheModule`. Redemption arrives with the Maturity ticket.
contract DiscountModule is TrancheModule {
    string public constant VERSION = "discount-module/1.0.0";

    constructor() {
        deployer = msg.sender;
    }
}
