// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title KeyRing
/// @notice The BI keys of a contract that cannot be replaced, one per role. Three of them govern: a lead key the contract
///         names, an approver and a recovery key that is used for nothing else and kept off the daily node. Two of the
///         three agree on a new key for any role, and the new key takes the role itself. One lost or leaked key can so be
///         replaced, one key alone takes over nothing, and a mistyped address never holds a role.
/// @dev Each governing key's agreement is kept apart, so a leaked one cannot overwrite what the other two agreed.
abstract contract KeyRing {
    bytes32 public constant APPROVER = "bi.approver";
    bytes32 public constant KEY_RECOVERY = "bi.key.recovery";

    error Unauthorized();
    error InvalidKey();
    error NotAgreed();

    event KeyAgreed(bytes32 indexed role, address indexed by, address indexed next);
    event KeyReplaced(bytes32 indexed role, address indexed from, address indexed to);

    bytes32 private immutable _lead;
    mapping(bytes32 role => address) public keyOf;
    /// @notice The role a key holds or once held. A replaced key keeps its entry, so it never holds a role again
    ///         and an agreement on it is used at most once.
    mapping(address key => bytes32 role) public roleOf;
    mapping(bytes32 role => mapping(address by => address next)) internal _agreed;

    constructor(bytes32 lead) {
        _lead = lead;
    }

    modifier onlyRole(bytes32 role) {
        _onlyRole(role);
        _;
    }

    function _onlyRole(bytes32 role) internal view {
        if (msg.sender != keyOf[role]) revert Unauthorized();
    }

    /// @dev Gives a role its first key. One key holds one role, so no two roles are ever the same key.
    function _setKey(bytes32 role, address key) internal {
        _reserveKey(role, key);
        keyOf[role] = key;
    }

    /// @dev Names a key that is fixed elsewhere, so it takes no role here.
    function _reserveKey(bytes32 name, address key) internal {
        if (key == address(0) || roleOf[key] != bytes32(0)) revert InvalidKey();
        roleOf[key] = name;
    }

    /// @notice A governing key agrees that `next` takes over `role`. It replaces its own earlier agreement on the role;
    ///         the zero address withdraws it.
    function agreeKey(bytes32 role, address next) external {
        bytes32 own = roleOf[msg.sender];
        if (keyOf[own] != msg.sender || (own != _lead && own != APPROVER && own != KEY_RECOVERY)) {
            revert Unauthorized();
        }
        if (keyOf[role] == address(0)) revert InvalidKey();
        _agreed[role][msg.sender] = next;
        emit KeyAgreed(role, msg.sender, next);
    }

    /// @notice The new key takes `role`, once two of the three governing keys agreed on it.
    function acceptKey(bytes32 role) external {
        bytes32[3] memory governing = [_lead, APPROVER, KEY_RECOVERY];
        uint256 agreements;
        for (uint256 i; i < 3; i++) {
            if (_agreed[role][keyOf[governing[i]]] == msg.sender) agreements++;
        }
        if (agreements < 2) revert NotAgreed();
        address from = keyOf[role];
        _setKey(role, msg.sender);
        emit KeyReplaced(role, from, msg.sender);
    }
}
