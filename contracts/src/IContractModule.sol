// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title IContractModule
/// @notice What the DFABI core hook asks of the one Contract Module bound to its Series (spec §2.2, §4.2): the Discount
///         Module for SRBI, the Fixed Coupon Module for SBN. Every mutator answers only the bound hook.
interface IContractModule {
    function VERSION() external view returns (string memory);
    function hook() external view returns (address);
    function approveTranche(bytes32 trancheReference, uint256 cap, uint256 cumulativeCap) external;
    function authorizeMint(bytes32 trancheReference, uint256 amount) external;
    function issue(bytes32 trancheReference, uint256 amount) external;
}
