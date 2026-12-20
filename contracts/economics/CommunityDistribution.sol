// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";
import {PaymentRouter} from "./PaymentRouter.sol";

/// @notice Distributes the 150M MRD community allocation to people who pay merchants through the router.
/// @dev Rewards follow fees paid over time, never account counts, social tasks or transaction counts:
///      - Each payer earns in proportion to the MRD its purchases burned in a 30-day epoch, so splitting one
///        wallet into many earns nothing extra and loses rounding dust.
///      - A payer receives at most 25% of what its own purchases burned. Take one person who is payer,
///        merchant and only staker, paying fee F with burned part B. They recover at most
///        B/4 (this contract) + B/2 (merchant rebate) + (F - B) (gas credit and staking share) = F - B/4.
///        The router keeps B >= 40% of F, so every loop loses at least 10% of the fee under any governance
///        setting, and circulating supply still falls by at least B/4.
///      - An epoch can only use what the vesting wallet had released by that epoch's end. Unused budget
///        rolls forward, so nobody can claim future months early by finalizing late.
///      - Epochs are finalized in order and only after they close, so a late or early caller cannot move
///        budget between epochs or lock in a smaller payout.
///      There is no owner, and claims never expire.
contract CommunityDistribution is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant REWARD_OF_BURN_BPS = 2_500;
    uint256 private constant BPS = 10_000;

    IERC20 public immutable token;
    PaymentRouter public immutable router;
    VestingWallet public immutable vesting;
    uint256 public immutable epochLength;
    uint256 public immutable firstEpoch;

    /// @notice The oldest epoch not yet finalized.
    uint256 public nextEpoch;
    /// @notice MRD ever assigned to epochs.
    uint256 public allocated;
    /// @notice MRD assigned to epochs and not yet claimed.
    uint256 public reserved;
    /// @notice MRD ever paid out.
    uint256 public paidOut;
    mapping(uint256 epoch => uint256) public payout;
    mapping(uint256 epoch => mapping(address payer => bool)) public claimed;

    event Finalized(uint256 indexed epoch, uint256 payout);
    event Claimed(uint256 indexed epoch, address indexed payer, uint256 amount);

    error EpochOpen();
    error AlreadyClaimed();
    error ZeroAddress();

    /// @dev `vesting` must name this contract as beneficiary, and `router` must already be deployed.
    constructor(IERC20 token_, PaymentRouter router_, VestingWallet vesting_) {
        if (address(token_) == address(0) || address(vesting_) == address(0)) revert ZeroAddress();
        token = token_;
        router = router_;
        vesting = vesting_;
        epochLength = router_.EPOCH();
        firstEpoch = router_.currentEpoch();
        nextEpoch = firstEpoch;
    }

    /// @notice Finalizes up to `maxEpochs` closed epochs, oldest first. Anyone may call it.
    function finalize(uint256 maxEpochs) external nonReentrant {
        _finalize(maxEpochs);
    }

    function _finalize(uint256 maxEpochs) internal {
        uint256 e = nextEpoch;
        uint256 current = router.currentEpoch();
        if (e >= current || maxEpochs == 0) return;
        vesting.release(address(token));

        uint256 alloc = allocated;
        // MRD that reached this contract outside the vesting wallet, for example a treasury top-up.
        // It is available at once; vested MRD only from the epoch it vests in.
        uint256 topUps = token.balanceOf(address(this)) + paidOut - vesting.released(address(token));
        uint256 newlyReserved;
        for (uint256 i; i < maxEpochs && e < current; ++i) {
            uint256 schedule = vesting.vestedAmount(address(token), uint64((e + 1) * epochLength)) + topUps;
            uint256 room = schedule > alloc ? schedule - alloc : 0;
            uint256 limit = (router.epochBurn(e) * REWARD_OF_BURN_BPS) / BPS;
            uint256 amount = room < limit ? room : limit;
            payout[e] = amount;
            alloc += amount;
            newlyReserved += amount;
            emit Finalized(e, amount);
            ++e;
        }
        nextEpoch = e;
        allocated = alloc;
        reserved += newlyReserved;
    }

    /// @notice What `payer` can claim for a finalized epoch.
    function claimable(uint256 epoch, address payer) public view returns (uint256) {
        if (epoch >= nextEpoch || claimed[epoch][payer]) return 0;
        uint256 total = router.epochBurn(epoch);
        if (total == 0) return 0;
        return (payout[epoch] * router.payerBurn(epoch, payer)) / total;
    }

    /// @notice Pays `payer` its share of a closed epoch. Anyone may call it; the MRD always goes to `payer`.
    function claim(uint256 epoch, address payer) external nonReentrant returns (uint256 amount) {
        if (epoch >= router.currentEpoch()) revert EpochOpen();
        if (epoch >= nextEpoch) _finalize(epoch + 1 - nextEpoch);
        if (claimed[epoch][payer]) revert AlreadyClaimed();
        claimed[epoch][payer] = true;
        uint256 total = router.epochBurn(epoch);
        if (total == 0) return 0;
        amount = (payout[epoch] * router.payerBurn(epoch, payer)) / total;
        if (amount == 0) return 0;
        reserved -= amount;
        paidOut += amount;
        token.safeTransfer(payer, amount);
        emit Claimed(epoch, payer, amount);
    }
}
