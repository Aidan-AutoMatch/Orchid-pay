// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title Test Dollar
/// @notice Play money for the test network. It stands in for USDC while the payment flow is proved, so every part
///         of the app can be tried with something that behaves like a dollar and is worth nothing.
/// @dev The whole supply is minted once, to one holder, and nothing can ever mint more. It has no owner, pause,
///      blacklist or upgrade path. It uses 18 decimals so it works with the existing contracts unchanged. Real USDC
///      has 6, so moving to it needs those amounts and limits scaled first.
contract TestDollar is ERC20, ERC20Permit {
    constructor(address holder, uint256 supply) ERC20("Test Dollar", "tUSD") ERC20Permit("Test Dollar") {
        _mint(holder, supply);
    }
}
