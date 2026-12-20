// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MeridianToken} from "../core/MeridianToken.sol";

interface IGasCredit {
    function addCredit(address account, uint256 gasShare, uint256 fee) external;
}

/// @notice Merchant checkout. The merchant pays the fee; the payer sends exactly the quoted amount.
contract PaymentRouter is AccessControl, ReentrancyGuardTransient {
    /// @dev Held by the timelock. No admin role is granted, so the holder is fixed at deployment.
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    using SafeERC20 for MeridianToken;

    uint256 public constant BPS = 10_000;
    uint256 public constant EPOCH = 30 days;
    uint16 public constant MAX_FEE_BPS = 50;
    uint16 public constant MIN_BURN_BPS = 4_000;

    MeridianToken public immutable token;
    address public immutable gasReserve;
    address public immutable staking;
    IGasCredit public immutable paymaster;

    uint16 public feeBps = 30;
    uint16 public burnBps = 5_000;
    uint16 public gasBps = 3_000;

    mapping(uint256 epoch => uint256) public epochBurn;
    mapping(uint256 epoch => mapping(address merchant => uint256)) public merchantBurn;
    /// @notice MRD burned by each payer's purchases, which sets its community distribution share.
    mapping(uint256 epoch => mapping(address payer => uint256)) public payerBurn;

    event Paid(address indexed payer, address indexed merchant, bytes32 indexed invoice, uint256 amount, uint256 fee);
    event ParamsSet(uint16 feeBps, uint16 burnBps, uint16 gasBps);

    error BadParams();

    constructor(MeridianToken token_, address governance_, address gasReserve_, address staking_, IGasCredit paymaster_) {
        token = token_;
        _grantRole(GOVERNANCE_ROLE, governance_);
        gasReserve = gasReserve_;
        staking = staking_;
        paymaster = paymaster_;
    }

    function currentEpoch() public view returns (uint256) {
        return block.timestamp / EPOCH;
    }

    function pay(address merchant, uint256 amount, bytes32 invoice) external nonReentrant {
        uint256 fee = (amount * feeBps) / BPS;
        uint256 burned = (fee * burnBps) / BPS;
        uint256 gasShare = (fee * gasBps) / BPS;
        uint256 epoch = currentEpoch();
        epochBurn[epoch] += burned;
        merchantBurn[epoch][merchant] += burned;
        payerBurn[epoch][msg.sender] += burned;

        token.safeTransferFrom(msg.sender, merchant, amount - fee);
        token.burnFrom(msg.sender, burned);
        token.safeTransferFrom(msg.sender, gasReserve, gasShare);
        token.safeTransferFrom(msg.sender, staking, fee - burned - gasShare);
        // The payer can spend exactly the gas share this payment contributed, and only this month.
        paymaster.addCredit(msg.sender, gasShare, fee);
        emit Paid(msg.sender, merchant, invoice, amount, fee);
    }

    function setParams(uint16 feeBps_, uint16 burnBps_, uint16 gasBps_) external onlyRole(GOVERNANCE_ROLE) {
        if (feeBps_ > MAX_FEE_BPS || burnBps_ < MIN_BURN_BPS || uint256(burnBps_) + gasBps_ > BPS) revert BadParams();
        feeBps = feeBps_;
        burnBps = burnBps_;
        gasBps = gasBps_;
        emit ParamsSet(feeBps_, burnBps_, gasBps_);
    }
}
