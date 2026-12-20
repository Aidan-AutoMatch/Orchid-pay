// Invite rewards: who can join, what is paid, and whether cheating with your own accounts can ever make a profit.
import { assert } from "chai";
import { Contract, MaxUint256, ethers, id, toQuantity } from "ethers";
import { FRIENDS_PER_CLAIM, forgetInviter, inviteUrl, nextClaim, parseInvite, saveInviter, savedInviter } from "../frontend/src/lib/invites";
import { CALL_GAS, JOIN_CALL_GAS } from "../frontend/src/lib/userop";
import { Call, E18, PAID, PERIOD, Passkey, art, asGov, bal, buildOp, ep, factoryOf, fund, go, passkey, payCalls, provider, reverts, rpc, s, send, skip, stakeFor, w, RATE } from "./helpers";

const POT = 100_000n * E18;
let r: any;

describe("Referral rewards", () => {
  const buy = async (who: any, amount: bigint, merchant = w.merchant.address) => {
    await fund(who.address, amount);
    await go(s.token.connect(who).approve(s.router.target, MaxUint256));
    await go(s.router.connect(who).pay(merchant, amount, id("x")));
  };
  const shareOf = (amount: bigint) => (((amount * 30n) / 10_000n / 2n) * 10n) / 100n;

  beforeEach(async () => {
    r = await (await factoryOf("ReferralRewards")).deploy(s.token.target, s.router.target);
    await r.waitForDeployment();
    await fund(r.target, POT);
    // Start just after an epoch opens, so that a test never crosses into the next one by accident.
    const at = BigInt((await provider.getBlock("latest"))!.timestamp);
    await skip(BigInt(PERIOD) - (at % BigInt(PERIOD)) + 60n);
  });

  it("pays the inviter 10% of the burn, after the month closes, and only once", async () => {
    await go(r.connect(w.bob).join(w.alice.address));
    await buy(w.bob, 10_000n * E18);
    let [row] = await r.statement(w.alice.address, 0, 10);
    assert.deepEqual([row.friend, row.ready, row.growing], [w.bob.address, 0n, shareOf(10_000n * E18)]);
    await reverts(r.claim(w.alice.address, [w.bob.address]), "NothingReady");
    await skip(PERIOD);
    [row] = await r.statement(w.alice.address, 0, 10);
    assert.deepEqual([row.ready, row.growing], [shareOf(10_000n * E18), 0n]);
    const before = await bal(w.alice.address);
    await go(r.connect(w.keeper).claim(w.alice.address, [w.bob.address, w.bob.address])); // named twice
    assert.equal((await bal(w.alice.address)) - before, shareOf(10_000n * E18));
    assert.equal(shareOf(10_000n * E18), (15n * E18) / 10n);
    await reverts(r.claim(w.alice.address, [w.bob.address]), "NothingReady");
  });

  it("counts twelve months and then stops, even when claimed late", async () => {
    await go(r.connect(w.bob).join(w.alice.address));
    for (let i = 0; i < 14; i++) {
      await buy(w.bob, 1_000n * E18);
      await skip(PERIOD);
    }
    const before = await bal(w.alice.address);
    await go(r.claim(w.alice.address, [w.bob.address]));
    assert.equal((await bal(w.alice.address)) - before, 12n * shareOf(1_000n * E18));
    await reverts(r.claim(w.alice.address, [w.bob.address]), "NothingReady");
  });

  it("lets a wallet join once, and never invite itself", async () => {
    await reverts(r.connect(w.bob).join(w.bob.address), "CannotJoin");
    await reverts(r.connect(w.bob).join(ethers.ZeroAddress), "CannotJoin");
    await reverts(r.connect(w.bob).join(s.token.target), "CannotJoin");
    await go(r.connect(w.bob).join(w.alice.address));
    await reverts(r.connect(w.bob).join(w.mallory.address), "CannotJoin");
    assert.equal((await r.invites(w.bob.address)).inviter, w.alice.address);
  });

  it("refuses people who are already customers", async () => {
    await buy(w.bob, 1_000n * E18);
    await reverts(r.connect(w.bob).join(w.alice.address), "CannotJoin");
    await skip(PERIOD);
    await reverts(r.connect(w.bob).join(w.alice.address), "CannotJoin");
  });

  it("refuses another person's friend, and pays nobody's inviter but the real one", async () => {
    await go(r.connect(w.bob).join(w.alice.address));
    await buy(w.bob, 1_000n * E18);
    await skip(PERIOD);
    await reverts(r.connect(w.mallory).claim(w.mallory.address, [w.bob.address]), "NotTheirFriend");
    await reverts(r.claim(ethers.ZeroAddress, [w.keeper.address]), "NotTheirFriend");
  });

  it("earns nothing from transfers between people", async () => {
    await go(r.connect(w.bob).join(w.alice.address));
    await fund(w.bob.address, 5_000n * E18);
    await go(s.token.connect(w.bob).transfer(w.mallory.address, 5_000n * E18));
    await skip(PERIOD);
    await reverts(r.claim(w.alice.address, [w.bob.address]), "NothingReady");
  });

  it("makes rewards wait, not vanish, when the pot is empty", async () => {
    const empty = await (await factoryOf("ReferralRewards")).deploy(s.token.target, s.router.target) as any;
    await empty.waitForDeployment();
    await go(empty.connect(w.bob).join(w.alice.address));
    await buy(w.bob, 10_000n * E18);
    await skip(PERIOD);
    await reverts(empty.claim(w.alice.address, [w.bob.address]), "ERC20InsufficientBalance");
    await fund(empty.target, 100n * E18);
    await go(empty.claim(w.alice.address, [w.bob.address]));
    assert.equal((await empty.statement(w.alice.address, 0, 1))[0].ready, 0n);
  });

  it("lists friends newest first, in pages", async () => {
    for (const who of [w.bob, w.mallory, w.keeper]) await go(r.connect(who).join(w.alice.address));
    const names = async (skipped: number, count: number) => (await r.statement(w.alice.address, skipped, count)).map((x: any) => x.friend);
    assert.deepEqual(await names(0, 2), [w.keeper.address, w.mallory.address]);
    assert.deepEqual(await names(2, 2), [w.bob.address]);
    assert.deepEqual(await names(3, 2), []);
    assert.equal(await r.friendCount(w.alice.address), 3n);
  });

  it("stops paying while a vote has made the fee split unsafe", async () => {
    await go(r.connect(w.bob).join(w.alice.address));
    await buy(w.bob, 10_000n * E18);
    await skip(PERIOD);
    const gov = await asGov();
    for (const bad of [[30, 4_999, 3_001], [30, 5_000, 2_999], [50, 4_000, 6_000]]) {
      await go(s.router.connect(gov).setParams(...bad));
      await reverts(r.claim(w.alice.address, [w.bob.address]), "UnsafeSettings");
    }
    await go(s.router.connect(gov).setParams(30, 5_000, 3_000));
    await go(r.claim(w.alice.address, [w.bob.address]));
  });

  it("makes inviting your own account a loss, even for the only staker who collects every reward", async () => {
    const me = w.mallory, alt = w.keeper; // alt is the fake friend, and me is inviter, seller and only staker
    const worth = async () => (await bal(me.address)) + (await bal(alt.address));
    await stakeFor(me, 50_000_000n * E18);
    await fund(alt.address, 1_000_000n * E18);
    await fund(s.rebates.target, POT);
    await go(r.connect(alt).join(me.address));
    await go(s.token.connect(alt).approve(s.router.target, MaxUint256));
    const epoch = await s.router.currentEpoch(), supply: bigint = await s.token.totalSupply();
    const before = await worth(), staked0 = await bal(s.staking.target);
    for (let i = 0; i < 5; i++) {
      await go(s.router.connect(alt).pay(me.address, 900_000n * E18, id(`z${i}`)));
      await go(s.token.connect(me).transfer(alt.address, 890_000n * E18));
    }
    const fee = before - (await worth()), burned: bigint = supply - (await s.token.totalSupply());
    const credit: bigint = await s.paymaster.credit(alt.address, epoch), staked = (await bal(s.staking.target)) - staked0;
    await skip(PERIOD);
    const held = await worth();
    await go(s.rebates.claim(epoch, me.address));
    await go(s.distribution.claim(epoch, alt.address));
    await go(r.claim(me.address, [alt.address]));
    const rewards = (await worth()) - held;
    assert.equal(rewards, burned / 2n + burned / 4n + burned / 10n);
    assert.equal(fee - (rewards + credit + staked), (fee * 75n) / 1_000n); // 7.5% of the fee is lost
  });

  it("keeps the free-gas loop a loss with an invite added, at every split it pays under", async () => {
    // The cheat buys from themselves with free gas, bundles the operation too, and collects every reward.
    for (const feeBps of [30n, 50n]) for (const [burnBps, gasBps] of [[5_000n, 3_000n], [5_000n, 5_000n], [8_000n, 0n], [10_000n, 0n]]) {
      const point = await rpc("evm_snapshot");
      await go(s.router.connect(await asGov()).setParams(feeBps, burnBps, gasBps));
      assert.isTrue(await r.settingsAreSafe());
      const key = passkey();
      await go(s.factory.create(key.x, key.y, 0));
      const user = await s.factory.addressOf(key.x, key.y, 0);
      await fund(user, 5_000n * E18);
      const worth = async () => (await bal(user)) + (await bal(w.mallory.address));
      const attempt = async (mrd: bigint) => {
        const here = await rpc("evm_snapshot"), amount = mrd * E18, fee = (amount * feeBps) / 10_000n;
        const op = await buildOp(key, await payCalls(w.mallory.address, amount), { pvg: 80_000n, maxFee: 12_000_000n, callGas: 500_000n, postOpGas: 150_000 });
        const eth = await provider.getBalance(w.bundler.address), mrdBefore = await worth();
        await rpc("hardhat_setNextBlockBaseFeePerGas", toQuantity(10_000_000n));
        await go(ep.connect(w.bundler).handleOps([op], w.bundler.address, { gasLimit: 4_000_000, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 0 }));
        const skim = (((await provider.getBalance(w.bundler.address)) - eth) * RATE) / E18, lost = mrdBefore - (await worth());
        await rpc("evm_revert", here);
        const burn = (fee * burnBps) / 10_000n, gas = (fee * gasBps) / 10_000n;
        const back = (burn * 85n) / 100n + (gas * 4n) / 10n + (fee - burn - gas); // credit is worth at most 40% in cash
        return { free: lost === fee, net: skim - lost + back };
      };
      let lo = 1n, hi = 4_000n;
      while (lo < hi) { const mid = (lo + hi) / 2n; if ((await attempt(mid)).free) hi = mid; else lo = mid + 1n; }
      let best = await attempt(lo);
      while (!best.free && lo < 4_000n) best = await attempt((lo += 5n));
      console.log(`      fee ${feeBps} burn ${burnBps} gas ${gasBps}: ${Number(ethers.formatEther(best.net)).toFixed(3)} MRD`);
      assert.isTrue(best.free);
      assert.isTrue(best.net < 0n, `a cheat earns ${ethers.formatEther(best.net)} MRD`);
      await rpc("evm_revert", point);
    }
  });

  it("joins inside a wallet's very first purchase, within the app's gas limit, and claims for several friends at once", async () => {
    const key: Passkey = passkey(), phone = passkey();
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 1_000n * E18);
    const approve: Call = [user, 0, new Contract(user, art.PasskeyAccount.abi).interface.encodeFunctionData("approveDevice", [phone.x, phone.y])];
    const join: Call = [r.target, 0, r.interface.encodeFunctionData("join", [w.alice.address])];
    const receipt = await send(await buildOp(key, [approve, join, ...(await payCalls(w.merchant.address, 250n * E18))], { mode: PAID, callGas: JOIN_CALL_GAS }));
    const done = receipt.logs.map((l: any) => (l.address === ep.target ? ep.interface.parseLog(l) : null)).find((e: any) => e?.name === "UserOperationEvent");
    assert.isTrue(done.args.success);
    assert.equal((await r.statement(w.alice.address, 0, 1))[0].growing, shareOf(250n * E18));

    const friends = [];
    for (let i = 12; i < 12 + FRIENDS_PER_CLAIM; i++) {
      const friend = await provider.getSigner(i);
      await go(r.connect(friend).join(w.alice.address));
      friends.push(friend.address);
    }
    for (let i = 0; i < 12; i++) {
      for (const f of friends) await buy(await provider.getSigner(f), 100n * E18);
      await skip(PERIOD);
    }
    const gas = await r.claim.estimateGas(w.alice.address, friends);
    console.log(`      claim for ${FRIENDS_PER_CLAIM} friends and 12 months: ${gas} gas`);
    assert.isBelow(Number(gas), Number(CALL_GAS) - 50_000);
  });
});

describe("wallet: invites", () => {
  it("reads its own links and refuses damaged ones", () => {
    const url = inviteUrl("https://wallet.example", s.token.target, w.alice.address), hash = new URL(url).hash;
    assert.equal(parseInvite(hash, s.token.target), w.alice.address);
    assert.isNull(parseInvite(hash, w.bob.address)); // another deployment
    assert.isNull(parseInvite(hash.replace(w.alice.address, w.alice.address.toLowerCase()), s.token.target));
    assert.isNull(parseInvite("#by=hello", s.token.target));
  });

  it("keeps the first inviter until the person removes it", () => {
    const data = new Map<string, string>();
    const store = () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) });
    saveInviter(store, "one", w.alice.address);
    saveInviter(store, "one", w.mallory.address);
    assert.equal(savedInviter(store, "one"), w.alice.address);
    assert.isNull(savedInviter(store, "two"));
    forgetInviter(store, "one");
    assert.isNull(savedInviter(store, "one"));
  });

  it("collects from the friends with the most first", () => {
    const row = (friend: string, ready: bigint) => ({ friend, ready, growing: 0n, lastEpoch: 0n });
    const rows = [row("a", 1n), row("b", 0n), row("c", 9n), row("d", 2n), row("e", 3n), row("f", 4n), row("g", 5n)];
    assert.deepEqual(nextClaim(rows), { friends: ["c", "g", "f", "e", "d"], amount: 23n });
  });
});
