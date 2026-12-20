// Checks a wallet signature on the server, with the same rules as PasskeyAccount on chain. A bad signature is refused
// before it costs a chain call.
import { createHash, createPublicKey, verify } from "node:crypto";
import { AbiCoder, getBytes, toBeHex } from "ethers";

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const PRESENT = 0x01, VERIFIED = 0x04, BACKUP_ALLOWED = 0x08, BACKED_UP = 0x10;

const base64url = (hex: string) => Buffer.from(getBytes(hex)).toString("base64url");

/** True if `signature` is this P-256 key's WebAuthn signature over the 32-byte `hash`. */
export function verifyWebAuthn(hash: string, signature: string, x: string, y: string): boolean {
  try {
    const [r, s, challengeAt, typeAt, authHex, clientData] = AbiCoder.defaultAbiCoder().decode(
      ["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"], signature,
    );
    const auth = Buffer.from(getBytes(authHex)), client = Buffer.from(clientData, "utf8");
    const has = (at: bigint, text: string) =>
      at <= BigInt(client.length) && client.subarray(Number(at), Number(at) + text.length).toString("latin1") === text;
    if (auth.length < 37) return false;
    if (!has(typeAt, '"type":"webauthn.get"') || !has(challengeAt, `"challenge":"${base64url(hash)}"`)) return false;
    const flags = auth[32];
    if (!(flags & PRESENT) || !(flags & VERIFIED) || (flags & BACKED_UP && !(flags & BACKUP_ALLOWED))) return false;
    if (BigInt(s) > ORDER / 2n) return false; // the contract accepts only the lower form
    const key = createPublicKey({
      format: "jwk",
      key: { kty: "EC", crv: "P-256", x: base64url(toBeHex(x, 32)), y: base64url(toBeHex(y, 32)) },
    });
    const message = Buffer.concat([auth, createHash("sha256").update(client).digest()]);
    return verify("sha256", message, { key, dsaEncoding: "ieee-p1363" }, Buffer.concat([getBytes(r), getBytes(s)]));
  } catch {
    return false; // malformed input
  }
}
