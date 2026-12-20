// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @notice Lets a security council cancel queued proposals for four years. It cannot propose or execute.
contract SunsetVeto is AccessControl {
    bytes32 public constant COUNCIL_ROLE = keccak256("COUNCIL_ROLE");
    TimelockController public immutable timelock;
    uint256 public immutable expiry;

    error Expired();

    constructor(TimelockController timelock_, address council_) {
        timelock = timelock_;
        _grantRole(COUNCIL_ROLE, council_);
        expiry = block.timestamp + 4 * 365 days;
    }

    function veto(bytes32 operationId) external onlyRole(COUNCIL_ROLE) {
        if (block.timestamp >= expiry) revert Expired();
        timelock.cancel(operationId);
    }
}
