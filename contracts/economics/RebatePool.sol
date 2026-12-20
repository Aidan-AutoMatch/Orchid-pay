// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MeridianToken} from "../core/MeridianToken.sol";
import {PaymentRouter} from "./PaymentRouter.sol";

/// @notice Returns at most half of the MRD that a merchant's sales burned.
/// @dev Let F be a fee and B the burned part. One person acting as payer, merchant and only staker recovers at
///      most B/2 (rebate) + (F - B) (gas credit and staking share) = F - B/2. Because B >= 40% of F, every
///      loop loses at least 20% of F, and circulating supply always falls by at least B/2.
contract RebatePool is ReentrancyGuardTransient {
    using SafeERC20 for MeridianToken;

    uint256 public constant REBATE_OF_BURN_BPS = 5_000;
    MeridianToken public immutable token;
    PaymentRouter public immutable router;

    uint256 public reserved;
    mapping(uint256 epoch => bool) public finalized;
    mapping(uint256 epoch => uint256) public payout;
    mapping(uint256 epoch => mapping(address merchant => bool)) public claimed;

    event Finalized(uint256 indexed epoch, uint256 payout);
    event Claimed(uint256 indexed epoch, address indexed merchant, uint256 amount);

    error EpochOpen();
    error AlreadyDone();
    error PoolShort();

    constructor(MeridianToken token_, PaymentRouter router_) {
        token = token_;
        router = router_;
    }

    /// @dev While the pool cannot pay in full, finalizing waits up to one extra epoch. Otherwise anyone could
    ///      lock in a zero payout before emission arrives.
    function finalize(uint256 epoch) external nonReentrant {
        _finalize(epoch);
    }

    function _finalize(uint256 epoch) internal {
        if (epoch >= router.currentEpoch()) revert EpochOpen();
        if (finalized[epoch]) revert AlreadyDone();
        finalized[epoch] = true;
        uint256 free = token.balanceOf(address(this)) - reserved;
        uint256 limit = (router.epochBurn(epoch) * REBATE_OF_BURN_BPS) / 10_000;
        if (free < limit && router.currentEpoch() < epoch + 2) revert PoolShort();
        uint256 amount = free < limit ? free : limit;
        payout[epoch] = amount;
        reserved += amount;
        emit Finalized(epoch, amount);
    }

    function claim(uint256 epoch, address merchant) external nonReentrant returns (uint256 amount) {
        if (!finalized[epoch]) _finalize(epoch);
        if (claimed[epoch][merchant]) revert AlreadyDone();
        claimed[epoch][merchant] = true;
        uint256 total = router.epochBurn(epoch);
        if (total == 0) return 0;
        amount = (payout[epoch] * router.merchantBurn(epoch, merchant)) / total;
        reserved -= amount;
        token.safeTransfer(merchant, amount);
        emit Claimed(epoch, merchant, amount);
    }
}
