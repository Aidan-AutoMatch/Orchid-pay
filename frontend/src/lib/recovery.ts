// Recovery words, and the exact messages that PasskeyAccount checks. Nothing here touches the browser or the network.
import { AbiCoder, Mnemonic, TypedDataEncoder, Wallet, concat, keccak256, toUtf8Bytes, zeroPadValue } from "ethers";
import type { PublicPoint } from "./passkey-data";

/** Names a passkey on chain. */
export const keyId = ({ x, y }: PublicPoint): string =>
  keccak256(AbiCoder.defaultAbiCoder().encode(["bytes32", "bytes32"], [x, y]));

/** Names a recovery key in the factory's list. */
export const recoveryId = (address: string): string => zeroPadValue(address, 32);

/** Twelve words that hold 128 random bits and a checksum. */
export const wordsFrom = (entropy: Uint8Array): string => Mnemonic.fromEntropy(entropy).phrase;

/**
 * The key behind the words, or null if they are mistyped. The label keeps it apart from the key that other crypto
 * wallets make from the same words, so typing them into one of those shows nothing.
 */
export function recoveryKey(words: string): Wallet | null {
  try {
    const { entropy } = Mnemonic.fromPhrase(words.trim().toLowerCase().split(/\s+/).join(" "));
    return new Wallet(keccak256(concat([toUtf8Bytes("Meridian recovery key v1"), entropy])));
  } catch {
    return null;
  }
}

const domain = (wallet: string, chainId: number) =>
  ({ name: "Meridian Wallet", version: "3", chainId, verifyingContract: wallet });

const PASSKEY_PROOF = { PasskeyProof: [{ name: "qx", type: "bytes32" }, { name: "qy", type: "bytes32" }] };
const KEY_PROOF = { RecoveryKeyProof: [{ name: "recoveryKey", type: "address" }] };
const START = {
  StartRecovery: [
    { name: "qx", type: "bytes32" }, { name: "qy", type: "bytes32" },
    { name: "dx", type: "bytes32" }, { name: "dy", type: "bytes32" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};

const DEVICE_REQUEST = {
  DeviceRequest: [{ name: "dx", type: "bytes32" }, { name: "dy", type: "bytes32" }, { name: "nonce", type: "uint256" }],
};

/** What the passkey signs to ask for a new device. */
export const hashDeviceRequest = (wallet: string, chainId: number, { x, y }: PublicPoint, nonce: bigint): string =>
  TypedDataEncoder.hash(domain(wallet, chainId), DEVICE_REQUEST, { dx: x, dy: y, nonce });

/** Six digits that both screens show, so the owner can tell their own new device from a thief's. */
export const deviceCode = (id: string): string => {
  const digits = (BigInt(id) % 1_000_000n).toString().padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
};

/** What a new passkey signs to join a wallet. */
export const hashPasskeyProof = (wallet: string, chainId: number, { x, y }: PublicPoint): string =>
  TypedDataEncoder.hash(domain(wallet, chainId), PASSKEY_PROOF, { qx: x, qy: y });

export const signKeyProof = (key: Wallet, wallet: string, chainId: number): Promise<string> =>
  key.signTypedData(domain(wallet, chainId), KEY_PROOF, { recoveryKey: key.address });

export const signRecovery = (
  key: Wallet, wallet: string, chainId: number, { x, y }: PublicPoint, device: PublicPoint,
  nonce: bigint, deadline: number,
): Promise<string> => key.signTypedData(domain(wallet, chainId), START, {
  qx: x, qy: y, dx: device.x, dy: device.y, nonce, deadline,
});
