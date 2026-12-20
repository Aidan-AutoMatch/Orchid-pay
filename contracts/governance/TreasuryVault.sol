// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Holds treasury MRD. Governance can spend at most 2% of the balance per 30-day window.
contract TreasuryVault is AccessControl, ReentrancyGuardTransient {
    /// @dev Held by the timelock. No admin role is granted, so the holder is fixed at deployment.
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    using SafeERC20 for IERC20;

    uint256 public constant WINDOW = 30 days;
    uint256 public constant LIMIT_BPS = 200;
    IERC20 public immutable token;
    uint256 public windowStart;
    uint256 public windowLimit;
    uint256 public spent;

    event Spent(address indexed to, uint256 amount);

    error OverLimit();

    constructor(IERC20 token_, address governance_) {
        token = token_;
        _grantRole(GOVERNANCE_ROLE, governance_);
    }

    function spend(address to, uint256 amount) external nonReentrant onlyRole(GOVERNANCE_ROLE) {
        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            windowLimit = (token.balanceOf(address(this)) * LIMIT_BPS) / 10_000;
            spent = 0;
        }
        spent += amount;
        if (spent > windowLimit) revert OverLimit();
        token.safeTransfer(to, amount);
        emit Spent(to, amount);
    }
}
