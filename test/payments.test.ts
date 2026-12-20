import { assert } from "chai";
import { BigNumberish, JsonRpcSigner, ethers, id } from "ethers";
import { DAY, E18, PERIOD, asGov, bal, ep, extra, fund, go, provider, reverts, rpc, s, setMap, skip, stakeFor, w } from "./helpers";

describe("Payments and burn", () => {
  it("charges the merchant 0.30% and splits it 50/30/20", async () => {
    await fund(w.alice.address, 10_000n * E18);
    await go(s.token.connect(w.alice).approve(s.router.target, 10_000n * E18));
    const supply: bigint = await s.token.totalSupply();
    await go(s.router.connect(w.alice).pay(w.merchant.address, 10_000n * E18, id("x")));
    assert.strictEqual(await bal(w.merchant.address), 9_970n * E18);
    assert.strictEqual(supply - (await s.token.totalSupply()), 15n * E18);
    assert.strictEqual(await bal(s.gasReserve.target), 9n * E18);
    assert.strictEqual(await bal(s.staking.target), 6n * E18);
    assert.strictEqual(await bal(w.alice.address), 0n);
  });
  it("makes wash trading lose money even with a full rebate pool", async () => {
    await skip(PERIOD); await go(s.emission.poke(10));
    const start = 1_000_000n * E18;
    await fund(w.mallory.address, start);
    await go(s.token.connect(w.mallory).approve(s.router.target, start * 100n));
    const epoch = await s.router.currentEpoch();
    for (let i = 0; i < 10; i++) await go(s.router.connect(w.mallory).pay(w.mallory.address, 900_000n * E18, id("w" + i)));
    await reverts(s.rebates.claim(epoch, w.mallory.address), "EpochOpen");
    await skip(PERIOD); await go(s.rebates.claim(epoch, w.mallory.address));
    const fees = 27_000n * E18; // recovers only half of the 50% burned
    assert.strictEqual(start - (await bal(w.mallory.address)), (fees * 3n) / 4n);
    await reverts(s.rebates.claim(epoch, w.mallory.address), "AlreadyDone");
  });
});

describe("Attack: reward and burn farming", () => {
  it("pays a lone first staker at most 20% a year, not the whole emission", async () => {
    await stakeFor(w.mallory, 1000n * E18);
    await skip(PERIOD); await go(s.emission.poke(1)); await go(s.staking.startStream()); await skip(7 * DAY);
    await go(s.staking.connect(w.mallory).claimReward());
    const got = await bal(w.mallory.address);
    assert.ok(got > 0n && got < 4n * E18, `${got}`); // 1000 * 20% * 7/365 = 3.8
    await stakeFor(w.alice, 60_000_000n * E18);
    await go(s.staking.startStream()); // the rest is still there for later stakers
    assert.ok((await s.staking.committedScaled()) / E18 > 2_200_000n * E18);
  });
  it("never lets one person recover a full fee as payer, merchant and only staker", async () => {
    await stakeFor(w.mallory, 50_000_000n * E18);
    await fund(w.mallory.address, 1_000_000n * E18);
    await go(s.token.connect(w.mallory).approve(s.router.target, ethers.MaxUint256));
    // Worst settings governance can choose: smallest burn, everything else to stakers or gas credit.
    await rpc("hardhat_impersonateAccount", s.timelock.target); await rpc("hardhat_setBalance", s.timelock.target, "0xde0b6b3a7640000");
    const gov = new ethers.JsonRpcSigner(provider, s.timelock.target);
    for (const gasBps of [0, 6000]) {
      await go(s.router.connect(gov).setParams(50, 4000, gasBps));
      await fund(s.rebates.target, 100_000n * E18);
      const epoch = await s.router.currentEpoch(), supply: bigint = await s.token.totalSupply(), pool0 = await bal(s.rebates.target);
      const before = await bal(w.mallory.address), credit0: bigint = await s.paymaster.credit(w.mallory.address, epoch), st0 = await bal(s.staking.target);
      for (let i = 0; i < 5; i++) await go(s.router.connect(w.mallory).pay(w.mallory.address, 900_000n * E18, id("z" + i)));
      const fee: bigint = before - (await bal(w.mallory.address)), burned: bigint = supply - (await s.token.totalSupply());
      const credit: bigint = (await s.paymaster.credit(w.mallory.address, epoch)) - credit0, staked: bigint = (await bal(s.staking.target)) - st0;
      await skip(PERIOD); await go(s.rebates.claim(epoch, w.mallory.address));
      const released: bigint = pool0 - (await bal(s.rebates.target));
      assert.strictEqual(released, burned / 2n);
      assert.strictEqual(fee - (released + credit + staked), fee / 5n);
    }
  });
  it("cannot be forced to finalize a zero rebate before emission arrives", async () => {
    await fund(w.alice.address, 1000n * E18); await go(s.token.connect(w.alice).approve(s.router.target, 1000n * E18));
    const e = await s.router.currentEpoch();
    await go(s.router.connect(w.alice).pay(w.merchant.address, 1000n * E18, id("a")));
    await skip(PERIOD);
    await reverts(s.rebates.connect(w.mallory).finalize(e), "PoolShort");
    await go(s.emission.poke(5));
    const b = await bal(w.merchant.address); await go(s.rebates.claim(e, w.merchant.address));
    assert.strictEqual((await bal(w.merchant.address)) - b, (3n * E18) / 4n);
  });
  it("settles past emission before new weights apply", async () => {
    await rpc("hardhat_impersonateAccount", s.timelock.target); await rpc("hardhat_setBalance", s.timelock.target, "0xde0b6b3a7640000");
    await skip(PERIOD * 2);
    await go(s.emission.connect(new ethers.JsonRpcSigner(provider, s.timelock.target)).setWeights(6000, 0));
    assert.strictEqual(await s.emission.periodsDone(), 2n);
    assert.strictEqual(await bal(s.rebates.target), ((await s.emission.emitted()) * 2n) / 5n);
  });
});

describe("Community distribution (anti-bot)", () => {
  const D = () => s.distribution;
  const HUGE = 10n ** 9n * E18;
  const end = (e: BigNumberish) => (BigInt(e) + 1n) * BigInt(PERIOD);
  const vestedAt = (t: BigNumberish): Promise<bigint> => s.vCommunity["vestedAmount(address,uint64)"](s.token.target, t);
  async function buy(payer: JsonRpcSigner, amount: bigint, merchant = w.merchant.address) {
    await fund(await payer.getAddress(), amount);
    await go(s.token.connect(payer).approve(s.router.target, amount));
    await go(s.router.connect(payer).pay(merchant, amount, id("buy")));
  }

  it("receives the whole 150M community vesting, and has no owner", async () => {
    assert.strictEqual(await s.vCommunity.owner(), s.distribution.target);
    assert.strictEqual(await bal(s.vCommunity.target), 150_000_000n * E18);
    const names = D().interface.fragments.filter((f: any) => f.type === "function").map((f: any) => f.name);
    assert.ok(!names.some((n: string) => /owner|withdraw|sweep|set/i.test(n)));
  });
  it("pays each payer 25% of what its purchases burned, once, after the epoch closes", async () => {
    const e = await s.router.currentEpoch();
    await buy(w.alice, 10_000n * E18);
    assert.strictEqual(await s.router.payerBurn(e, w.alice.address), 15n * E18);
    await reverts(D().claim(e, w.alice.address), "EpochOpen");
    assert.strictEqual(await D().claimable(e, w.alice.address), 0n);
    await skip(PERIOD);
    await go(D().finalize(1));
    assert.strictEqual(await D().claimable(e, w.alice.address), (15n * E18) / 4n);
    await go(D().connect(w.mallory).claim(e, w.alice.address)); // anyone may trigger it; the MRD goes to the payer
    assert.strictEqual(await bal(w.alice.address), (15n * E18) / 4n);
    assert.strictEqual(await bal(w.mallory.address), 0n);
    await reverts(D().claim(e, w.alice.address), "AlreadyClaimed");
    await go(D().claim(e, w.merchant.address)); // being paid earns nothing here
    assert.strictEqual(await bal(w.merchant.address), 9_970n * E18);
  });
  it("gives a bot that splits one wallet across many accounts no extra reward", async () => {
    const e = await s.router.currentEpoch();
    await buy(w.bob, 10_000n * E18);
    const parts = [1n, 7n, 333n, 1659n, 8000n].map((x) => x * E18 + 1n);
    const bots = [];
    for (let i = 0; i < parts.length; i++) { bots.push(await extra(i)); await buy(bots[i], parts[i]); }
    await skip(PERIOD);
    let sum = 0n;
    for (const b of bots) { await go(D().claim(e, b.address)); sum += await bal(b.address); }
    await go(D().claim(e, w.bob.address));
    const one = await bal(w.bob.address);
    assert.ok(sum <= one && one - sum < 10n, `${sum} vs ${one}`);
  });
  it("makes wash trading lose at least 10% of the fee under any settings, even counting every reward", async () => {
    await stakeFor(w.mallory, 50_000_000n * E18);
    await fund(w.mallory.address, 1_000_000n * E18);
    await go(s.token.connect(w.mallory).approve(s.router.target, ethers.MaxUint256));
    const gov = await asGov();
    for (const gasBps of [0, 6000]) {
      await go(s.router.connect(gov).setParams(50, 4000, gasBps));
      await fund(s.rebates.target, 100_000n * E18);
      const epoch = await s.router.currentEpoch(), supply: bigint = await s.token.totalSupply();
      const before = await bal(w.mallory.address), credit0: bigint = await s.paymaster.credit(w.mallory.address, epoch), st0 = await bal(s.staking.target);
      for (let i = 0; i < 5; i++) await go(s.router.connect(w.mallory).pay(w.mallory.address, 900_000n * E18, id("z" + i)));
      const fee: bigint = before - (await bal(w.mallory.address)), burned: bigint = supply - (await s.token.totalSupply());
      const credit: bigint = (await s.paymaster.credit(w.mallory.address, epoch)) - credit0, staked: bigint = (await bal(s.staking.target)) - st0;
      await skip(PERIOD);
      const b0 = await bal(w.mallory.address);
      await go(s.rebates.claim(epoch, w.mallory.address));
      const b1 = await bal(w.mallory.address);
      await go(D().claim(epoch, w.mallory.address));
      const rebate: bigint = b1 - b0, community: bigint = (await bal(w.mallory.address)) - b1;
      assert.strictEqual(community, burned / 4n);
      assert.strictEqual(fee - (rebate + community + credit + staked), fee / 10n);
      assert.ok(supply - (await s.token.totalSupply()) >= burned / 4n); // fake volume never inflates supply
    }
  });
  it("cannot be finalized early, out of order, or by a stranger to shrink anyone's payout", async () => {
    const e = await s.router.currentEpoch();
    await buy(w.alice, 10_000n * E18);
    await go(D().connect(w.mallory).finalize(10)); // still open: does nothing
    assert.strictEqual(await D().nextEpoch(), e);
    await skip(PERIOD);
    await buy(w.bob, 20_000n * E18);
    await skip(PERIOD);
    await go(D().connect(w.mallory).claim(e + 1n, w.bob.address)); // finalizes e first, then e + 1
    assert.strictEqual(await D().payout(e), (15n * E18) / 4n);
    assert.strictEqual(await D().payout(e + 1n), (30n * E18) / 4n);
    assert.strictEqual(await bal(w.bob.address), (30n * E18) / 4n);
    await go(D().claim(e, w.alice.address));
    assert.strictEqual(await bal(w.alice.address), (15n * E18) / 4n);
  });
  it("never lets a late finalizer pull future months forward, and rolls unused budget into later epochs", async () => {
    const e0 = await D().firstEpoch();
    await setMap(s.router, "epochBurn", [e0], HUGE);
    await setMap(s.router, "payerBurn", [e0, w.alice.address], HUGE);
    await setMap(s.router, "epochBurn", [e0 + 2n], HUGE);
    await skip(6 * PERIOD);
    await go(D().finalize(1));
    const v0 = await vestedAt(end(e0));
    assert.strictEqual(await D().payout(e0), v0);
    assert.ok(v0 <= (150_000_000n * E18) / 24n + E18);
    await go(D().finalize(10));
    assert.strictEqual(await D().nextEpoch(), e0 + 6n);
    assert.strictEqual(await D().payout(e0 + 1n), 0n);
    assert.strictEqual(await D().payout(e0 + 2n), (await vestedAt(end(e0 + 2n))) - v0); // includes the unused month
    await go(D().claim(e0, w.alice.address));
    assert.strictEqual(await bal(w.alice.address), v0);
    assert.ok((await bal(D().target)) >= (await D().reserved()));
  });
  it("uses a treasury top-up at once, still within 25% of burn", async () => {
    const e = await s.router.currentEpoch();
    await fund(D().target, 1_000_000n * E18);
    await setMap(s.router, "epochBurn", [e], HUGE);
    await skip(PERIOD);
    await go(D().finalize(1));
    assert.strictEqual(await D().payout(e), (await vestedAt(end(e))) + 1_000_000n * E18);
    await buy(w.alice, 10_000n * E18);
    await skip(PERIOD);
    await go(D().claim(e + 1n, w.alice.address));
    assert.strictEqual(await bal(w.alice.address), (15n * E18) / 4n);
  });
  it("stays solvent and pays out exactly what it allocates across random activity", async () => {
    let seed = 11; const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const users = [w.alice, w.bob, w.mallory, await extra(0)];
    const epochs = new Set<bigint>();
    for (let i = 0; i < 60; i++) {
      const u = users[rnd(users.length)];
      if (rnd(3) > 0) { epochs.add(await s.router.currentEpoch()); await buy(u, BigInt(1 + rnd(50_000)) * E18 + BigInt(rnd(1000))); }
      else {
        const cur = await s.router.currentEpoch(), ep = [...epochs].filter((x) => x < cur);
        if (ep.length) { const x = ep[rnd(ep.length)]; if (!(await D().claimed(x, u.address))) await go(D().claim(x, u.address)); }
      }
      await skip(rnd(12 * DAY));
      assert.ok((await bal(D().target)) >= (await D().reserved()), `insolvent at step ${i}`);
    }
    await skip(PERIOD);
    for (const x of epochs) for (const u of users) if (!(await D().claimed(x, u.address))) await go(D().claim(x, u.address));
    assert.ok((await D().reserved()) < 100n, `${await D().reserved()} left unpaid`);
    assert.strictEqual(await D().paidOut(), (await D().allocated()) - (await D().reserved()));
  });
});
