// Device approval and the daily limit, from the side of a thief who has a synced passkey or the unlocked phone.
import { assert } from "chai";
import { Contract, ZeroAddress, concat } from "ethers";
import { hashDeviceRequest } from "../frontend/src/lib/recovery";
import { Call, DAY, E18, MODE, PAID, Passkey, art, assertion, bal, buildOp, coder, deviceSignature, ep, fund, go, keyId, passkey, reverts, s, send, skip, w } from "./helpers";

describe("Devices and the daily limit", () => {
  let key: Passkey, phone: Passkey, user: string, acct: any;
  const self = (name: string, args: unknown[]): Call => [user, 0, acct.interface.encodeFunctionData(name, args)];
  const pay = (amount: bigint, to = w.bob.address): Call => [s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [to, amount])];
  const approve = (to: string, amount: bigint): Call => [s.token.target, 0, s.token.interface.encodeFunctionData("approve", [to, amount])];
  /** True if the operation's calls went through. Throws if the wallet refused the signature. */
  const run = async (calls: Call[], device = phone) => {
    const receipt = await send(await buildOp(key, calls, { mode: PAID, device }));
    for (const log of receipt.logs) {
      const event = log.address === ep.target ? ep.interface.parseLog(log) : null;
      if (event?.name === "UserOperationEvent") return event.args.success as boolean;
    }
    throw new Error("no result");
  };
  const request = async (device: Passkey, by = key, nonce?: bigint) =>
    acct.requestDevice(device.x, device.y, keyId(by), assertion(by, hashDeviceRequest(user, 31337, device, nonce ?? await acct.deviceNonce())));

  beforeEach(async () => {
    key = passkey();
    phone = passkey();
    user = await s.factory.addressOf(key.x, key.y, 0);
    acct = new Contract(user, art.PasskeyAccount.abi, w.mallory); // a stranger sends everything that is not signed
    await fund(user, 10_000n * E18);
    assert.isTrue(await run([self("approveDevice", [phone.x, phone.y]), pay(E18)]));
  });

  describe("devices", () => {
    it("refuses a stolen passkey on any device that is not approved", async () => {
      const thief = passkey();
      await reverts(send(await buildOp(key, [pay(E18)], { mode: PAID })), "AA24");
      await reverts(run([pay(E18)], thief), "AA24");
      // the thief's own signature under the approved phone's name
      const op = await buildOp(key, [pay(E18)], { mode: PAID, device: thief });
      const hash = await ep.getUserOpHash(op);
      op.signature = concat([keyId(key), keyId(phone), `0x${deviceSignature(hash, thief).slice(66)}`, assertion(key, hash)]);
      await reverts(send(op), "AA24");
      // an approved device without the passkey
      op.signature = concat([keyId(key), deviceSignature(hash, phone), assertion(thief, hash)]);
      await reverts(send(op), "AA24");
      assert.isTrue(await run([pay(E18)]));
    });

    it("adds a device at once when an approved one accepts", async () => {
      const laptop = passkey();
      await go(request(laptop));
      await reverts(run([pay(E18)], laptop), "AA22");
      assert.isTrue(await run([self("approveDevice", [laptop.x, laptop.y])]));
      assert.isTrue(await run([pay(E18)], laptop));
      assert.isTrue(await run([self("removeDevice", [keyId(phone)])], laptop));
      await reverts(run([pay(E18)]), "AA24");
      assert.isFalse(await run([self("removeDevice", [keyId(laptop)])], laptop)); // never the last one
    });

    it("adds a device after three days when every old one is lost", async () => {
      const laptop = passkey();
      await go(request(laptop));
      await skip(3 * DAY - 60);
      await reverts(run([pay(E18)], laptop), "AA22");
      await skip(61);
      assert.isTrue(await run([pay(E18)], laptop));
    });

    it("lets the owner block a request for good", async () => {
      const thief = passkey(), nonce = await acct.deviceNonce();
      await go(request(thief));
      assert.isTrue(await run([self("removeDevice", [keyId(thief)])]));
      await reverts(request(thief, key, nonce), "BadProof"); // the old request cannot be sent again
      await skip(4 * DAY);
      await reverts(run([pay(E18)], thief), "AA24");
    });

    it("accepts requests only from the wallet's own passkey, and only once there is a device", async () => {
      const stranger = passkey();
      await reverts(request(passkey(), stranger), "UnknownKey");
      const laptop = passkey(), proof = assertion(stranger, hashDeviceRequest(user, 31337, laptop, await acct.deviceNonce()));
      await reverts(acct.requestDevice(laptop.x, laptop.y, keyId(key), proof), "BadProof");
      await reverts(acct.approveDevice(laptop.x, laptop.y), "AccountUnauthorized");
      const fresh = passkey();
      await go(s.factory.create(fresh.x, fresh.y, 0));
      const other = acct.attach(await s.factory.addressOf(fresh.x, fresh.y, 0)) as any;
      await reverts(other.requestDevice(laptop.x, laptop.y, keyId(fresh), "0x"), "NoDevices");
    });

    it("holds at most eight", async () => {
      for (let i = 0; i < 7; i++) await go(request(passkey()));
      await reverts(request(passkey()), "TooManyKeys");
    });
  });

  describe("daily limit", () => {
    const LIMIT = 500n * E18;
    beforeEach(async () => assert.isTrue(await run([self("setDailyLimit", [LIMIT])])));

    it("stops at the limit, and starts again a day later", async () => {
      assert.isTrue(await run([pay(300n * E18)]));
      assert.isFalse(await run([pay(201n * E18)]));
      assert.isTrue(await run([pay(200n * E18)]));
      assert.equal((await acct.spentToday())[0], LIMIT); // fees do not count
      assert.isFalse(await run([pay(1n)]));
      await skip(DAY);
      assert.isTrue(await run([pay(LIMIT)]));
    });

    it("cannot be dodged with batches, nesting, approvals or burning", async () => {
      const mode = (calls: Call[]): Call => [user, 0, acct.interface.encodeFunctionData("execute", [MODE, coder.encode(["tuple(address,uint256,bytes)[]"], [calls])])];
      assert.isFalse(await run([pay(300n * E18), pay(300n * E18)]));
      assert.isFalse(await run([mode([pay(300n * E18)]), mode([pay(300n * E18)])]));
      assert.isFalse(await run([approve(w.mallory.address, 10_000n * E18)]));
      assert.isFalse(await run([mode([approve(w.mallory.address, 1n)])]));
      assert.isFalse(await run([[s.token.target, 0, s.token.interface.encodeFunctionData("burn", [501n * E18])]]));
      assert.isFalse(await run([self("setDailyLimit", [0]), pay(501n * E18)]));
      assert.isFalse(await run([self("setDailyLimit", [10_000n * E18]), pay(501n * E18)]));
      assert.isFalse(await run([self("queuePayment", [w.bob.address, 900n * E18]), self("sendQueued", [1])]));
      assert.equal(await s.token.allowance(user, w.mallory.address), 0n);
      assert.equal((await acct.spentToday())[0], 0n);
    });

    it("drops at once, rises after a day, and lets the owner take a rise back", async () => {
      assert.isTrue(await run([self("setDailyLimit", [1_000n * E18])]));
      assert.equal(await acct.dailyLimit(), LIMIT);
      assert.isTrue(await run([self("setDailyLimit", [LIMIT])])); // take it back
      await skip(2 * DAY);
      assert.equal(await acct.dailyLimit(), LIMIT);
      assert.isTrue(await run([self("setDailyLimit", [0])]));
      await skip(DAY + 1);
      assert.equal(await acct.dailyLimit(), 0n);
      assert.isTrue(await run([pay(5_000n * E18)]));
      assert.isTrue(await run([self("setDailyLimit", [E18])]));
      assert.equal(await acct.dailyLimit(), E18);
    });

    it("sends a larger payment after a day, once, to the address that was shown", async () => {
      assert.isTrue(await run([self("queuePayment", [w.bob.address, 5_000n * E18])]));
      assert.isFalse(await run([self("sendQueued", [1])]));
      await skip(DAY);
      const before = await bal(w.bob.address);
      assert.isTrue(await run([self("sendQueued", [1]), pay(LIMIT)])); // the day's own limit is untouched
      assert.equal(await bal(w.bob.address) - before, 5_500n * E18);
      assert.isFalse(await run([self("sendQueued", [1])]));
      assert.lengthOf(await acct.payments(), 0);
    });

    it("lets the owner cancel a waiting payment, and drops one that waited too long", async () => {
      assert.isTrue(await run([self("queuePayment", [w.mallory.address, 5_000n * E18]), self("queuePayment", [w.bob.address, E18])]));
      await reverts(acct.cancelPayment(1), "AccountUnauthorized");
      assert.isTrue(await run([self("cancelPayment", [1])]));
      await skip(DAY);
      assert.isFalse(await run([self("sendQueued", [1])]));
      await skip(8 * DAY);
      assert.isFalse(await run([self("sendQueued", [2])]));
      assert.isFalse(await run([self("queuePayment", [ZeroAddress, E18])]));
    });

    it("refuses any approval that stays open, and allows one that is used up", async () => {
      assert.isFalse(await run([approve(s.links.target as string, 10n * E18)]));
      assert.isTrue(await run([approve(s.links.target as string, 10n * E18), approve(s.links.target as string, 0n)]));
    });
  });
});
