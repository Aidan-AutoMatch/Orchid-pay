// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IGasCredit {
    function addCredit(address account, uint256 gasShare, uint256 fee) external;
}

/// @notice Shop checkout for dollars. The merchant pays a small fee and the payer sends exactly the quoted amount.
/// @dev Same interface as PaymentRouter, which the app already uses, but nothing is burned: a dollar fee has no
///      reason to be destroyed. The fee splits between the gas reserve, which pays for users' network fees, and a
///      collector. The payer gets credit with the paymaster for the gas share, as before.
contract DollarRouter is AccessControl, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @dev Held by governance. No admin role is granted, so the holder is fixed at deployment.
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    uint256 public constant BPS = 10_000;
    uint16 public constant MAX_FEE_BPS = 50;

    IERC20 public immutable token;
    address public immutable gasReserve;
    address public immutable collector;
    IGasCredit public immutable paymaster;

    uint16 public feeBps = 30;
    /// @notice Share of the fee that goes to the gas reserve.
    uint16 public gasBps = 3_000;

    event Paid(address indexed payer, address indexed merchant, bytes32 indexed invoice, uint256 amount, uint256 fee);
    event ParamsSet(uint16 feeBps, uint16 gasBps);

    error BadParams();

    constructor(IERC20 token_, address governance_, address gasReserve_, address collector_, IGasCredit paymaster_) {
        token = token_;
        _grantRole(GOVERNANCE_ROLE, governance_);
        gasReserve = gasReserve_;
        collector = collector_;
        paymaster = paymaster_;
    }

    /// @notice Always zero. Kept so the app can read the same terms from either router.
    function burnBps() external pure returns (uint16) {
        return 0;
    }

    function pay(address merchant, uint256 amount, bytes32 invoice) external nonReentrant {
        uint256 fee = (amount * feeBps) / BPS;
        uint256 gasShare = (fee * gasBps) / BPS;
        token.safeTransferFrom(msg.sender, merchant, amount - fee);
        token.safeTransferFrom(msg.sender, gasReserve, gasShare);
        token.safeTransferFrom(msg.sender, collector, fee - gasShare);
        // The payer can spend exactly the gas share this payment contributed, and only this month.
        paymaster.addCredit(msg.sender, gasShare, fee);
        emit Paid(msg.sender, merchant, invoice, amount, fee);
    }

    function setParams(uint16 feeBps_, uint16 gasBps_) external onlyRole(GOVERNANCE_ROLE) {
        if (feeBps_ > MAX_FEE_BPS || gasBps_ > BPS) revert BadParams();
        feeBps = feeBps_;
        gasBps = gasBps_;
        emit ParamsSet(feeBps_, gasBps_);
    }
}
