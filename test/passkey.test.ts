// Real passkeys answer in a slightly different form from the test helper: a DER signature, extra fields and sync flags.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { assert } from "chai";
import { concat, hexlify } from "ethers";
import { canSync, commonKey, encodeAssertion, personChecked, possibleKeys, readPublicKey, type Assertion } from "../frontend/src/lib/passkey-data";
import { verifyWebAuthn } from "../frontend/src/lib/webauthn";
import { PAID, buildOp, deviceSignature, ep, keyId, passkey, s, w, E18, fund, send } from "./helpers";

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest();

/** Answers like an iPhone: synced passkey (flags 0x1d), no counter, and an extra field after the origin. */
function answer(privateKey: KeyObject, challenge: Uint8Array, flags = 0x1d): Assertion {
  const clientData = Buffer.from(
    `{"type":"webauthn.get","challenge":"${Buffer.from(challenge).toString("base64url")}","origin":"https://wallet.example","crossOrigin":false}`,
  );
  const authData = Buffer.concat([sha(Buffer.from("wallet.example")), Buffer.from([flags, 0, 0, 0, 0])]);
  return { authData, clientData, signature: sign("sha256", Buffer.concat([authData, sha(clientData)]), privateKey) };
}

describe("passkey wallets", () => {
  it("signs in a form that the server and the wallet contract both accept", async () => {
    const key = passkey();
    const op = await buildOp(key, [], { mode: PAID });
    await fund(op.sender, 1_000n * E18);
    await send(op); // creates the wallet, so the contract can be asked directly
    const account = s.account.attach(op.sender) as any;
    for (let i = 0; i < 12; i++) { // enough to meet both the high and low form of s
      const hash = hexlify(randomBytes(32));
      const signature = encodeAssertion(answer(key.priv, Buffer.from(hash.slice(2), "hex")));
      assert.isTrue(verifyWebAuthn(hash, signature, key.x, key.y));
      const data = account.interface.encodeFunctionData("validateUserOp", [{ ...op, signature: concat([keyId(key), deviceSignature(hash), signature]) }, hash, 0]);
      assert.equal(BigInt(await w.alice.provider.send("eth_call", [{ from: ep.target, to: op.sender, data }, "latest"])), 0n);
    }
  });

  it("finds the public key again from two answers, and never settles on a wrong one", () => {
    for (let i = 0; i < 25; i++) {
      const key = passkey(), other = passkey();
      const [a, b, c] = [key, key, other].map((k) => possibleKeys(answer(k.priv, randomBytes(32))));
      assert.lengthOf(a, 2);
      assert.isTrue(a.some((k) => k.x === key.x && k.y === key.y));
      assert.deepEqual(commonKey(a, b), { x: key.x, y: key.y });
      assert.isNull(commonKey(a, c));
    }
    const same = possibleKeys(answer(passkey().priv, randomBytes(32)));
    assert.isNull(commonKey(same, same)); // one answer twice proves nothing
  });

  it("reads a new passkey's public key, and refuses other kinds", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = publicKey.export({ type: "spki", format: "der" }), jwk = publicKey.export({ format: "jwk" });
    const hex = (text: string) => hexlify(Buffer.from(text, "base64url"));
    assert.deepEqual(readPublicKey(spki), { x: hex(jwk.x!), y: hex(jwk.y!) });
    for (const type of [generateKeyPairSync("ed25519"), generateKeyPairSync("ec", { namedCurve: "secp256k1" })]) {
      assert.isNull(readPublicKey(type.publicKey.export({ type: "spki", format: "der" })));
    }
  });

  it("notices when nobody was checked, and when a passkey cannot sync", () => {
    const { priv } = passkey();
    const flags = (value: number) => answer(priv, randomBytes(32), value).authData;
    assert.isTrue(personChecked(flags(0x05)));
    assert.isFalse(personChecked(flags(0x01)));
    assert.isFalse(personChecked(flags(0x04)));
    assert.isFalse(personChecked(new Uint8Array(10)));
    assert.isTrue(canSync(flags(0x1d)));
    assert.isFalse(canSync(flags(0x05)));
  });
});
