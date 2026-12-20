// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GasReserve} from "../economics/GasReserve.sol";

/// @notice Test attacker. Re-enters the gas auction while receiving its ETH refund.
contract ReentrantBuyer {
    GasReserve public immutable reserve;
    bool public reentryBlocked;
    bytes4 public reason;

    constructor(GasReserve reserve_) {
        reserve = reserve_;
    }

    function attack() external payable {
        reserve.buy{value: msg.value}(0, msg.value);
    }

    receive() external payable {
        try reserve.buy{value: msg.value}(0, msg.value) {
            reentryBlocked = false;
        } catch (bytes memory err) {
            reentryBlocked = true;
            reason = bytes4(err);
        }
    }
}
