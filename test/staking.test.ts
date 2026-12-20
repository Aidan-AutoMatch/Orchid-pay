import { assert } from "chai";
import { ethers } from "ethers";
import { DAY, E18, bal, fund, go, now, s, skip, w } from "./helpers";

describe("Staking solvency", () => {
  it("can always pay every staker across 300 random actions", async () => {
    let seed = 7; const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const users = [w.alice, w.bob, w.mallory];
    for (const u of users) { await fund(u.address, 1_000_000n * E18); await go(s.token.connect(u).approve(s.staking.target, ethers.MaxUint256)); }
    let streamed = 0;
    for (let i = 0; i < 300; i++) {
      const u = users[rnd(3)], v = s.staking.connect(u), k = rnd(6);
      const b = await bal(u.address), st = await s.staking.balanceOf(u.address);
      if (k === 0 && b > 10n) await go(v.stake(b / BigInt(2 + rnd(5)) + 1n));
      if (k === 1 && st > 0n) await go(v.requestExit(rnd(3) === 0 ? st : st / 2n + 1n));
      if (k === 2) { const x = await s.staking.exits(u.address); if (x.amount > 0n && x.readyAt <= BigInt(await now())) await go(v.withdraw()); }
      if (k === 3) await go(v.claimReward());
      if (k === 4) { await fund(s.staking.target, BigInt(1 + rnd(5000)) * E18); try { await go(v.startStream()); streamed++; } catch {} }
      await skip(rnd(5 * DAY));
      const owed = (await s.staking.totalSupply()) + (await s.staking.totalExiting()) + (await s.staking.committedScaled()) / E18;
      assert.ok((await bal(s.staking.target)) >= owed, `insolvent at step ${i}`);
    }
    for (const u of users) {
      const v = s.staking.connect(u), st = await s.staking.balanceOf(u.address);
      if (st > 0n) await go(v.requestExit(st));
      await go(v.claimReward());
    }
    await skip(15 * DAY);
    for (const u of users) if ((await s.staking.exits(u.address)).amount > 0n) await go(s.staking.connect(u).withdraw());
    assert.strictEqual(await s.staking.totalSupply(), 0n);
    assert.ok(streamed > 5);
  });
});
