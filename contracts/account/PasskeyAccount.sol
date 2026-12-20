// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC7579Utils, Execution} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {PasskeyFactory} from "./PasskeyFactory.sol";

/// @notice ERC-4337 account that needs a passkey and an approved device, with a daily limit and an offline recovery key.
/// @dev A passkey can sync through a cloud account, so it alone is not enough: each device also signs with a key that
///      never leaves it. Until the first device is approved, which the app does in the first operation, the passkey is
///      enough. The recovery key can never spend. It can only start a recovery, which takes three days and which the
///      owner can stop. Every change that would help a thief is delayed, and every change that stops one is immediate.
///      A signature is keyId(32), deviceId(32), the device's r(32) and s(32), then an ABI-encoded WebAuthnAuth.
contract PasskeyAccount is Account, EIP712, ERC7821, Initializable {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_KEYS = 5;
    uint256 public constant MAX_DEVICES = 8;
    uint256 public constant MAX_PAYMENTS = 10;
    uint256 public constant KEY_DELAY = 1 days;
    uint256 public constant DEVICE_DELAY = 3 days;
    uint256 public constant LIMIT_DELAY = 1 days;
    uint256 public constant PAYMENT_DELAY = 1 days;
    uint256 public constant PAYMENT_WINDOW = 7 days;
    uint256 public constant RECOVERY_DELAY = 3 days;
    /// @dev A recovery that nobody finishes in this time lapses, so an old one cannot surprise the owner later.
    uint256 public constant RECOVERY_WINDOW = 30 days;

    bytes32 private constant PASSKEY_PROOF = keccak256("PasskeyProof(bytes32 qx,bytes32 qy)");
    bytes32 private constant RECOVERY_KEY_PROOF = keccak256("RecoveryKeyProof(address recoveryKey)");
    bytes32 private constant DEVICE_REQUEST = keccak256("DeviceRequest(bytes32 dx,bytes32 dy,uint256 nonce)");
    bytes32 private constant START_RECOVERY =
        keccak256("StartRecovery(bytes32 qx,bytes32 qy,bytes32 dx,bytes32 dy,uint256 nonce,uint256 deadline)");

    struct Key {
        bytes32 qx;
        bytes32 qy;
        /// @dev Zero for a key that worked from the start.
        uint48 activeAt;
    }

    struct KeySet {
        mapping(bytes32 id => Key) keys;
        bytes32[] ids;
    }

    /// @dev A payment above the daily limit. It waits, so the owner can cancel it.
    struct Payment {
        uint256 id;
        address to;
        uint128 amount;
        uint48 readyAt;
    }

    IEntryPoint private immutable _entryPoint;
    IERC20 public immutable token;
    address public immutable paymaster;

    PasskeyFactory public factory;
    uint48 public recoveryReadyAt;
    bytes32 public salt;
    KeySet private _passkeys;
    KeySet private _devices;
    uint256 public deviceNonce;

    address private _recoveryKey;
    address private _nextRecoveryKey;
    uint48 private _nextRecoveryKeyAt;

    bytes32 public pendingX;
    bytes32 public pendingY;
    bytes32 public pendingDeviceX;
    bytes32 public pendingDeviceY;
    uint256 public recoveryNonce;

    /// @dev Zero means no limit.
    uint256 private _limit;
    uint256 private _nextLimit;
    uint48 private _nextLimitAt;
    uint48 private _windowStart;
    uint256 private _spent;
    Payment[] private _payments;
    uint256 private _paymentCount;
    /// @dev MRD that waiting payments sent in this transaction. It does not count against the limit.
    uint256 private transient _waited;

    event KeyAdded(bytes32 indexed id, uint256 activeAt);
    event KeyRemoved(bytes32 indexed id);
    event DeviceAdded(bytes32 indexed id, uint256 activeAt);
    event DeviceRemoved(bytes32 indexed id);
    event DailyLimitSet(uint256 limit, uint256 activeAt);
    event PaymentQueued(uint256 indexed id, address indexed to, uint256 amount, uint256 readyAt);
    event PaymentSent(uint256 indexed id);
    event PaymentCancelled(uint256 indexed id);
    event RecoveryKeySet(address recoveryKey, uint256 activeAt);
    event RecoveryStarted(bytes32 qx, bytes32 qy, uint256 readyAt);
    event RecoveryCancelled();
    event RecoveryFinished(bytes32 qx, bytes32 qy);

    error InvalidKey();
    error KeyExists();
    error UnknownKey();
    error TooManyKeys();
    error LastKey();
    error BadProof();
    error Expired();
    error NoRecoveryKey();
    error NoRecovery();
    error NotReady();
    error NoDevices();
    error OverDailyLimit();
    error OpenApproval();
    error UnknownPayment();
    error TooManyPayments();
    error BadPayment();

    constructor(IEntryPoint entryPoint_, IERC20 token_, address paymaster_) EIP712("Meridian Wallet", "3") {
        _entryPoint = entryPoint_;
        token = token_;
        paymaster = paymaster_;
        _disableInitializers(); // the implementation has no keys, so nobody controls it
    }

    function initialize(bytes32 qx, bytes32 qy, bytes32 salt_) external initializer {
        factory = PasskeyFactory(msg.sender);
        salt = salt_;
        _addPasskey(qx, qy, 0);
        // Without this, an account with no free operations left could never approve gas payment in MRD.
        // The paymaster only pulls MRD inside an operation this account has signed.
        token.approve(paymaster, type(uint256).max);
    }

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    // ---- Passkeys

    function keyId(bytes32 qx, bytes32 qy) public pure returns (bytes32) {
        return keccak256(abi.encode(qx, qy));
    }

    function keyIds() external view returns (bytes32[] memory) {
        return _passkeys.ids;
    }

    /// @notice A key's public point and the time it starts to work. All zero if the account does not have it.
    function keyOf(bytes32 id) external view returns (bytes32 qx, bytes32 qy, uint256 activeAt) {
        Key storage key = _passkeys.keys[id];
        return (key.qx, key.qy, key.activeAt);
    }

    /// @notice Adds a backup passkey, which starts to work in a day. `proof` is its own signature for this account.
    function addKey(bytes32 qx, bytes32 qy, bytes calldata proof) external onlyEntryPointOrSelf {
        _checkPasskeyProof(qx, qy, proof);
        _addPasskey(qx, qy, uint48(block.timestamp + KEY_DELAY));
        factory.link(keyId(qx, qy), salt);
    }

    /// @notice Removes a passkey at once, so a lost one can be shut out quickly.
    function removeKey(bytes32 id) external onlyEntryPointOrSelf {
        _remove(_passkeys, id);
        factory.unlink(id, salt);
        emit KeyRemoved(id);
    }

    // ---- Devices

    function deviceIds() external view returns (bytes32[] memory) {
        return _devices.ids;
    }

    function deviceOf(bytes32 id) external view returns (bytes32 dx, bytes32 dy, uint256 activeAt) {
        Key storage device = _devices.keys[id];
        return (device.qx, device.qy, device.activeAt);
    }

    /// @notice Asks to add a device. Anyone may send it, because a device that cannot spend yet has nothing to pay with.
    ///         It works after three days, or as soon as an approved device accepts it.
    /// @param id The passkey that signed the request.
    function requestDevice(bytes32 dx, bytes32 dy, bytes32 id, bytes calldata signature) external {
        // With no device yet, the passkey can approve one directly. A waiting one would lock the owner out.
        if (_devices.ids.length == 0) revert NoDevices();
        Key storage key = _passkeys.keys[id];
        if (key.qx == 0) revert UnknownKey();
        if (key.activeAt > block.timestamp) revert NotReady();
        // The nonce stops an old request from being sent again after the owner blocked it.
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(DEVICE_REQUEST, dx, dy, deviceNonce++)));
        if (!_signedByPasskey(digest, signature, key.qx, key.qy)) revert BadProof();
        _addDevice(dx, dy, uint48(block.timestamp + DEVICE_DELAY));
    }

    /// @notice Approves a device that asked, or adds one directly. It works at once.
    function approveDevice(bytes32 dx, bytes32 dy) external onlyEntryPointOrSelf {
        bytes32 id = keyId(dx, dy);
        Key storage device = _devices.keys[id];
        if (device.qx == 0) {
            _addDevice(dx, dy, 0);
        } else {
            if (device.activeAt <= block.timestamp) revert KeyExists();
            device.activeAt = 0;
            emit DeviceAdded(id, 0);
        }
    }

    /// @notice Blocks a device that asked, or removes one. The last working device stays, because without any the
    ///         passkey alone would be enough again.
    function removeDevice(bytes32 id) external onlyEntryPointOrSelf {
        _remove(_devices, id);
        emit DeviceRemoved(id);
    }

    // ---- Daily limit

    /// @notice The most MRD that can leave in one day, not counting network fees. Zero means no limit.
    function dailyLimit() public view returns (uint256) {
        return _limitChangeIsDue() ? _nextLimit : _limit;
    }

    /// @notice A higher limit that is still waiting. The time is zero if there is none.
    function nextDailyLimit() external view returns (uint256 limit, uint256 activeAt) {
        if (_nextLimitAt > block.timestamp) return (_nextLimit, _nextLimitAt);
    }

    /// @notice MRD already sent in the current day, and when that day ends. The day starts with its first payment.
    function spentToday() public view returns (uint256 spent, uint256 resetsAt) {
        uint256 end = uint256(_windowStart) + 1 days;
        if (block.timestamp < end) return (_spent, end);
    }

    /// @notice Turning the limit on or lowering it works at once. Raising it or turning it off (zero) takes a day.
    ///         Setting the current limit again cancels a change that is waiting.
    function setDailyLimit(uint256 limit) external onlyEntryPointOrSelf {
        uint256 current = dailyLimit();
        _limit = current;
        delete _nextLimit;
        delete _nextLimitAt;
        if (current == 0 || (limit != 0 && limit <= current)) {
            _limit = limit;
            emit DailyLimitSet(limit, block.timestamp);
        } else {
            _nextLimit = limit;
            _nextLimitAt = uint48(block.timestamp + LIMIT_DELAY);
            emit DailyLimitSet(limit, _nextLimitAt);
        }
    }

    function payments() external view returns (Payment[] memory) {
        return _payments;
    }

    /// @notice Schedules a payment of any size. It can be sent after a day, and until then the owner can cancel it.
    function queuePayment(address to, uint128 amount) external onlyEntryPointOrSelf {
        if (to == address(0) || to == address(this) || amount == 0) revert BadPayment();
        if (_payments.length == MAX_PAYMENTS) revert TooManyPayments();
        uint256 id = ++_paymentCount;
        uint48 readyAt = uint48(block.timestamp + PAYMENT_DELAY);
        _payments.push(Payment(id, to, amount, readyAt));
        emit PaymentQueued(id, to, amount, readyAt);
    }

    function sendQueued(uint256 id) external onlyEntryPointOrSelf {
        Payment memory payment = _takePayment(id);
        if (block.timestamp < payment.readyAt) revert NotReady();
        if (block.timestamp > payment.readyAt + PAYMENT_WINDOW) revert Expired();
        _waited += payment.amount;
        token.safeTransfer(payment.to, payment.amount);
        emit PaymentSent(id);
    }

    function cancelPayment(uint256 id) external onlyEntryPointOrSelf {
        _takePayment(id);
        emit PaymentCancelled(id);
    }

    /// @dev Everything the account does passes through here. The limit counts the fall in the MRD balance, so it
    ///      covers every way to send. An approval that stays open could be used later to get around it, so none may.
    function execute(bytes32 mode, bytes calldata executionData) public payable override {
        uint256 balance = token.balanceOf(address(this));
        uint256 waited = _waited;
        super.execute(mode, executionData);
        Execution[] calldata calls = ERC7579Utils.decodeBatch(executionData);
        for (uint256 i; i < calls.length; ++i) {
            bytes calldata data = calls[i].callData;
            if (calls[i].target != address(token) || data.length < 36 || bytes4(data) != IERC20.approve.selector) continue;
            address spender = address(uint160(uint256(bytes32(data[4:36]))));
            if (spender != paymaster && token.allowance(address(this), spender) != 0) revert OpenApproval();
        }
        uint256 expected = token.balanceOf(address(this)) + (_waited - waited);
        if (expected < balance) _countSpending(balance - expected);
    }

    // ---- Recovery key

    function recoveryKey() public view returns (address) {
        return _keyChangeIsDue() ? _nextRecoveryKey : _recoveryKey;
    }

    /// @notice The replacement that is still waiting, and when it takes over. The time is zero if there is none.
    function nextRecoveryKey() external view returns (address key, uint256 activeAt) {
        if (_nextRecoveryKeyAt > block.timestamp) return (_nextRecoveryKey, _nextRecoveryKeyAt);
    }

    /// @notice Sets the first recovery key at once. Replacing or removing one (zero) takes three days, so that a thief
    ///         with a passkey for a moment cannot quietly swap it. `proof` is the new key's signature for this account.
    function setRecoveryKey(address key, bytes calldata proof) external onlyEntryPointOrSelf {
        _settleRecoveryKey();
        if (key != address(0)) {
            bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(RECOVERY_KEY_PROOF, key)));
            if (!_signedBy(key, digest, proof)) revert BadProof();
        }
        if (key == _recoveryKey) revert KeyExists();
        _dropNextRecoveryKey();
        if (key != address(0)) factory.link(_linkId(key), salt);
        if (_recoveryKey == address(0)) {
            _recoveryKey = key;
            emit RecoveryKeySet(key, block.timestamp);
        } else {
            _nextRecoveryKey = key;
            _nextRecoveryKeyAt = uint48(block.timestamp + RECOVERY_DELAY);
            emit RecoveryKeySet(key, _nextRecoveryKeyAt);
        }
    }

    /// @notice Keeps the current recovery key after all.
    function cancelRecoveryKeyChange() external onlyEntryPointOrSelf {
        _settleRecoveryKey();
        _dropNextRecoveryKey();
        emit RecoveryKeySet(_recoveryKey, block.timestamp);
    }

    // ---- Recovery

    /// @notice Starts replacing every passkey with a new one. Anyone may send it, so the owner needs no ETH.
    /// @param dx The device that the owner is using. It becomes the only approved one.
    /// @param proof The new passkey's own signature for this account.
    /// @param signature The recovery key's signature over the new passkey, the device, the nonce and the deadline.
    function startRecovery(
        bytes32 qx,
        bytes32 qy,
        bytes32 dx,
        bytes32 dy,
        bytes calldata proof,
        uint256 deadline,
        bytes calldata signature
    ) external {
        address key = recoveryKey();
        if (key == address(0)) revert NoRecoveryKey();
        if (block.timestamp > deadline) revert Expired();
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(START_RECOVERY, qx, qy, dx, dy, recoveryNonce++, deadline)));
        if (!_signedBy(key, digest, signature)) revert BadProof();
        _checkPoint(dx, dy);
        _checkPasskeyProof(qx, qy, proof);
        pendingX = qx;
        pendingY = qy;
        pendingDeviceX = dx;
        pendingDeviceY = dy;
        recoveryReadyAt = uint48(block.timestamp + RECOVERY_DELAY);
        emit RecoveryStarted(qx, qy, recoveryReadyAt);
    }

    /// @notice Stops a recovery. It also drops the recovery key, because someone else must have it. A new one can be set
    ///         straight away.
    function cancelRecovery() external onlyEntryPointOrSelf {
        if (recoveryReadyAt == 0) revert NoRecovery();
        _clearRecovery();
        emit RecoveryCancelled();
    }

    /// @notice Completes a recovery after three days. The new passkey and device are then the only ones, and the used
    ///         recovery key is dropped.
    function finishRecovery() external {
        uint256 readyAt = recoveryReadyAt;
        if (readyAt == 0) revert NoRecovery();
        if (block.timestamp < readyAt) revert NotReady();
        if (block.timestamp > readyAt + RECOVERY_WINDOW) revert Expired();
        (bytes32 qx, bytes32 qy) = (pendingX, pendingY);
        (bytes32 dx, bytes32 dy) = (pendingDeviceX, pendingDeviceY);
        _clearRecovery();
        for (uint256 i = _passkeys.ids.length; i != 0; --i) {
            bytes32 id = _takeLast(_passkeys);
            factory.unlink(id, salt);
            emit KeyRemoved(id);
        }
        for (uint256 i = _devices.ids.length; i != 0; --i) {
            emit DeviceRemoved(_takeLast(_devices));
        }
        _addPasskey(qx, qy, 0);
        _addDevice(dx, dy, 0);
        factory.link(keyId(qx, qy), salt);
        emit RecoveryFinished(qx, qy);
    }

    // ---- Signatures

    /// @dev Returns the key's start time instead of comparing it, because ERC-7562 bans TIMESTAMP during validation.
    ///      The EntryPoint then refuses a key that is still waiting.
    function _validateUserOp(PackedUserOperation calldata op, bytes32 hash, bytes calldata signature)
        internal view override returns (uint256)
    {
        (bool valid, uint48 activeAt) = _checkSignature(_signableUserOpHash(op, hash), signature);
        return ERC4337Utils.packValidationData(valid, activeAt, 0);
    }

    function _rawSignatureValidation(bytes32 hash, bytes calldata signature) internal view override returns (bool) {
        (bool valid, uint48 activeAt) = _checkSignature(hash, signature);
        return valid && activeAt <= block.timestamp;
    }

    /// @return The answer, and the time from which both the passkey and the device work.
    function _checkSignature(bytes32 hash, bytes calldata signature) private view returns (bool, uint48) {
        if (signature.length < 128) return (false, 0);
        Key storage key = _passkeys.keys[bytes32(signature[:32])];
        if (key.qx == 0 || !_signedByPasskey(hash, signature[128:], key.qx, key.qy)) return (false, 0);
        uint48 activeAt = key.activeAt;
        if (_devices.ids.length == 0) return (true, activeAt);
        Key storage device = _devices.keys[bytes32(signature[32:64])];
        if (device.qx == 0) return (false, 0);
        bytes32 message = sha256(abi.encodePacked(hash)); // browsers always hash what they sign
        bool signed =
            P256.verify(message, bytes32(signature[64:96]), bytes32(signature[96:128]), device.qx, device.qy);
        return (signed, activeAt > device.activeAt ? activeAt : device.activeAt);
    }

    function _signedByPasskey(bytes32 hash, bytes calldata signature, bytes32 qx, bytes32 qy) private view returns (bool) {
        (bool decoded, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature);
        return decoded && WebAuthn.verify(abi.encodePacked(hash), auth, qx, qy);
    }

    function _signedBy(address key, bytes32 digest, bytes calldata signature) private pure returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && signer == key;
    }

    /// @dev Proves that the passkey exists, works with this contract, and that its holder chose this account.
    function _checkPasskeyProof(bytes32 qx, bytes32 qy, bytes calldata proof) private view {
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(PASSKEY_PROOF, qx, qy)));
        if (!_signedByPasskey(digest, proof, qx, qy)) revert BadProof();
    }

    // ---- Storage

    function _checkPoint(bytes32 x, bytes32 y) private pure {
        if (x == 0 || !P256.isValidPublicKey(x, y)) revert InvalidKey();
    }

    function _add(KeySet storage set, bytes32 x, bytes32 y, uint48 activeAt, uint256 max) private returns (bytes32 id) {
        _checkPoint(x, y);
        id = keyId(x, y);
        if (set.keys[id].qx != 0) revert KeyExists();
        if (set.ids.length == max) revert TooManyKeys();
        set.keys[id] = Key(x, y, activeAt);
        set.ids.push(id);
    }

    function _addPasskey(bytes32 qx, bytes32 qy, uint48 activeAt) private {
        emit KeyAdded(_add(_passkeys, qx, qy, activeAt, MAX_KEYS), activeAt);
    }

    function _addDevice(bytes32 dx, bytes32 dy, uint48 activeAt) private {
        emit DeviceAdded(_add(_devices, dx, dy, activeAt, MAX_DEVICES), activeAt);
    }

    /// @dev Keeps at least one key that already works.
    function _remove(KeySet storage set, bytes32 id) private {
        if (set.keys[id].qx == 0) revert UnknownKey();
        delete set.keys[id];
        uint256 count = set.ids.length;
        bool oneWorks;
        uint256 at;
        for (uint256 i; i < count; ++i) {
            if (set.ids[i] == id) at = i;
            else if (set.keys[set.ids[i]].activeAt <= block.timestamp) oneWorks = true;
        }
        if (!oneWorks) revert LastKey();
        set.ids[at] = set.ids[count - 1];
        set.ids.pop();
    }

    function _takeLast(KeySet storage set) private returns (bytes32 id) {
        id = set.ids[set.ids.length - 1];
        delete set.keys[id];
        set.ids.pop();
    }

    function _limitChangeIsDue() private view returns (bool) {
        return _nextLimitAt != 0 && _nextLimitAt <= block.timestamp;
    }

    function _countSpending(uint256 amount) private {
        uint256 limit = dailyLimit();
        if (limit == 0) return;
        (uint256 spent, uint256 resetsAt) = spentToday();
        if (resetsAt == 0) _windowStart = uint48(block.timestamp);
        spent += amount;
        if (spent > limit) revert OverDailyLimit();
        _spent = spent;
    }

    function _takePayment(uint256 id) private returns (Payment memory payment) {
        uint256 count = _payments.length;
        for (uint256 i; i < count; ++i) {
            if (_payments[i].id != id) continue;
            payment = _payments[i];
            _payments[i] = _payments[count - 1];
            _payments.pop();
            return payment;
        }
        revert UnknownPayment();
    }

    function _keyChangeIsDue() private view returns (bool) {
        return _nextRecoveryKeyAt != 0 && _nextRecoveryKeyAt <= block.timestamp;
    }

    /// @dev Writes a replacement that has finished waiting.
    function _settleRecoveryKey() private {
        if (!_keyChangeIsDue()) return;
        _unlinkRecoveryKey(_recoveryKey);
        _recoveryKey = _nextRecoveryKey;
        delete _nextRecoveryKey;
        delete _nextRecoveryKeyAt;
    }

    function _dropNextRecoveryKey() private {
        _unlinkRecoveryKey(_nextRecoveryKey);
        delete _nextRecoveryKey;
        delete _nextRecoveryKeyAt;
    }

    function _clearRecovery() private {
        _unlinkRecoveryKey(_recoveryKey);
        delete _recoveryKey;
        _dropNextRecoveryKey();
        delete pendingX;
        delete pendingY;
        delete pendingDeviceX;
        delete pendingDeviceY;
        delete recoveryReadyAt;
    }

    function _unlinkRecoveryKey(address key) private {
        if (key != address(0)) factory.unlink(_linkId(key), salt);
    }

    function _linkId(address key) private pure returns (bytes32) {
        return bytes32(uint256(uint160(key)));
    }

    function _erc7821AuthorizedExecutor(address caller, bytes32 mode, bytes calldata executionData)
        internal view override returns (bool)
    {
        return caller == address(_entryPoint) || super._erc7821AuthorizedExecutor(caller, mode, executionData);
    }
}
