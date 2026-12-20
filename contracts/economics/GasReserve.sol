// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IDepositTo {
    function depositTo(address account) external payable;
}

/// @notice Turns MRD into the ETH that pays for users' gas, through a falling-price auction.
/// @dev One auction per six hours, and each moves the reference by -20% to +25% at most. This limits both a
///      buyer who pushes the price up to starve the paymaster and a lone buyer who walks it down.
///      Uses no AMM spot price or oracle, so there is no price feed for a flash loan to move.
contract GasReserve is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant DURATION = 6 hours;
    uint256 public constant MIN_LOT = 10_000e18;
    uint256 public constant MAX_LOT = 250_000e18;

    IERC20 public immutable token;
    IDepositTo public immutable entryPoint;
    address public immutable paymaster;

    /// @notice Wei of ETH per whole MRD. Each auction runs from 2x to 0.5x of this price.
    uint256 public referencePrice;
    uint256 public startedAt;
    uint256 public nextKickAt;

    event Kicked(uint256 referencePrice);
    event Sold(address indexed buyer, uint256 lot, uint256 price, uint256 cost);

    error AuctionLive();
    error NoAuction();
    error LotTooSmall();
    error CostTooHigh();
    error RefundFailed();

    constructor(IERC20 token_, IDepositTo entryPoint_, address paymaster_, uint256 referencePrice_) {
        token = token_;
        entryPoint = entryPoint_;
        paymaster = paymaster_;
        referencePrice = referencePrice_;
    }

    function lotSize() public view returns (uint256) {
        return Math.min(token.balanceOf(address(this)), MAX_LOT);
    }

    /// @notice Starts an auction. An unsold auction lowers the reference price by 20% first.
    function kick() external nonReentrant {
        if (block.timestamp < nextKickAt) revert AuctionLive();
        if (startedAt != 0) referencePrice = _clamp(0);
        if (lotSize() < MIN_LOT) revert LotTooSmall();
        startedAt = block.timestamp;
        nextKickAt = block.timestamp + DURATION;
        emit Kicked(referencePrice);
    }

    function price() public view returns (uint256) {
        if (startedAt == 0 || block.timestamp >= startedAt + DURATION) revert NoAuction();
        uint256 high = referencePrice * 2;
        uint256 low = referencePrice / 2;
        return high - ((high - low) * (block.timestamp - startedAt)) / DURATION;
    }

    function _clamp(uint256 p) internal view returns (uint256) {
        return Math.max(Math.min(Math.max(p, (referencePrice * 8) / 10), (referencePrice * 10) / 8), 10);
    }

    function buy(uint256 minLot, uint256 maxCost) external payable nonReentrant {
        uint256 p = price();
        uint256 lot = lotSize();
        if (lot < minLot || lot < MIN_LOT) revert LotTooSmall();
        uint256 cost = Math.mulDiv(lot, p, 1e18, Math.Rounding.Ceil);
        if (cost > maxCost || cost > msg.value) revert CostTooHigh();
        referencePrice = _clamp(p);
        startedAt = 0;
        token.safeTransfer(msg.sender, lot);
        entryPoint.depositTo{value: cost}(paymaster);
        if (msg.value > cost) {
            (bool ok,) = msg.sender.call{value: msg.value - cost}("");
            if (!ok) revert RefundFailed();
        }
        emit Sold(msg.sender, lot, p, cost);
    }
}
