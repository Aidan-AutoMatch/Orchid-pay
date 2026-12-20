// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {BasePaymaster} from "@account-abstraction/contracts/core/BasePaymaster.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {_packValidationData} from "@account-abstraction/contracts/core/Helpers.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IReferencePrice {
    function referencePrice() external view returns (uint256);
}

/// @notice Pays gas in ETH so users never hold it.
/// @dev paymasterData = mode(1) | validAfter(6) | validUntil(6) | day(4) | rate(16) | signature(65).
///      `rate` is MRD wei per ETH wei, scaled by 1e18. ERC-7562 bans TIMESTAMP, BASEFEE and ORIGIN during
///      validation, so the signed window must sit inside `day` and fee limits are stored values.
///
///      PAID     holds MRD for the maximum cost, then returns what was not used
///      ONBOARD  as PAID, but returns everything if the operation paid merchant fees worth four times its gas.
///               Three times per account, from a small separate daily budget.
///      EARNED   spends gas credit that the account's own purchases funded this month
///      No mode gives gas to an account that has not paid for it or bought something.
contract SponsorPaymaster is BasePaymaster, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint8 public constant PAID = 0;
    uint8 public constant ONBOARD = 1;
    uint8 public constant EARNED = 2;
    uint256 public constant ONBOARD_OPS = 3;
    /// @dev One person acting as payer, merchant and only staker loses at least 10% of a fee under any router
    ///      settings. A self-bundler keeps under 40% of the gas cost, so fees of four times that cost make
    ///      every fake purchase a loss.
    uint256 public constant FEE_MULTIPLE = 4;
    uint256 private constant MAX_POST_OP_GAS = 150_000;
    uint256 private constant DATA_LENGTH = 98;
    uint256 private constant POST_OP_GAS = 45_000;

    IERC20 public immutable token;
    address public immutable guardian;
    address public immutable factory;
    bytes32 public immutable accountCodeHash;
    address public signer;
    address public gasReserve;
    address public router;

    uint128 public maxCostPerOp = 0.0003 ether;
    uint128 public onboardPerDay = 0.1 ether;
    uint128 public fundedPerDay = 1 ether;
    /// @dev Bundlers keep the priority fee, any padding in preVerificationGas, and the EntryPoint's 10% penalty on
    ///      declared gas that goes unused. All are limited, or a user who is also the bundler turns sponsorship
    ///      into cash. The four values share one storage slot.
    uint64 public maxFeePerGas = 0.2 gwei;
    uint64 public maxPriorityFee = 0.002 gwei;
    uint64 public maxPreVerificationGas = 80_000;
    uint64 public maxCallGas = 500_000;

    mapping(uint256 day => uint256) public onboardSpend;
    mapping(uint256 day => uint256) public fundedSpend;
    mapping(address account => uint256) public onboardUsed;
    mapping(address account => uint256) public feesPaid;
    mapping(address account => mapping(uint256 month => uint256)) public credit;

    event SignerSet(address signer);
    event LimitsSet(uint128 maxCostPerOp, uint128 onboardPerDay, uint128 fundedPerDay);
    event FeeCapsSet(uint64 maxFeePerGas, uint64 maxPriorityFee, uint64 maxPreVerificationGas, uint64 maxCallGas);
    event GasPaid(address indexed account, uint8 mode, uint256 ethCost, uint256 mrdCharged);

    error BadData();
    error BadWindow();
    error BadRate();
    error BadAccount();
    error FeeTooHigh();
    error GasLimitTooHigh();
    error OpTooExpensive();
    error DailyCapReached();
    error QuotaUsed();
    error NoCredit();
    error NotGuardian();
    error NotRouter();
    error AlreadySet();

    constructor(
        IEntryPoint entryPoint_,
        IERC20 token_,
        address signer_,
        address guardian_,
        address implementation_,
        address factory_
    ) BasePaymaster(entryPoint_) {
        token = token_;
        signer = signer_;
        guardian = guardian_;
        factory = factory_;
        accountCodeHash = keccak256(
            abi.encodePacked(hex"363d3d373d3d3d363d73", implementation_, hex"5af43d82803e903d91602b57fd5bf3")
        );
    }

    /// @dev BasePaymaster uses two-step ownership. A timelock cannot accept without a full vote, which would
    ///      leave the deployer in control after launch, so the transfer completes in one step.
    function transferOwnership(address newOwner) public override onlyOwner {
        if (newOwner == address(0)) revert OwnableInvalidOwner(newOwner);
        _transferOwnership(newOwner);
    }

    function wire(address gasReserve_, address router_) external onlyOwner {
        if (gasReserve != address(0)) revert AlreadySet();
        gasReserve = gasReserve_;
        router = router_;
    }

    function setSigner(address signer_) external onlyOwner {
        signer = signer_;
        emit SignerSet(signer_);
    }

    /// @notice Emergency stop for a stolen signing key. Only governance can name a new signer.
    function revokeSigner() external {
        if (msg.sender != guardian) revert NotGuardian();
        signer = address(0);
        emit SignerSet(address(0));
    }

    function setLimits(uint128 maxCostPerOp_, uint128 onboardPerDay_, uint128 fundedPerDay_) external onlyOwner {
        maxCostPerOp = maxCostPerOp_;
        onboardPerDay = onboardPerDay_;
        fundedPerDay = fundedPerDay_;
        emit LimitsSet(maxCostPerOp_, onboardPerDay_, fundedPerDay_);
    }

    /// @notice The council can follow network fees quickly, inside fixed ceilings.
    function setFeeCaps(uint64 maxFee_, uint64 maxPriority_, uint64 maxPreVerification_, uint64 maxCallGas_) external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        if (maxFee_ > 2 gwei || maxPriority_ > 0.02 gwei || maxPreVerification_ > 300_000) revert FeeTooHigh();
        if (maxCallGas_ > 1_000_000) revert GasLimitTooHigh();
        maxFeePerGas = maxFee_;
        maxPriorityFee = maxPriority_;
        maxPreVerificationGas = maxPreVerification_;
        maxCallGas = maxCallGas_;
        emit FeeCapsSet(maxFee_, maxPriority_, maxPreVerification_, maxCallGas_);
    }

    /// @notice Records the gas share of a purchase. It expires with the 30-day month, so credit cannot be
    ///         stockpiled and used after the MRD price moves.
    function addCredit(address account, uint256 gasShare, uint256 fee) external {
        if (msg.sender != router) revert NotRouter();
        credit[account][block.timestamp / 30 days] += gasShare;
        feesPaid[account] += fee;
    }

    /// @notice Sends collected MRD to the auction that refills this paymaster.
    function sweep(uint256 amount) external nonReentrant {
        // Open prefunds settle inside handleOps, so a call there could take MRD still owed as a refund.
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        token.safeTransfer(gasReserve, amount);
    }

    /// @notice Lowest MRD rate accepted: half of the auction's reference. It stops a stolen key selling gas for nothing.
    function minRate() public view returns (uint256) {
        return 1e36 / (2 * IReferencePrice(gasReserve).referencePrice());
    }

    /// @notice The digest the risk service signs. It covers every field that affects cost or behaviour.
    function digest(PackedUserOperation calldata op, bytes calldata terms) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                address(this),
                op.sender,
                op.nonce,
                keccak256(op.initCode),
                keccak256(op.callData),
                op.accountGasLimits,
                op.preVerificationGas,
                op.gasFees,
                keccak256(op.paymasterAndData[:PAYMASTER_DATA_OFFSET]),
                keccak256(terms)
            )
        );
    }

    function _validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256 maxCost)
        internal override returns (bytes memory context, uint256 validationData)
    {
        bytes calldata data = op.paymasterAndData[PAYMASTER_DATA_OFFSET:];
        if (data.length != DATA_LENGTH) revert BadData();
        uint8 mode = uint8(data[0]);
        uint256 day = uint32(bytes4(data[13:17]));
        uint256 rate = uint128(bytes16(data[17:33]));
        _checkCost(op, maxCost);

        if (mode > EARNED) revert BadData();
        if (rate < minRate()) revert BadRate();
        if (mode != PAID) _checkAccount(op);
        if (mode == ONBOARD) {
            if (++onboardUsed[op.sender] > ONBOARD_OPS) revert QuotaUsed();
            if ((onboardSpend[day] += maxCost) > onboardPerDay) revert DailyCapReached();
        } else if ((fundedSpend[day] += maxCost) > fundedPerDay) {
            revert DailyCapReached();
        }

        uint256 held = (maxCost * rate) / 1e18;
        if (mode == EARNED) {
            uint256 available = credit[op.sender][day / 30];
            if (available < held) revert NoCredit();
            credit[op.sender][day / 30] = available - held;
        } else {
            token.safeTransferFrom(op.sender, address(this), held);
        }
        validationData = _checkTerms(op, data, day);
        context = abi.encode(op.sender, mode, day, maxCost, held, rate, feesPaid[op.sender]);
    }

    function _checkCost(PackedUserOperation calldata op, uint256 maxCost) internal view {
        uint256 priority = uint256(op.gasFees) >> 128;
        uint256 fee = uint128(uint256(op.gasFees));
        if (fee > maxFeePerGas || priority > maxPriorityFee || op.preVerificationGas > maxPreVerificationGas) {
            revert FeeTooHigh();
        }
        uint256 callGas = uint128(uint256(op.accountGasLimits));
        uint256 postOpGas = uint128(bytes16(op.paymasterAndData[PAYMASTER_POSTOP_GAS_OFFSET:PAYMASTER_DATA_OFFSET]));
        if (callGas > maxCallGas || postOpGas > MAX_POST_OP_GAS) revert GasLimitTooHigh();
        if (maxCost > maxCostPerOp) revert OpTooExpensive();
    }

    function _checkTerms(PackedUserOperation calldata op, bytes calldata data, uint256 day)
        internal view returns (uint256)
    {
        uint48 validAfter = uint48(bytes6(data[1:7]));
        uint48 validUntil = uint48(bytes6(data[7:13]));
        if (validAfter < day * 1 days || validUntil >= (day + 1) * 1 days || validUntil <= validAfter) revert BadWindow();
        (address recovered, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(digest(op, data[:33])), data[33:]);
        return _packValidationData(err != ECDSA.RecoverError.NoError || recovered != signer, validUntil, validAfter);
    }

    /// @dev Only genuine wallet clones, created by our factory, can use onboarding or credit.
    function _checkAccount(PackedUserOperation calldata op) internal view {
        if (op.sender.codehash != accountCodeHash) revert BadAccount();
        if (op.initCode.length != 0 && address(bytes20(op.initCode[:20])) != factory) revert BadAccount();
    }

    function _postOp(PostOpMode, bytes calldata context, uint256 actualGasCost, uint256 feePerGas) internal override {
        (address account, uint8 mode, uint256 day, uint256 maxCost, uint256 held, uint256 rate, uint256 feesBefore) =
            abi.decode(context, (address, uint8, uint256, uint256, uint256, uint256, uint256));
        uint256 cost = actualGasCost + POST_OP_GAS * feePerGas;
        if (cost > maxCost) cost = maxCost;
        uint256 charge = (cost * rate) / 1e18;
        if (mode == ONBOARD) {
            onboardSpend[day] -= maxCost - cost;
            // Checked after execution, so a purchase that reverts earns nothing.
            // The tip must also stay under a fifth of the gas price. When the base fee is very low, a larger tip
            // would hand a self-bundler most of the payment. BASEFEE is allowed here, unlike in validation.
            bool smallTip = feePerGas * 4 <= block.basefee * 5;
            if (smallTip && feesPaid[account] - feesBefore >= FEE_MULTIPLE * charge) charge = 0;
        } else {
            fundedSpend[day] -= maxCost - cost;
        }
        if (mode == EARNED) credit[account][day / 30] += held - charge;
        else if (held > charge) token.safeTransfer(account, held - charge);
        emit GasPaid(account, mode, cost, charge);
    }
}
