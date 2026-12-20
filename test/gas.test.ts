import { assert } from "chai";
import { ethers, parseEther, id, toQuantity } from "ethers";
import { Call, DAY, E18, EARNED, PAID, PERIOD, Passkey, RATE, art, asGov, bal, buildOp, ep, fund, go, now, passkey, payCalls, provider, reverts, rpc, s, send, setMap, skip, stakeFor, w } from "./helpers";

describe("Gas abstraction", () => {
  it("a brand-new passkey user with no ETH pays a merchant in one operation", async () => {
    const key = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 1530n * E18);
    const op = await buildOp(key, await payCalls(w.merchant.address, 1500n * E18), { maxFee: 10n ** 7n });
    const r = await send(op);
    assert.strictEqual(await provider.getBalance(user), 0n);
    assert.strictEqual(await bal(user), 30n * E18); // the whole hold came back: gas was free
    assert.strictEqual(await bal(w.merchant.address), (1500n * E18 * 997n) / 1000n);
    await fund(user, 100n * E18);
    const r2 = await send(await buildOp(key, await payCalls(w.merchant.address, 100n * E18)));
    console.log(`      gas: first payment with account creation ${r.gasUsed}, next payment ${r2.gasUsed}`);
  });
  it("sends tokens from a brand-new wallet with zero ETH, and takes the gas in MRD", async () => {
    const key = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 100n * E18);
    assert.strictEqual(await provider.getCode(user), "0x");
    assert.strictEqual(await provider.getBalance(user), 0n);
    const deposit: bigint = await ep.balanceOf(s.paymaster.target);
    const transfer = (amount: bigint): Call[] => [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, amount])]];
    await send(await buildOp(key, transfer(60n * E18), { mode: PAID, maxFee: 2n * 10n ** 7n }));
    await send(await buildOp(key, transfer(30n * E18), { mode: PAID, maxFee: 2n * 10n ** 7n }));
    const left = await bal(user), charged = await bal(s.paymaster.target);
    assert.strictEqual(await bal(w.bob.address), 90n * E18); // the recipient gets the exact amount
    assert.strictEqual(left + charged, 10n * E18);
    assert.ok(charged > 0n && charged < 2n * E18, `gas cost ${charged}`);
    assert.strictEqual(await provider.getBalance(user), 0n);
    assert.ok((await ep.balanceOf(s.paymaster.target)) < deposit); // the paymaster paid the ETH
  });
  it("refuses a signed operation that is sent twice", async () => {
    const key = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await go(s.factory.create(key.x, key.y, 0));
    await fund(user, 100n * E18);
    const op = await buildOp(key, [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, E18])]], { mode: PAID });
    await send(op);
    await reverts(send(op), "AA25");
    assert.strictEqual(await bal(w.bob.address), E18);
  });
  it("rejects another passkey, and edits made after the risk service signed", async () => {
    const key = passkey(), other = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 100n * E18);
    const calls = await payCalls(w.merchant.address, E18);
    await reverts(send(await buildOp(key, calls, { signWith: other })), "AA24");
    await reverts(send(await buildOp(key, calls, { tamper: (o) => { o.preVerificationGas += 1n; } })), "AA34");
  });
  it("makes gas free for three purchases, then uses earned credit, and otherwise charges MRD", async () => {
    const key = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 5000n * E18);
    const low = { maxFee: 10n ** 7n };
    const shop = await payCalls(w.merchant.address, 1400n * E18);
    const gift: Call[] = [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, 0])]];
    let before = await bal(user);
    for (let i = 0; i < 3; i++) await send(await buildOp(key, shop, low));
    assert.strictEqual(before - (await bal(user)), 4200n * E18);
    await skip(2 * DAY);
    await reverts(send(await buildOp(key, shop, low)), "QuotaUsed");

    const month = Math.floor((await now()) / PERIOD);
    await fund(user, 1n); before = await bal(user);
    await send(await buildOp(key, gift, { mode: PAID, ...low }));
    const gas = before - (await bal(user));
    assert.ok(gas > 0n && gas < E18, `paid ${gas}`);
    assert.strictEqual(await bal(s.paymaster.target), gas);

    const other = passkey();
    const poor = await s.factory.addressOf(other.x, other.y, 0);
    await fund(poor, 2000n * E18);
    await send(await buildOp(other, shop, low));
    const now2 = Math.floor((await now()) / PERIOD), earned = await s.paymaster.credit(poor, now2);
    assert.strictEqual(earned, (1400n * E18 * 30n * 3n) / 100_000n); // 30% of the 0.30% fee
    before = await bal(poor);
    const tiny = { mode: EARNED, maxFee: 10n ** 6n, priority: 10n ** 6n };
    await send(await buildOp(other, gift, tiny), 10n ** 6n);
    assert.strictEqual(await bal(poor), before);
    assert.ok((await s.paymaster.credit(poor, now2)) < earned);
    await skip(PERIOD);
    await reverts(send(await buildOp(other, gift, tiny), 10n ** 6n), "NoCredit");
  });
});

describe("Attack: gas paymaster drain", () => {
  const newUser = async () => {
    const key = passkey();
    await go(s.factory.create(key.x, key.y, 0));
    return [key, await s.factory.addressOf(key.x, key.y, 0)];
  };
  const gift = (): Call[] => [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, 0])]];
  // Everything is valued in MRD at RATE. The attacker is user, merchant and bundler at once.
  async function selfBundle(key: Passkey, user: string, calls: Call[]) {
    const base = 10_000_000n, worth = async () => (await bal(user)) + (await bal(w.mallory.address));
    const op = await buildOp(key, calls, { pvg: 80_000n, priority: 2_000_000n, maxFee: 12_000_000n, callGas: 500_000n, postOpGas: 150_000 });
    const eth = await provider.getBalance(w.bundler.address), mrd = await worth();
    await rpc("hardhat_setNextBlockBaseFeePerGas", toQuantity(base));
    await go(ep.connect(w.bundler).handleOps([op], w.bundler.address, { gasLimit: 4_000_000, maxFeePerGas: base, maxPriorityFeePerGas: 0 }));
    const skim = (((await provider.getBalance(w.bundler.address)) - eth) * RATE) / E18;
    return { skim, net: skim + (await worth()) - mrd };
  }
  it("refuses fees, padding and gas limits that would pay the bundler for nothing", async () => {
    for (const o of [{ pvg: 80_001n }, { priority: 2_000_001n }, { maxFee: 200_000_001n }]) {
      const [k] = await newUser(); await reverts(send(await buildOp(k, gift(), o)), "FeeTooHigh");
    }
    for (const o of [{ callGas: 500_001n }, { callGas: 12_000_000n, maxFee: 12_000_000n }, { postOpGas: 150_001 }]) {
      const [k] = await newUser(); await reverts(send(await buildOp(k, gift(), o)), "GasLimitTooHigh");
    }
  });
  // Router settings, then the share of the fee the attacker gets back in cash and in gas credit, per 1000.
  // Cash = rebate (half of burn) + community reward (a quarter of burn) + all staking rewards if the only staker.
  const cases: [string, [number, number, number], bigint, bigint][] = [
    ["launch settings, no stake", [30, 5000, 3000], 375n, 300n],
    ["launch settings, only staker", [30, 5000, 3000], 575n, 300n],
    ["most staker-friendly settings, only staker", [50, 4000, 0], 900n, 0n],
    ["most credit-friendly settings, only staker", [50, 4000, 6000], 300n, 600n],
  ];
  for (const [name, params, cash, credit] of cases)
    it(`makes self-bundling a loss at the highest limits allowed: ${name}`, async () => {
      await go(s.router.connect(await asGov()).setParams(...params));
      const [key, user] = await newUser();
      await fund(user, 5000n * E18);
      const plain = await selfBundle(key, user, gift());
      const failed = await selfBundle(key, user, await payCalls(w.mallory.address, 10n ** 6n * E18));
      // Find the smallest self-purchase that makes gas free.
      const attempt = async (mrd: bigint) => {
        const point = await rpc("evm_snapshot"), amount = mrd * E18, fee = (amount * BigInt(params[0])) / 10_000n;
        const r = await selfBundle(key, user, await payCalls(w.mallory.address, amount));
        await rpc("evm_revert", point);
        return { ...r, fee, free: r.net + fee === r.skim };
      };
      let lo = 1n, hi = 4000n;
      while (lo < hi) { const mid = (lo + hi) / 2n; if ((await attempt(mid)).free) hi = mid; else lo = mid + 1n; }
      // Without the precompile, verification gas varies a little with each random signature.
      let fake = await attempt(lo);
      while (!fake.free && lo < 4000n) fake = await attempt((lo += 5n));
      assert.ok(fake.free);
      // Gas credit is worth only what a self-bundler can skim from it, at most 40%.
      const best = fake.net + (fake.fee * (cash + (credit * 4n) / 10n)) / 1000n;
      const f = (x: bigint) => Number(ethers.formatEther(x)).toFixed(3);
      console.log(`      MRD result: no purchase ${f(plain.net)}, failed purchase ${f(failed.net)}, fake ${lo} MRD purchase ${f(best)}`);
      assert.ok(fake.skim * 10n < (fake.fee * 4n) / 4n, "the bundler keeps under 40% of the gas cost");
      assert.ok(plain.net < 0n && failed.net < 0n && best < 0n);
    });
  it("gives no free gas when a low base fee makes the bundler's tip too large", async () => {
    const [key, user] = await newUser();
    await fund(user, 5000n * E18);
    const shop = await payCalls(w.merchant.address, 900n * E18);
    await send(await buildOp(key, shop, { priority: 250_001n, maxFee: 10n ** 7n }), 10n ** 6n);
    const charged = 4100n * E18 - (await bal(user));
    assert.ok(charged > 0n); // same fee, but the tip is over a fifth of the price
    await send(await buildOp(key, shop, { priority: 250_000n, maxFee: 10n ** 7n }), 10n ** 6n);
    assert.strictEqual(await bal(user), 3200n * E18 - charged);
  });
  it("gives onboarding and credit to genuine wallets only", async () => {
    const [key, user] = await newUser();
    await fund(user, 100n * E18);
    await rpc("hardhat_setCode", user, (await provider.getCode(user)) + "00");
    await reverts(send(await buildOp(key, gift())), "BadAccount");
  });
  it("keeps paid and earned gas running when bots use up the onboarding budget", async () => {
    const [key, user] = await newUser();
    await fund(user, 100n * E18);
    const day = Math.floor((await now()) / DAY);
    await setMap(s.paymaster, "onboardSpend", [day], parseEther("0.09999"));
    await reverts(send(await buildOp(key, gift())), "DailyCapReached");
    await send(await buildOp(key, gift(), { mode: PAID }));
  });
  it("limits a stolen signing key", async () => {
    const [key, user] = await newUser();
    await fund(user, 100n * E18);
    const t = await now(), today = Math.floor(t / DAY);
    await reverts(send(await buildOp(key, gift(), { day: today + 5, after: t - 60, until: t + 600 })), "BadWindow");
    await reverts(send(await buildOp(key, gift(), { mode: PAID, rate: 0n })), "BadRate");
    await reverts(send(await buildOp(key, gift(), { mode: PAID, rate: RATE / 2n - 1n })), "BadRate");
    await reverts(s.paymaster.connect(w.mallory).addCredit(user, E18, E18), "NotRouter");
    await go(s.paymaster.connect(w.council).revokeSigner());
    await reverts(send(await buildOp(key, gift())), "AA34");
  });
});

describe("Gas abstraction: edge cases", () => {
  const gift = (): Call[] => [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, 0])]];
  const fresh = async () => {
    const key = passkey(), user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 100n * E18);
    return key;
  };
  it("rejects malformed paymaster data and unknown modes", async () => {
    const key = await fresh();
    await reverts(send(await buildOp(key, gift(), { tamper: (o) => { o.paymasterAndData = o.paymasterAndData.slice(0, -2); } })), "BadData");
    await reverts(send(await buildOp(key, gift(), { mode: 3 })), "BadData");
  });
  it("refuses an operation that could cost more than the per-operation limit", async () => {
    const key = await fresh();
    await reverts(send(await buildOp(key, gift(), { mode: PAID, vgl: 3_000_000n, maxFee: 2n * 10n ** 8n })), "OpTooExpensive");
  });
  it("refuses a signed window that is empty or crosses midnight", async () => {
    const key = await fresh(), t = await now(), day = Math.floor(t / DAY);
    await reverts(send(await buildOp(key, gift(), { mode: PAID, after: t, until: t })), "BadWindow");
    await reverts(send(await buildOp(key, gift(), { mode: PAID, after: t - 60, until: (day + 1) * DAY })), "BadWindow");
  });
  it("needs the account's MRD for the hold in paid mode", async () => {
    const key = passkey();
    await reverts(send(await buildOp(key, gift(), { mode: PAID })), id("ERC20InsufficientBalance(address,uint256,uint256)").slice(2, 10));
  });
});

describe("Attack: sybil", () => {
  const gift = (): Call[] => [[s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, 0])]];
  it("charges every new account for onboarding gas unless it buys something", async () => {
    for (let i = 0; i < 4; i++) {
      const key = passkey(), user = await s.factory.addressOf(key.x, key.y, 0);
      await fund(user, 100n * E18);
      await send(await buildOp(key, gift(), { maxFee: 10n ** 7n }));
      assert.ok((await bal(user)) < 100n * E18, `account ${i} got free gas`);
      assert.strictEqual(await s.paymaster.onboardUsed(user), 1n);
    }
  });
  it("limits a stolen key to each signed day's onboarding budget", async () => {
    const key = passkey(), user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 100n * E18);
    const day = Math.floor((await now()) / DAY);
    await setMap(s.paymaster, "onboardSpend", [day], parseEther("0.1"));
    await reverts(send(await buildOp(key, gift())), "DailyCapReached");
    await reverts(send(await buildOp(key, gift(), { day: day + 1, after: (day + 1) * DAY, until: (day + 1) * DAY + 600 })), "AA32");
    await skip((day + 1) * DAY - (await now()) + 1);
    await send(await buildOp(key, gift()));
  });
  it("gains nothing from splitting votes across accounts", async () => {
    await stakeFor(w.alice, 30_000_000n * E18);
    await stakeFor(w.bob, 15_000_000n * E18);
    await stakeFor(w.mallory, 15_000_000n * E18);
    assert.strictEqual(await s.staking.getVotes(w.alice.address), (await s.staking.getVotes(w.bob.address)) + (await s.staking.getVotes(w.mallory.address)));
  });
});
