// The rules that protect the web app's relayer and faucet. The server code runs here without Next.js.
import { assert } from "chai";
import { AbiCoder, concat, dataSlice, parseUnits, toBeHex } from "ethers";
import { clientBucket } from "../frontend/src/lib/client-ip";
import { LIMITS, checkOperation, checkSponsorData, gasPrice, operationGasPrice } from "../frontend/src/lib/policy";
import { DailyBudget, RateLimitError, RateLimiter } from "../frontend/src/lib/rate-limit";
import type { UserOp as WireOp } from "../frontend/src/lib/types";
import { hashUserOp, packPair } from "../frontend/src/lib/userop";
import { verifyWebAuthn } from "../frontend/src/lib/webauthn";
import { PAID, buildOp, coder, ep, passkey, s, w, E18, fund, send, type UserOp } from "./helpers";

const wire = (op: UserOp): WireOp => ({ ...op, nonce: String(op.nonce), preVerificationGas: String(op.preVerificationGas) });
const CAP = parseUnits("0.1", "gwei");

describe("relayer: rate limits", () => {
  it("allows the limit, then refuses until the oldest hit leaves the window", () => {
    let now = 1_000;
    const limiter = new RateLimiter(100, () => now);
    const rule = { key: "a", limit: 2, windowMs: 10_000 };
    limiter.take(rule);
    now = 5_000;
    limiter.take(rule);
    try {
      limiter.take(rule);
      assert.fail("the third hit was allowed");
    } catch (error) {
      assert.instanceOf(error, RateLimitError);
      assert.equal((error as RateLimitError).retryAfterSeconds, 6);
    }
    now = 11_000;
    limiter.take(rule);
    assert.throws(() => limiter.take(rule), RateLimitError);
    limiter.take({ ...rule, key: "b" });
  });

  it("counts against every rule or none, and can take a hit back once", () => {
    const limiter = new RateLimiter(100, () => 1_000);
    const ip = { key: "ip", limit: 2, windowMs: 1_000 }, wallet = { key: "wallet", limit: 1, windowMs: 1_000 };
    const release = limiter.take(ip, wallet);
    assert.throws(() => limiter.take(ip, wallet), RateLimitError);
    limiter.take(ip); // the refused call did not use up the second IP hit
    assert.throws(() => limiter.take(ip), RateLimitError);
    release();
    release();
    limiter.take(ip, wallet);
    assert.throws(() => limiter.take(ip), RateLimitError);
  });

  it("refuses new callers when memory is full, instead of forgetting old ones", () => {
    let now = 1_000;
    const limiter = new RateLimiter(2, () => now);
    const rule = (key: string) => ({ key, limit: 1, windowMs: 1_000 });
    limiter.take(rule("a"));
    limiter.take(rule("b"));
    assert.throws(() => limiter.take(rule("c")), RateLimitError);
    assert.throws(() => limiter.take(rule("a")), RateLimitError);
    now = 2_500;
    limiter.take(rule("c"));
  });

  it("stops at the daily ETH budget, corrects to the real cost, and resets the next day", () => {
    let now = 0;
    const budget = new DailyBudget(() => now);
    const settle = budget.reserve(60n, 100n);
    assert.throws(() => budget.reserve(41n, 100n), RateLimitError);
    settle(10n);
    settle(0n); // a second correction does nothing
    assert.equal(budget.spent, 10n);
    const late = budget.reserve(90n, 100n);
    now = 86_400_000;
    assert.equal(budget.spent, 0n);
    late(5n); // yesterday's correction must not change today
    assert.equal(budget.spent, 0n);
  });

  it("gives testnet stricter limits than local work", () => {
    assert.isBelow(LIMITS.baseSepolia.faucetPerIp.limit, LIMITS.local.faucetPerIp.limit);
    assert.isTrue(LIMITS.baseSepolia.relayBudget < LIMITS.local.relayBudget);
  });
});

describe("relayer: client address", () => {
  it("ignores addresses that the caller could have made up", () => {
    assert.equal(clientBucket("1.1.1.1", 0), "shared");
    assert.equal(clientBucket("6.6.6.6, 1.1.1.1", 1), "1.1.1.1");
    assert.equal(clientBucket("6.6.6.6, 1.1.1.1, 10.0.0.1", 2), "1.1.1.1");
    for (const bad of [null, "", "junk", "1.1.1.1, junk"]) assert.equal(clientBucket(bad, 1), "shared");
    assert.equal(clientBucket("1.1.1.1", 2), "shared");
  });

  it("treats an IPv6 /64 block as one caller", () => {
    const home = clientBucket("2001:db8:1:2::1", 1);
    assert.equal(home, "2001:db8:1:2::/64");
    assert.equal(clientBucket("2001:0DB8:1:2:ffff:1:2:3", 1), home);
    assert.notEqual(clientBucket("2001:db8:1:3::1", 1), home);
    assert.equal(clientBucket("::1", 1), "0:0:0:0::/64");
    assert.equal(clientBucket("::ffff:1.2.3.4", 1), "1.2.3.4");
  });
});

describe("relayer: gas price cap", () => {
  it("never offers more than the cap, and stops when the network costs more", () => {
    assert.equal(gasPrice(5_000_000n, CAP).maxFeePerGas, 12_000_000n);
    assert.equal(gasPrice(90_000_000n, CAP).maxFeePerGas, CAP);
    assert.throws(() => gasPrice(CAP, CAP), /too high/);
  });

  it("refuses an operation that would repay the relayer less than it spends", async () => {
    const op = wire(await buildOp(passkey(), [], { mode: PAID, maxFee: 10_000_000n }));
    assert.equal(operationGasPrice(op, 5_000_000n, CAP).maxFeePerGas, 10_000_000n);
    assert.throws(() => operationGasPrice(op, 9_000_000n, CAP), /expired/);
  });
});

describe("relayer: operation checks", () => {
  it("reads the wallet's keys from a first operation", async () => {
    const key = passkey();
    const created = checkOperation(wire(await buildOp(key, [], { mode: PAID })), s.factory.target);
    assert.deepEqual(created, { x: key.x, y: key.y, index: 0n });
  });

  it("refuses bad shapes, foreign factories and unusual gas", async () => {
    const good = wire(await buildOp(passkey(), [], { mode: PAID }));
    const factory = s.factory.target;
    const changes: Partial<Record<keyof WireOp, unknown>>[] = [
      { sender: "0x1" }, { sender: 5 }, { nonce: "-1" }, { nonce: 1 }, { callData: "0x1" }, { callData: `0x${"00".repeat(4_097)}` },
      { initCode: "0x1234" }, { initCode: concat([w.mallory.address, good.initCode.replace(/^0x.{40}/, "0x")]) },
      { accountGasLimits: packPair(900_001n, 400_000n) }, { accountGasLimits: packPair(900_000n, 480_001n) },
      { preVerificationGas: "0" }, { preVerificationGas: "50001" },
      { gasFees: packPair(0n, 10_000_000n) }, { gasFees: packPair(2_000_000n, 1_000_000n) }, { gasFees: packPair(2_000_000n, 200_000_001n) },
    ];
    checkOperation(good, factory);
    for (const change of changes) {
      assert.throws(() => checkOperation({ ...good, ...change } as WireOp, factory), Error, undefined, JSON.stringify(change).slice(0, 80));
    }
    assert.throws(() => checkOperation(undefined, factory));
  });

  it("accepts only this app's paymaster and gas settings", async () => {
    const op = wire(await buildOp(passkey(), [], { mode: PAID }));
    checkSponsorData(op, s.paymaster.target);
    assert.throws(() => checkSponsorData(op, w.mallory.address), /paymaster/);
    assert.throws(() => checkSponsorData({ ...op, paymasterAndData: "0x" }, s.paymaster.target));
    const padded = wire(await buildOp(passkey(), [], { mode: PAID, postOpGas: 150_000 }));
    assert.throws(() => checkSponsorData(padded, s.paymaster.target), /paymaster/);
  });
});

describe("relayer: wallet signature", () => {
  const signed = async () => {
    const key = passkey();
    const op = await buildOp(key, [], { mode: PAID });
    await fund(op.sender, 1_000n * E18);
    const hash = hashUserOp(wire(op), ep.target, 31337);
    const answer = dataSlice(op.signature, 128); // without the key ids and the device's part
    return { key, op, hash, answer };
  };
  const edit = (signature: string, change: (parts: any[]) => void): string => {
    const types = ["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"];
    const parts = AbiCoder.defaultAbiCoder().decode(types, signature).toArray();
    change(parts);
    return coder.encode(types, parts);
  };
  const onChain = async (hash: string, signature: string, op: UserOp) => {
    const id = dataSlice(op.signature, 0, 128);
    const account = s.account.attach(op.sender) as any;
    // validateUserOp returns 0 for a good signature and 1 for a bad one. Only the EntryPoint may call it.
    const data = account.interface.encodeFunctionData("validateUserOp", [{ ...op, signature: concat([id, signature]) }, hash, 0]);
    return BigInt(await w.alice.provider.send("eth_call", [{ from: ep.target, to: op.sender, data }, "latest"])) === 0n;
  };

  it("agrees with the wallet contract on good and bad signatures", async () => {
    const { key, op, hash, answer } = await signed();
    await send(op); // creates the wallet, so the contract can be asked directly
    const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const flag = (value: number) => (p: any[]) => { p[4] = `${p[4].slice(0, 66)}${value.toString(16).padStart(2, "0")}${p[4].slice(68)}`; };
    const cases: [string, string, boolean][] = [
      ["good", answer, true],
      ["high s", edit(answer, (p) => { p[1] = toBeHex(order - BigInt(p[1]), 32); }), false],
      ["wrong r", edit(answer, (p) => { p[0] = toBeHex(BigInt(p[0]) ^ 1n, 32); }), false],
      ["user not verified", edit(answer, flag(1)), false],
      ["user not present", edit(answer, flag(4)), false],
      ["wrong challenge position", edit(answer, (p) => { p[2] = 0n; }), false],
      ["wrong type position", edit(answer, (p) => { p[3] = 10_000n; }), false],
      ["wrong type", edit(answer, (p) => { p[5] = p[5].replace("webauthn.get", "webauthn.new"); }), false],
    ];
    for (const [name, signature, expected] of cases) {
      assert.equal(verifyWebAuthn(hash, signature, key.x, key.y), expected, `server: ${name}`);
      assert.equal(await onChain(hash, signature, op), expected, `contract: ${name}`);
    }
  });

  it("refuses another key, another message and malformed input", async () => {
    const { key, hash, answer } = await signed(), other = passkey();
    assert.isTrue(verifyWebAuthn(hash, answer, key.x, key.y));
    assert.isFalse(verifyWebAuthn(hash, answer, other.x, other.y));
    assert.isFalse(verifyWebAuthn(toBeHex(BigInt(hash) ^ 1n, 32), answer, key.x, key.y));
    for (const junk of ["0x", "0x1234", `0x${"ff".repeat(400)}`]) assert.isFalse(verifyWebAuthn(hash, junk, key.x, key.y));
    assert.isFalse(verifyWebAuthn(hash, answer, toBeHex(1, 32), toBeHex(1, 32))); // not a point on the curve
  });
});
