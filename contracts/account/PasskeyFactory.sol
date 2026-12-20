// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PasskeyAccount} from "./PasskeyAccount.sol";

/// @notice Deploys accounts at addresses fixed by the first passkey, so a user can receive MRD before deployment.
///         It also records which account a later passkey or recovery key belongs to, so a new device can find it.
contract PasskeyFactory {
    address public immutable implementation;

    /// @notice The account that a backup passkey or recovery key was added to. The first passkey is not listed,
    ///         because `addressOf` already gives its account.
    mapping(bytes32 id => address account) public walletOf;

    event Linked(bytes32 indexed id, address indexed account);
    event Unlinked(bytes32 indexed id, address indexed account);

    error NotAnAccount();
    error AlreadyLinked();

    constructor(address implementation_) {
        implementation = implementation_;
    }

    function addressOf(bytes32 qx, bytes32 qy, uint256 index) public view returns (address) {
        return _predict(_salt(qx, qy, index));
    }

    function create(bytes32 qx, bytes32 qy, uint256 index) external returns (address account) {
        bytes32 salt = _salt(qx, qy, index);
        account = _predict(salt);
        if (account.code.length != 0) return account;
        Clones.cloneDeterministic(implementation, salt);
        PasskeyAccount(payable(account)).initialize(qx, qy, salt);
    }

    /// @dev Accounts call this only after the new key has signed for them. Without that rule, anyone could list a
    ///      stranger's public key under an account they control and receive the stranger's deposits.
    function link(bytes32 id, bytes32 salt) external {
        _checkAccount(salt);
        address current = walletOf[id];
        if (current == msg.sender) return;
        if (current != address(0)) revert AlreadyLinked();
        walletOf[id] = msg.sender;
        emit Linked(id, msg.sender);
    }

    function unlink(bytes32 id, bytes32 salt) external {
        _checkAccount(salt);
        if (walletOf[id] != msg.sender) return;
        delete walletOf[id];
        emit Unlinked(id, msg.sender);
    }

    /// @dev Only clones made by this factory sit at an address that their salt predicts.
    function _checkAccount(bytes32 salt) private view {
        if (msg.sender != _predict(salt)) revert NotAnAccount();
    }

    function _predict(bytes32 salt) private view returns (address) {
        return Clones.predictDeterministicAddress(implementation, salt);
    }

    function _salt(bytes32 qx, bytes32 qy, uint256 index) private pure returns (bytes32) {
        return keccak256(abi.encode(qx, qy, index));
    }
}
