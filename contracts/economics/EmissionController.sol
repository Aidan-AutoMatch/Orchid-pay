// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {MeridianToken} from "../core/MeridianToken.sol";

/// @notice Releases 400M MRD with a four-year half-life. Anyone may call `poke`.
/// @dev Governance can re-weight three fixed destinations. It cannot change the rate, amount or destinations.
contract EmissionController is AccessControl, ReentrancyGuardTransient {
    /// @dev Held by the timelock. No admin role is granted, so the holder is fixed at deployment.
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    uint256 public constant BUDGET = 400_000_000e18;
    uint256 public constant PERIOD = 30 days;
    /// @dev 1 - 2^(-30/1461), scaled by 1e18.
    uint256 public constant RATE = 14132191330736000;
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_WEIGHT = 6_000;

    MeridianToken public immutable token;
    address public immutable staking;
    address public immutable rebates;
    address public immutable gasReserve;
    uint256 public immutable start;

    uint256 public periodsDone;
    uint256 public emitted;
    uint16 public stakingBps = 4_000;
    uint16 public rebateBps = 4_000;

    event Emitted(uint256 indexed period, uint256 amount);
    event WeightsSet(uint16 stakingBps, uint16 rebateBps);

    error BadWeights();

    constructor(MeridianToken token_, address governance_, address staking_, address rebates_, address gasReserve_) {
        token = token_;
        _grantRole(GOVERNANCE_ROLE, governance_);
        staking = staking_;
        rebates = rebates_;
        gasReserve = gasReserve_;
        start = block.timestamp;
    }

    /// @notice Mints every elapsed period, at most `maxPeriods` per call.
    function poke(uint256 maxPeriods) external nonReentrant returns (uint256 total) {
        return _poke(maxPeriods);
    }

    function _poke(uint256 maxPeriods) internal returns (uint256 total) {
        uint256 due = (block.timestamp - start) / PERIOD;
        uint256 done = periodsDone;
        for (uint256 i; i < maxPeriods && done < due; ++i) {
            uint256 amount = ((BUDGET - emitted) * RATE) / 1e18;
            emitted += amount;
            total += amount;
            emit Emitted(++done, amount);
        }
        periodsDone = done;
        if (total == 0) return 0;
        uint256 toStaking = (total * stakingBps) / BPS;
        uint256 toRebates = (total * rebateBps) / BPS;
        token.mint(staking, toStaking);
        token.mint(rebates, toRebates);
        token.mint(gasReserve, total - toStaking - toRebates);
    }

    function setWeights(uint16 stakingBps_, uint16 rebateBps_) external nonReentrant onlyRole(GOVERNANCE_ROLE) {
        uint256 sum = uint256(stakingBps_) + rebateBps_;
        if (stakingBps_ > MAX_WEIGHT || rebateBps_ > MAX_WEIGHT || sum > BPS || BPS - sum > MAX_WEIGHT) revert BadWeights();
        // Settle elapsed periods first, so new weights never apply to past emission.
        _poke(type(uint256).max);
        stakingBps = stakingBps_;
        rebateBps = rebateBps_;
        emit WeightsSet(stakingBps_, rebateBps_);
    }
}
