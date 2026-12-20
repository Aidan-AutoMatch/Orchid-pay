// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @notice Sends MRD by link. The sender's browser makes a one-time key, locks MRD against its address and puts
///         the key in the link. The recipient signs their wallet address with that key, and any relayer submits it.
/// @dev The sender also locks a relay fee in MRD, which pays whoever submits the claim. A relayer that runs a
///      passkey account through SponsorPaymaster therefore needs no ETH, and neither does the recipient.
///      Anyone who sees the link can claim it, so a link must be treated like cash.
contract ClaimableLinks is AccessControl, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open,
        Claimed,
        Refunded
    }

    /// @dev One storage slot. The lifetime supply of 1e27 fits in 96 bits.
    struct Link {
        uint96 amount;
        uint96 relayFee;
        uint56 expiresAt;
        Status status;
    }

    /// @param relayer The only address that may submit the claim, or zero for anyone.
    /// @param minBonus The claim fails unless it pays at least this bonus. It stops a relayer from dropping the bonus.
    struct Claim {
        address sender;
        address claimAddress;
        address destination;
        address relayer;
        uint256 minBonus;
    }

    /// @dev Held by the timelock. No admin role is granted, so each holder is fixed at deployment.
    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");
    bytes32 public constant COUNCIL_ROLE = keccak256("COUNCIL_ROLE");
    bytes32 public constant CLAIM_TYPEHASH = keccak256(
        "Claim(address sender,address claimAddress,address destination,address relayer,uint256 minBonus)"
    );
    bytes32 public constant BONUS_TYPEHASH =
        keccak256("Bonus(address sender,address claimAddress,address destination,uint256 deadline)");
    uint256 public constant MIN_DURATION = 1 hours;
    uint256 public constant MAX_DURATION = 365 days;
    uint256 public constant MAX_BONUS = 200e18;
    uint256 public constant MAX_DAILY_BONUS = 100_000e18;

    IERC20 public immutable token;
    /// @notice Risk service key that approves welcome bonuses. Zero means bonuses are off.
    address public bonusSigner;
    uint256 public bonusAmount = 20e18;
    /// @notice The most that bonuses can cost in one day, even if the risk service is fooled or its key is stolen.
    uint256 public bonusPerDay = 10_000e18;
    uint256 public bonusesPerSenderPerDay = 5;
    /// @notice MRD that belongs to open links. Bonuses and withdrawals can never use it.
    uint256 public totalLocked;

    /// @dev Keyed by sender, so nobody can block a link by registering its address first.
    mapping(address sender => mapping(address claimAddress => Link)) public links;
    mapping(address account => bool) public welcomed;
    mapping(uint256 day => uint256) public bonusSpent;
    mapping(address sender => mapping(uint256 day => uint256)) public senderBonuses;

    event LinkCreated(
        address indexed sender, address indexed claimAddress, uint256 amount, uint256 relayFee, uint256 expiresAt
    );
    event LinkClaimed(
        address indexed sender, address indexed claimAddress, address indexed destination, uint256 amount, uint256 bonus
    );
    event LinkRefunded(address indexed sender, address indexed claimAddress, uint256 amount);
    event BonusSignerSet(address signer);
    event BonusSet(uint256 amount, uint256 perDay, uint256 perSenderPerDay);
    event BonusWithdrawn(address indexed to, uint256 amount);

    error BadAmount();
    error BadDuration();
    error BadClaimAddress();
    error BadDestination();
    error BadSignature();
    error BonusTooLow();
    error LinkExists();
    error LinkNotOpen();
    error LinkExpired();
    error LinkNotExpired();
    error WrongRelayer();
    error OverLimit();

    constructor(IERC20 token_, address governance_, address council_, address bonusSigner_)
        EIP712("Meridian ClaimableLinks", "1")
    {
        token = token_;
        bonusSigner = bonusSigner_;
        _grantRole(GOVERNANCE_ROLE, governance_);
        _grantRole(COUNCIL_ROLE, council_);
    }

    /// @notice Locks `amount` for the recipient plus `relayFee` for whoever submits the claim.
    /// @param claimAddress Address of the one-time key. A sender can never use the same one twice.
    function create(address claimAddress, uint96 amount, uint96 relayFee, uint56 expiresAt) external nonReentrant {
        if (claimAddress == address(0)) revert BadClaimAddress();
        if (amount == 0) revert BadAmount();
        if (expiresAt < block.timestamp + MIN_DURATION || expiresAt > block.timestamp + MAX_DURATION) {
            revert BadDuration();
        }
        Link storage link = links[msg.sender][claimAddress];
        if (link.status != Status.None) revert LinkExists();
        links[msg.sender][claimAddress] = Link(amount, relayFee, expiresAt, Status.Open);
        uint256 total = uint256(amount) + relayFee;
        totalLocked += total;
        token.safeTransferFrom(msg.sender, address(this), total);
        emit LinkCreated(msg.sender, claimAddress, amount, relayFee, expiresAt);
    }

    /// @notice Pays an open link to the signed destination, and the relay fee to the caller.
    /// @param signature The one-time key's signature over `c`.
    /// @param bonusDeadline Last second at which the risk service's approval is valid.
    /// @param bonusSignature The risk service's approval, or empty to claim without a bonus.
    function claim(Claim calldata c, bytes calldata signature, uint256 bonusDeadline, bytes calldata bonusSignature)
        external
        nonReentrant
    {
        Link storage link = links[c.sender][c.claimAddress];
        if (link.status != Status.Open) revert LinkNotOpen();
        if (block.timestamp >= link.expiresAt) revert LinkExpired();
        if (c.relayer != address(0) && c.relayer != msg.sender) revert WrongRelayer();
        if (c.destination == address(0) || c.destination == address(this) || c.destination == address(token)) {
            revert BadDestination();
        }
        if (!_signedBy(c.claimAddress, hashClaim(c), signature)) revert BadSignature();

        uint256 amount = link.amount;
        uint256 relayFee = link.relayFee;
        link.status = Status.Claimed;
        uint256 bonus = _takeBonus(c, bonusDeadline, bonusSignature);
        if (bonus < c.minBonus) revert BonusTooLow();
        totalLocked -= amount + relayFee;

        token.safeTransfer(c.destination, amount + bonus);
        if (relayFee != 0) token.safeTransfer(msg.sender, relayFee);
        emit LinkClaimed(c.sender, c.claimAddress, c.destination, amount, bonus);
    }

    /// @notice Returns an expired link's MRD, relay fee included. Anyone may call it, but only the sender is paid.
    function refund(address sender, address claimAddress) external nonReentrant {
        Link storage link = links[sender][claimAddress];
        if (link.status != Status.Open) revert LinkNotOpen();
        if (block.timestamp < link.expiresAt) revert LinkNotExpired();
        link.status = Status.Refunded;
        uint256 total = uint256(link.amount) + link.relayFee;
        totalLocked -= total;
        token.safeTransfer(sender, total);
        emit LinkRefunded(sender, claimAddress, total);
    }

    /// @notice MRD available for bonuses. Transfer MRD to this contract to fund it.
    function bonusPool() public view returns (uint256) {
        return token.balanceOf(address(this)) - totalLocked;
    }

    function hashClaim(Claim calldata c) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(CLAIM_TYPEHASH, c.sender, c.claimAddress, c.destination, c.relayer, c.minBonus))
        );
    }

    function hashBonus(address sender, address claimAddress, address destination, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(BONUS_TYPEHASH, sender, claimAddress, destination, deadline)));
    }

    function setBonusSigner(address signer) external onlyRole(GOVERNANCE_ROLE) {
        bonusSigner = signer;
        emit BonusSignerSet(signer);
    }

    /// @notice Emergency stop for a stolen risk service key. Links keep working without bonuses.
    function revokeBonusSigner() external onlyRole(COUNCIL_ROLE) {
        bonusSigner = address(0);
        emit BonusSignerSet(address(0));
    }

    function setBonus(uint256 amount, uint256 perDay, uint256 perSenderPerDay) external onlyRole(GOVERNANCE_ROLE) {
        if (amount > MAX_BONUS || perDay > MAX_DAILY_BONUS) revert OverLimit();
        bonusAmount = amount;
        bonusPerDay = perDay;
        bonusesPerSenderPerDay = perSenderPerDay;
        emit BonusSet(amount, perDay, perSenderPerDay);
    }

    /// @notice Takes back unused bonus money. MRD locked in links is out of reach.
    function withdrawBonus(address to, uint256 amount) external nonReentrant onlyRole(GOVERNANCE_ROLE) {
        if (amount > bonusPool()) revert OverLimit();
        token.safeTransfer(to, amount);
        emit BonusWithdrawn(to, amount);
    }

    /// @dev Returns zero instead of failing, so a bonus problem never blocks the recipient's own money. The limits
    ///      bound the loss but cannot tell people from bots: only the risk service's approval does that.
    function _takeBonus(Claim calldata c, uint256 deadline, bytes calldata signature) private returns (uint256) {
        address signer = bonusSigner;
        uint256 amount = bonusAmount;
        if (signer == address(0) || amount == 0 || welcomed[c.destination] || block.timestamp > deadline) return 0;
        uint256 day = block.timestamp / 1 days;
        if (senderBonuses[c.sender][day] >= bonusesPerSenderPerDay) return 0;
        if (bonusSpent[day] + amount > bonusPerDay || amount > bonusPool()) return 0;
        if (!_signedBy(signer, hashBonus(c.sender, c.claimAddress, c.destination, deadline), signature)) return 0;
        welcomed[c.destination] = true;
        senderBonuses[c.sender][day]++;
        bonusSpent[day] += amount;
        return amount;
    }

    function _signedBy(address signer, bytes32 digest, bytes calldata signature) private pure returns (bool) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == signer;
    }
}
