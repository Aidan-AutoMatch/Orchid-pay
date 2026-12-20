// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title Meridian (placeholder name)
/// @notice Immutable money layer: no owner, pause, blacklist, upgrade path or transfer tax.
/// @dev MINTER_ROLE belongs to the emission contract for ever. DEFAULT_ADMIN_ROLE is never granted, so nobody can
///      add, replace or remove a minter.
///      The cap applies to tokens EVER minted. OpenZeppelin's ERC20Capped limits current supply,
///      which would let burned tokens be minted again.
contract MeridianToken is ERC20, ERC20Burnable, ERC20Permit, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    uint256 public constant MAX_EVER_MINTED = 1_000_000_000e18;
    uint256 public constant GENESIS = 600_000_000e18;
    uint256 public everMinted;

    error CapExceeded();
    error BadGenesis();

    constructor(address minter_, address[] memory to, uint256[] memory amounts)
        ERC20("Meridian", "MRD")
        ERC20Permit("Meridian")
    {
        if (minter_ == address(0) || to.length != amounts.length) revert BadGenesis();
        _grantRole(MINTER_ROLE, minter_);
        for (uint256 i; i < to.length; ++i) {
            _mint(to[i], amounts[i]);
            everMinted += amounts[i];
        }
        if (everMinted != GENESIS) revert BadGenesis();
    }

    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        everMinted += amount;
        if (everMinted > MAX_EVER_MINTED) revert CapExceeded();
        _mint(to, amount);
    }
}
