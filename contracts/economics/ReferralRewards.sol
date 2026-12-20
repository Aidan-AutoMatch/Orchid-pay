// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PaymentRouter} from "./PaymentRouter.sol";

/// @notice Pays an inviter 10% of the MRD that their friends' purchases burned, for 12 epochs of 30 days.
/// @dev Rewards follow fees paid, never the number of sign-ups, because nobody can tell a person from a bot here.
///      - Take one person who is inviter, friend, merchant and only staker, paying fee F with burned part B. They
///        recover at most B/2 (merchant rebate) + B/4 (community reward) + B/10 (this contract) + (F - B) (gas credit
///        and staking share) = F - 0.15 B. With B at half of F, each loop loses at least 7.5% of the fee.
///      - Free gas adds a little to that. With a small burn and a large staking share the loop could then make a
///        profit, so nothing is paid while the router's split is less safe than at launch.
///      - There is one level. An inviter earns nothing from their friends' friends.
///      There is no owner, and it cannot mint. It pays only from MRD that was sent to it, so that is the most it can
///      lose. If it runs out, rewards wait until it is filled again.
contract ReferralRewards is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant SHARE_OF_BURN_BPS = 1_000;
    uint256 public constant EPOCHS = 12;
    uint256 public constant MIN_BURN_BPS = 5_000;
    uint256 public constant MAX_STAKER_BPS = 2_000;
    uint256 private constant BPS = 10_000;

    /// @dev One storage slot.
    struct Invite {
        address inviter;
        /// @dev The epoch in which the friend joined.
        uint48 firstEpoch;
        /// @dev The oldest epoch that is not paid yet.
        uint48 nextEpoch;
    }

    struct Row {
        address friend;
        /// @dev Can be claimed now.
        uint256 ready;
        /// @dev Earned in the current epoch, so far.
        uint256 growing;
        /// @dev The last epoch that counts.
        uint256 lastEpoch;
    }

    IERC20 public immutable token;
    PaymentRouter public immutable router;

    mapping(address friend => Invite) public invites;
    mapping(address inviter => address[]) private _friends;

    event Joined(address indexed friend, address indexed inviter, uint256 firstEpoch);
    event Paid(address indexed inviter, uint256 amount);

    error ZeroAddress();
    error CannotJoin();
    error NotTheirFriend();
    error NothingReady();
    error UnsafeSettings();

    constructor(IERC20 token_, PaymentRouter router_) {
        if (address(token_) == address(0) || address(router_) == address(0)) revert ZeroAddress();
        token = token_;
        router = router_;
    }

    /// @notice Names the caller's inviter. It works once, and only for a wallet that has not bought anything lately.
    function join(address inviter) external {
        if (!canJoin(msg.sender, inviter)) revert CannotJoin();
        uint48 epoch = uint48(router.currentEpoch());
        invites[msg.sender] = Invite(inviter, epoch, epoch);
        _friends[inviter].push(msg.sender);
        emit Joined(msg.sender, inviter, epoch);
    }

    /// @notice False for someone who already has an inviter, or who bought something in this epoch or the last one.
    ///         Without that, existing customers would invite their own second wallet for a discount.
    function canJoin(address friend, address inviter) public view returns (bool) {
        if (inviter == address(0) || inviter == friend || inviter == address(token) || inviter == address(this)) {
            return false;
        }
        if (invites[friend].inviter != address(0)) return false;
        uint256 epoch = router.currentEpoch();
        return router.payerBurn(epoch, friend) == 0 && router.payerBurn(epoch - 1, friend) == 0;
    }

    /// @notice Pays `inviter` everything that is ready for these friends. Anyone may call it. The MRD always goes to
    ///         the inviter.
    function claim(address inviter, address[] calldata friends) external nonReentrant returns (uint256 amount) {
        if (!settingsAreSafe()) revert UnsafeSettings();
        uint256 current = router.currentEpoch();
        for (uint256 i; i < friends.length; ++i) {
            Invite storage invite = invites[friends[i]];
            if (invite.inviter != inviter || inviter == address(0)) revert NotTheirFriend();
            (uint256 ready, uint256 end) = _ready(friends[i], invite.firstEpoch, invite.nextEpoch, current);
            invite.nextEpoch = uint48(end); // a friend listed twice has nothing left the second time
            amount += ready;
        }
        if (amount == 0) revert NothingReady();
        token.safeTransfer(inviter, amount);
        emit Paid(inviter, amount);
    }

    /// @notice True while the router burns and shares fees at least as safely as at launch.
    function settingsAreSafe() public view returns (bool) {
        uint256 burnBps = router.burnBps();
        return burnBps >= MIN_BURN_BPS && BPS - burnBps - router.gasBps() <= MAX_STAKER_BPS;
    }

    function friendCount(address inviter) external view returns (uint256) {
        return _friends[inviter].length;
    }

    /// @notice Up to `count` friends and what each has earned, newest first, after skipping `skip` of them.
    function statement(address inviter, uint256 skip, uint256 count) external view returns (Row[] memory rows) {
        address[] storage friends = _friends[inviter];
        uint256 left = friends.length > skip ? friends.length - skip : 0;
        rows = new Row[](count < left ? count : left);
        uint256 current = router.currentEpoch();
        for (uint256 i; i < rows.length; ++i) {
            address friend = friends[left - 1 - i];
            Invite storage invite = invites[friend];
            uint256 lastEpoch = invite.firstEpoch + EPOCHS - 1;
            (uint256 ready,) = _ready(friend, invite.firstEpoch, invite.nextEpoch, current);
            rows[i] = Row(friend, ready, current <= lastEpoch ? _share(router.payerBurn(current, friend)) : 0, lastEpoch);
        }
    }

    /// @return amount What is ready from closed epochs.
    /// @return end The first epoch that is not included.
    function _ready(address friend, uint256 firstEpoch, uint256 nextEpoch, uint256 current)
        private view returns (uint256 amount, uint256 end)
    {
        end = firstEpoch + EPOCHS;
        if (end > current) end = current;
        uint256 burned;
        for (uint256 epoch = nextEpoch; epoch < end; ++epoch) {
            burned += router.payerBurn(epoch, friend);
        }
        amount = _share(burned);
    }

    function _share(uint256 burned) private pure returns (uint256) {
        return (burned * SHARE_OF_BURN_BPS) / BPS;
    }
}
