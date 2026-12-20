// Reads what a passkey returns. Nothing here touches the browser, so the tests can run it.
import { AbiCoder, getBytes, hexlify, sha256, toBeHex } from "ethers";
import { p256 } from "@noble/curves/p256";

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const PRESENT = 0x01, VERIFIED = 0x04, BACKUP_ALLOWED = 0x08;

/** The part of a WebAuthn answer that matters here. `signature` is in DER form. */
export interface Assertion {
  authData: Uint8Array;
  clientData: Uint8Array;
  signature: Uint8Array;
}

export interface PublicPoint { x: string; y: string }

/** True if the device checked the person with a face, a fingerprint or a screen lock. The contract insists on it. */
export const personChecked = (authData: Uint8Array) =>
  authData.length >= 37 && (authData[32] & PRESENT) !== 0 && (authData[32] & VERIFIED) !== 0;

/** True if the passkey can sync to the owner's other devices. */
export const canSync = (authData: Uint8Array) => authData.length >= 37 && (authData[32] & BACKUP_ALLOWED) !== 0;

/** Packs a passkey's answer the way PasskeyAccount reads it. */
export function encodeAssertion({ authData, clientData, signature }: Assertion): string {
  const { r, s } = p256.Signature.fromDER(signature);
  const text = new TextDecoder().decode(clientData);
  return AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
    // The contract accepts only the lower of the two possible forms of s.
    [toBeHex(r, 32), toBeHex(s > ORDER / 2n ? ORDER - s : s, 32), text.indexOf('"challenge"'), text.indexOf('"type"'), authData, text],
  );
}

/**
 * The public keys that could have made this signature. There are nearly always two. A passkey never tells its public
 * key again after it is made, so this is how a wallet is found on a new device without keeping a list on a server.
 */
export function possibleKeys({ authData, clientData, signature }: Assertion): PublicPoint[] {
  const { r, s } = p256.Signature.fromDER(signature);
  const signed = getBytes(sha256(new Uint8Array([...authData, ...getBytes(sha256(clientData))])));
  const keys: PublicPoint[] = [];
  for (const side of [0, 1]) {
    try {
      const point = new p256.Signature(r, s).addRecoveryBit(side).recoverPublicKey(signed).toRawBytes(false);
      keys.push({ x: hexlify(point.slice(1, 33)), y: hexlify(point.slice(33, 65)) });
    } catch { /* no key on this side */ }
  }
  return keys;
}

/** The only key in both lists. Two answers from one passkey share just its real key. */
export function commonKey(a: PublicPoint[], b: PublicPoint[]): PublicPoint | null {
  const both = a.filter((key) => b.some((other) => other.x === key.x && other.y === key.y));
  return both.length === 1 ? both[0] : null;
}

/** Reads the key a browser reports for a new passkey: a fixed P-256 header, then the point. */
export function readPublicKey(spki: Uint8Array): PublicPoint | null {
  const header = "0x3059301306072a8648ce3d020106082a8648ce3d03010703420004";
  if (spki.length !== 91 || hexlify(spki.slice(0, 27)) !== header) return null;
  return { x: hexlify(spki.slice(27, 59)), y: hexlify(spki.slice(59)) };
}
