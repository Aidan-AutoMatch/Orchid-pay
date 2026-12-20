// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {Time} from "@openzeppelin/contracts/utils/types/Time.sol";

/// @notice Locks MRD for non-transferable votes (stMRD) and streams rewards over seven days.
/// @dev Unstaking drops votes at once and releases tokens 14 days later.
contract StakingVault is ERC20Votes, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant COOLDOWN = 14 days;
    uint256 public constant STREAM = 7 days;
    /// @dev Highest reward per share per second (20% a year), scaled by 1e18. Without it, whoever stakes first
    ///      takes the whole emission. Rewards above the limit return to the pool for later streams.
    uint256 public constant MAX_RATE = 0.2e18 / uint256(365 days);
    IERC20 public immutable token;

    struct Exit {
        uint256 amount;
        uint256 readyAt;
    }

    mapping(address => Exit) public exits;
    uint256 public totalExiting;

    /// @dev Rewards promised to stakers and not yet paid, scaled by 1e18.
    uint256 public committedScaled;
    uint256 public rateScaled;
    uint256 public periodFinish;
    uint256 public lastUpdate;
    uint256 public rewardPerShare;
    mapping(address => uint256) public paidPerShare;
    mapping(address => uint256) public earnedScaled;

    event ExitRequested(address indexed user, uint256 amount, uint256 readyAt);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 amount);
    event StreamStarted(uint256 amount);

    error NonTransferable();
    error StreamLive();
    error NothingToStream();
    error NotReady();
    error ZeroAmount();

    constructor(IERC20 token_) ERC20("Staked Meridian", "stMRD") EIP712("Staked Meridian", "1") {
        token = token_;
    }

    function clock() public view override returns (uint48) {
        return Time.timestamp();
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _accrue(msg.sender);
        if (delegates(msg.sender) == address(0)) _delegate(msg.sender, msg.sender);
        token.safeTransferFrom(msg.sender, address(this), amount);
        _mint(msg.sender, amount);
    }

    /// @notice A second request adds to the first and restarts the 14-day wait for both.
    function requestExit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _accrue(msg.sender);
        _burn(msg.sender, amount);
        totalExiting += amount;
        Exit storage e = exits[msg.sender];
        e.amount += amount;
        e.readyAt = block.timestamp + COOLDOWN;
        emit ExitRequested(msg.sender, e.amount, e.readyAt);
    }

    function withdraw() external nonReentrant {
        Exit memory e = exits[msg.sender];
        if (e.amount == 0 || block.timestamp < e.readyAt) revert NotReady();
        delete exits[msg.sender];
        totalExiting -= e.amount;
        token.safeTransfer(msg.sender, e.amount);
        emit Withdrawn(msg.sender, e.amount);
    }

    function claimReward() external nonReentrant returns (uint256 amount) {
        _accrue(msg.sender);
        amount = earnedScaled[msg.sender] / 1e18;
        earnedScaled[msg.sender] -= amount * 1e18;
        committedScaled -= amount * 1e18;
        token.safeTransfer(msg.sender, amount);
        emit RewardPaid(msg.sender, amount);
    }

    /// @notice Streams MRD that has arrived since the last stream. Anyone may call it once the last one ends.
    function startStream() external nonReentrant {
        _accrue(address(0));
        if (block.timestamp < periodFinish) revert StreamLive();
        if (totalSupply() == 0) revert NothingToStream();
        uint256 held = totalSupply() + totalExiting + (committedScaled + 1e18 - 1) / 1e18;
        uint256 balance = token.balanceOf(address(this));
        if (balance <= held) revert NothingToStream();
        uint256 amount = balance - held;
        rateScaled = (amount * 1e18) / STREAM;
        committedScaled += rateScaled * STREAM;
        lastUpdate = block.timestamp;
        periodFinish = block.timestamp + STREAM;
        emit StreamStarted(amount);
    }

    function _accrue(address user) internal {
        uint256 end = block.timestamp < periodFinish ? block.timestamp : periodFinish;
        if (end > lastUpdate) {
            uint256 reward = rateScaled * (end - lastUpdate);
            uint256 supply = totalSupply();
            uint256 limit = MAX_RATE * (end - lastUpdate) * supply;
            if (reward > limit) {
                committedScaled -= reward - limit;
                reward = limit;
            }
            if (supply != 0) rewardPerShare += reward / supply;
            lastUpdate = end;
        }
        if (user != address(0)) {
            earnedScaled[user] += balanceOf(user) * (rewardPerShare - paidPerShare[user]);
            paidPerShare[user] = rewardPerShare;
        }
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) revert NonTransferable();
        super._update(from, to, value);
    }
}
