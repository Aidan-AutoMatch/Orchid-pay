// Backup passkeys and the offline recovery key, mostly from an attacker's side.
import { assert } from "chai";
import { Contract, HDNodeWallet, TypedDataDomain, TypedDataEncoder, Wallet, ZeroAddress, ZeroHash, zeroPadValue } from "ethers";
import { Call, DAY, E18, PAID, Passkey, art, assertion, bal, buildOp, ep, fund, go, keyId, now, passkey, provider, reverts, s, send, skip, w } from "./helpers";
import { hashPasskeyProof, keyId as appKeyId, recoveryId, recoveryKey, signKeyProof, signRecovery, wordsFrom } from "../frontend/src/lib/recovery";

const PASSKEY_PROOF = { PasskeyProof: [{ name: "qx", type: "bytes32" }, { name: "qy", type: "bytes32" }] };
const KEY_PROOF = { RecoveryKeyProof: [{ name: "recoveryKey", type: "address" }] };
const START = { StartRecovery: [{ name: "qx", type: "bytes32" }, { name: "qy", type: "bytes32" },
  { name: "dx", type: "bytes32" }, { name: "dy", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };

describe("Wallet recovery", () => {
  let first: Passkey, phone: Passkey, user: string, acct: any, key: HDNodeWallet;
  const domain = (wallet = user): TypedDataDomain => ({ name: "Meridian Wallet", version: "3", chainId: 31337, verifyingContract: wallet });
  const prove = (k: Passkey, wallet = user) =>
    assertion(k, TypedDataEncoder.hash(domain(wallet), PASSKEY_PROOF, { qx: k.x, qy: k.y }));
  const proveKey = (k: HDNodeWallet, wallet = user) => k.signTypedData(domain(wallet), KEY_PROOF, { recoveryKey: k.address });
  /** Sends a call from the wallet to itself, and fails if the inner call fails. */
  const own = async (name: string, args: unknown[], signWith?: Passkey) => {
    const call: Call = [user, 0, acct.interface.encodeFunctionData(name, args)];
    const receipt = await send(await buildOp(first, [call], { mode: PAID, signWith }));
    const done = receipt.logs.map((l: any) => { try { return ep.interface.parseLog(l); } catch { return null; } })
      .find((l: any) => l?.name === "UserOperationEvent");
    return done.args.success as boolean;
  };
  const add = (k: Passkey, signWith?: Passkey) => own("addKey", [k.x, k.y, prove(k)], signWith);
  const setKey = async (k: HDNodeWallet) => own("setRecoveryKey", [k.address, await proveKey(k)]);
  const start = async (k: Passkey, by = key, o: { deadline?: number; nonce?: bigint; proof?: string } = {}) => {
    const deadline = o.deadline ?? (await now()) + 3600;
    const signature = await by.signTypedData(domain(), START, { qx: k.x, qy: k.y, dx: phone.x, dy: phone.y, nonce: o.nonce ?? await acct.recoveryNonce(), deadline });
    return acct.startRecovery(k.x, k.y, phone.x, phone.y, o.proof ?? prove(k), deadline, signature);
  };
  const gift = (): Call[] => [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, E18])]];

  beforeEach(async () => {
    first = passkey();
    phone = passkey();
    key = Wallet.createRandom();
    await go(s.factory.create(first.x, first.y, 0));
    user = await s.factory.addressOf(first.x, first.y, 0);
    acct = new Contract(user, art.PasskeyAccount.abi, w.mallory); // a stranger sends everything that is not signed
    await fund(user, 1000n * E18);
  });

  describe("backup passkeys", () => {
    it("works after a day, not before, and then controls the wallet alone", async () => {
      const backup = passkey();
      assert.isTrue(await add(backup));
      assert.equal(await s.factory.walletOf(keyId(backup)), user);
      await reverts(buildOp(first, gift(), { mode: PAID, signWith: backup }).then((op) => send(op)), "AA22");
      await skip(DAY + 1);
      const before = await bal(w.bob.address);
      await send(await buildOp(first, gift(), { mode: PAID, signWith: backup }));
      assert.equal(await bal(w.bob.address) - before, E18);
      assert.isTrue(await own("removeKey", [keyId(first)], backup)); // the lost first device is shut out
      await reverts(buildOp(first, gift(), { mode: PAID }).then((op) => send(op)), "AA24");
    });

    it("refuses a key without its own proof, another wallet's proof, and repeats", async () => {
      const backup = passkey(), stranger = passkey();
      assert.isFalse(await own("addKey", [backup.x, backup.y, prove(stranger)]));
      assert.isFalse(await own("addKey", [backup.x, backup.y, prove(backup, w.bob.address)]));
      assert.isFalse(await own("addKey", [ZeroHash, ZeroHash, prove(backup)]));
      assert.isTrue(await add(backup));
      assert.isFalse(await add(backup));
      await reverts(acct.addKey(stranger.x, stranger.y, prove(stranger)), "AccountUnauthorized");
      await reverts(acct.removeKey(keyId(first)), "AccountUnauthorized");
    });

    it("never removes the last working key, and holds at most five", async () => {
      const backup = passkey();
      assert.isFalse(await own("removeKey", [keyId(first)]));
      await add(backup);
      assert.isFalse(await own("removeKey", [keyId(first)])); // the backup does not work yet
      for (let i = 0; i < 3; i++) assert.isTrue(await add(passkey()));
      assert.isFalse(await add(passkey()));
      assert.equal((await acct.keyIds()).length, 5);
      assert.isTrue(await own("removeKey", [keyId(backup)]));
      assert.equal(await s.factory.walletOf(keyId(backup)), ZeroAddress);
      assert.equal((await acct.keyIds()).length, 4);
    });

    it("cannot use one key's signature under another key's name", async () => {
      const backup = passkey();
      await add(backup);
      await skip(DAY + 1);
      const op = await buildOp(first, gift(), { mode: PAID, signWith: backup });
      op.signature = keyId(first) + op.signature.slice(66);
      await reverts(send(op), "AA24");
      op.signature = "0x1234";
      await reverts(send(op), "AA24");
    });
  });

  describe("recovery key", () => {
    beforeEach(async () => assert.isTrue(await setKey(key)));

    it("replaces every passkey after three days, with the same wallet and MRD", async () => {
      const next = passkey(), backup = passkey();
      await add(backup);
      const before = await bal(user);
      await go(start(next));
      await skip(3 * DAY - 60);
      await reverts(acct.finishRecovery(), "NotReady");
      await skip(61);
      await go(acct.finishRecovery());
      assert.equal(await bal(user), before);
      assert.deepEqual([...(await acct.keyIds())], [keyId(next)]);
      assert.equal(await s.factory.walletOf(keyId(next)), user);
      assert.equal(await s.factory.walletOf(keyId(backup)), ZeroAddress);
      assert.equal(await acct.recoveryKey(), ZeroAddress); // used once, then gone
      await reverts(buildOp(first, gift(), { mode: PAID }).then((op) => send(op)), "AA24");
      await send(await buildOp(first, gift(), { mode: PAID, signWith: next, device: phone }));
    });

    it("can be stopped by any passkey, which also retires the stolen key", async () => {
      const thief = passkey();
      await go(start(thief));
      assert.isTrue(await own("cancelRecovery", []));
      await skip(4 * DAY);
      await reverts(acct.finishRecovery(), "NoRecovery");
      await reverts(start(thief), "NoRecoveryKey");
      assert.equal(await s.factory.walletOf(zeroPadValue(key.address, 32)), ZeroAddress);
      assert.isTrue(await setKey(Wallet.createRandom())); // a new one works at once
    });

    it("cannot spend, add keys, or cancel anything by itself", async () => {
      await reverts(acct.connect(new Wallet(key.privateKey, provider)).cancelRecovery.staticCall(), "AccountUnauthorized");
      const op = await buildOp(first, gift(), { mode: PAID });
      op.signature = zeroPadValue(key.address, 32) + (await key.signMessage(await ep.getUserOpHash(op))).slice(2);
      await reverts(send(op), "AA24");
    });

    it("refuses wrong, replayed, late and mismatched requests", async () => {
      const next = passkey(), nonce = await acct.recoveryNonce();
      await reverts(start(next, Wallet.createRandom()), "BadProof");
      await reverts(start(next, key, { proof: prove(passkey()) }), "BadProof");
      await reverts(start(next, key, { deadline: (await now()) - 1 }), "Expired");
      await go(start(next));
      await own("cancelRecovery", []);
      await setKey(key);
      await reverts(start(next, key, { nonce }), "BadProof");
    });

    it("lapses if nobody finishes it within thirty days", async () => {
      await go(start(passkey()));
      await skip(34 * DAY);
      await reverts(acct.finishRecovery(), "Expired");
    });

    it("cannot be swapped quickly by someone who holds a passkey for a moment", async () => {
      const evil = Wallet.createRandom();
      assert.isTrue(await setKey(evil));
      assert.equal(await acct.recoveryKey(), key.address); // the old key still works
      await go(start(passkey()));
      await own("cancelRecoveryKeyChange", []);
      await skip(4 * DAY);
      assert.equal(await acct.recoveryKey(), key.address);
      assert.equal(await s.factory.walletOf(zeroPadValue(evil.address, 32)), ZeroAddress);
    });

    it("changes over after three days, and unlists the old key when next used", async () => {
      const next = Wallet.createRandom();
      await setKey(next);
      await skip(3 * DAY + 1);
      assert.equal(await acct.recoveryKey(), next.address);
      await reverts(start(passkey()), "BadProof");
      await go(start(passkey(), next));
      assert.isTrue(await own("setRecoveryKey", [ZeroAddress, "0x"]));
      assert.equal(await s.factory.walletOf(zeroPadValue(key.address, 32)), ZeroAddress);
    });
  });

  it("lets only real wallets write to the list, and nobody take a listed key", async () => {
    const id = keyId(passkey());
    await reverts(s.factory.connect(w.mallory).link(id, ZeroHash), "NotAnAccount");
    await reverts(s.factory.connect(w.mallory).unlink(id, await acct.salt()), "NotAnAccount");
    assert.isFalse(await own("setRecoveryKey", [key.address, await proveKey(key, w.bob.address)]));
    await reverts(s.account.initialize(first.x, first.y, ZeroHash), "InvalidInitialization");
    await reverts(acct.initialize(first.x, first.y, ZeroHash), "InvalidInitialization");
  });

  it("accepts exactly what the app signs, from words to a recovered wallet", async () => {
    const words = wordsFrom(new Uint8Array(16).map((_, i) => i * 7)), mine = recoveryKey(words)!, next = passkey();
    assert.equal(words.split(" ").length, 12);
    assert.equal(recoveryKey(`  ${words.toUpperCase().replaceAll(" ", "\n ")} `)?.address, mine.address);
    assert.notEqual(Wallet.fromPhrase(words).address, mine.address); // other wallet apps see nothing
    for (const bad of ["", "hello", words.split(" ").slice(1).join(" "), words.replace(/^\S+/, "zoo")]) assert.isNull(recoveryKey(bad));
    assert.equal(appKeyId(first), await acct.keyId(first.x, first.y));
    assert.isTrue(await own("setRecoveryKey", [mine.address, await signKeyProof(mine, user, 31337)]));
    assert.equal(await s.factory.walletOf(recoveryId(mine.address)), user);
    const deadline = (await now()) + 3600, proof = assertion(next, hashPasskeyProof(user, 31337, next));
    const signature = await signRecovery(mine, user, 31337, next, phone, await acct.recoveryNonce(), deadline);
    const receipt = await go(acct.startRecovery(next.x, next.y, phone.x, phone.y, proof, deadline, signature));
    await skip(3 * DAY + 1);
    const finish = await go(acct.finishRecovery());
    assert.equal(await s.factory.walletOf(appKeyId(next)), user);
    console.log(`      gas: start recovery ${receipt.gasUsed}, finish ${finish.gasUsed}`);
  });
});
