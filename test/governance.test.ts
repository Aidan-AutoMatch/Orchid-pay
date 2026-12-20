import { assert } from "chai";
import { ethers, parseEther, id, toBeHex } from "ethers";
import { DAY, E18, MODE, art, asGov, bal, ep, fund, go, now, pass, passkey, provider, reverts, rpc, s, skip, stakeFor, w } from "./helpers";

describe("Attack: flash loan", () => {
  it("gives borrowed stake no votes on live proposals and no same-day exit", async () => {
    await stakeFor(w.alice, 25_000_000n * E18);
    await skip(10);
    const a = [[s.router.target], [0], [s.router.interface.encodeFunctionData("setParams", [50, 4000, 3000])]];
    await go(s.governor.connect(w.alice).propose(...a, "d"));
    const pid = await s.governor.hashProposal(...a, id("d"));
    await skip(2 * DAY + 2);
    await stakeFor(w.mallory, 40_000_000n * E18);
    await go(s.governor.connect(w.mallory).castVote(pid, 0));
    assert.strictEqual((await s.governor.proposalVotes(pid)).againstVotes, 0n);
    await go(s.staking.connect(w.mallory).requestExit(40_000_000n * E18));
    await reverts(s.staking.connect(w.mallory).withdraw(), "NotReady");
    await reverts(s.staking.connect(w.alice).transfer(w.bob.address, 1), "NonTransferable");
  });
  it("refills the paymaster by auction, sells within 2x to 0.5x, and reads no market price", async () => {
    await fund(s.gasReserve.target, 10_000n * E18);
    await reverts(s.gasReserve.price(), "NoAuction");
    await go(s.gasReserve.kick());
    assert.strictEqual(await s.gasReserve.price(), 2n * 10n ** 13n);
    await reverts(s.gasReserve.kick(), "AuctionLive");
    await skip(4 * 3600);
    const before = await ep.balanceOf(s.paymaster.target);
    await go(s.gasReserve.connect(w.keeper).buy(10_000n * E18, parseEther("1"), { value: parseEther("1") }));
    const cost = (await ep.balanceOf(s.paymaster.target)) - before;
    assert.ok(cost > parseEther("0.0999") && cost < parseEther("0.1001"), `${cost}`);
    assert.strictEqual(await bal(w.keeper.address), 10_000n * E18);
    assert.strictEqual(await provider.getBalance(s.gasReserve.target), 0n);
  });
  it("moves the auction price by at most +25% or -20% every six hours", async () => {
    const ref = 10n ** 13n, buy = () => go(s.gasReserve.connect(w.keeper).buy(0, parseEther("9"), { value: parseEther("9") }));
    await fund(s.gasReserve.target, 9_999n * E18);
    await reverts(s.gasReserve.kick(), "LotTooSmall");
    await fund(s.gasReserve.target, E18);
    await go(s.gasReserve.kick()); await buy();
    assert.strictEqual(await s.gasReserve.referencePrice(), (ref * 5n) / 4n);
    await fund(s.gasReserve.target, 10_000n * E18);
    await reverts(s.gasReserve.kick(), "AuctionLive");
    await skip(6 * 3600); await go(s.gasReserve.kick());
    await skip(6 * 3600 - 20); await buy(); // lone buyer waits for the lowest price
    assert.strictEqual(await s.gasReserve.referencePrice(), ref);
    await fund(s.gasReserve.target, 10_000n * E18);
    await skip(30); await go(s.gasReserve.kick()); await skip(6 * 3600 + 1);
    await reverts(buy(), "NoAuction");
    await go(s.gasReserve.kick());
    assert.strictEqual(await s.gasReserve.referencePrice(), (ref * 4n) / 5n);
  });
});

describe("Attack: governance capture", () => {
  it("blocks a 19.9M-stake holder when almost nothing else is staked", async () => {
    await stakeFor(w.alice, 19_900_000n * E18); await skip(5);
    const p = await pass(s.router, s.router.interface.encodeFunctionData("setParams", [0, 5000, 3000]));
    assert.strictEqual(await s.governor.state(p.pid), 3n);
  });
  it("lets a full majority change settings only inside hard limits, after the timelock", async () => {
    await stakeFor(w.alice, 60_000_000n * E18); await skip(5);
    const ok = await pass(s.router, s.router.interface.encodeFunctionData("setParams", [20, 6000, 2000]));
    await ok.queue();
    await reverts(ok.execute(), "TimelockUnexpectedOperationState");
    await skip(7 * DAY + 2); await ok.execute();
    assert.strictEqual(await s.router.feeBps(), 20n);
    const bad = await pass(s.router, s.router.interface.encodeFunctionData("setParams", [51, 6000, 2000]), { desc: "bad" });
    await bad.queue(); await skip(7 * DAY + 2);
    await reverts(bad.execute(), "BadParams");
    const steal = await pass(s.token, s.token.interface.encodeFunctionData("mint", [w.alice.address, E18]), { desc: "mint" });
    await steal.queue(); await skip(7 * DAY + 2);
    await reverts(steal.execute(), "AccessControlUnauthorizedAccount");
  });
  it("caps a treasury raid at 2% per 30 days", async () => {
    await stakeFor(w.alice, 60_000_000n * E18);
    await skip(400 * DAY); await go(s.vTreasury["release(address)"](s.token.target));
    const held = await bal(s.treasury.target);
    const raid = await pass(s.treasury, s.treasury.interface.encodeFunctionData("spend", [w.alice.address, held]));
    await raid.queue(); await skip(7 * DAY + 2);
    await reverts(raid.execute(), "OverLimit");
    const fair = await pass(s.treasury, s.treasury.interface.encodeFunctionData("spend", [w.alice.address, (held * 2n) / 100n]), { desc: "fair" });
    await fair.queue(); await skip(7 * DAY + 2); await fair.execute();
  });
  it("lets the council veto for four years and never afterwards", async () => {
    await stakeFor(w.alice, 60_000_000n * E18); await skip(5);
    const data = s.router.interface.encodeFunctionData("setParams", [10, 5000, 3000]);
    const opId = (p: any) => s.timelock.hashOperationBatch(...p.a, ethers.ZeroHash,
      toBeHex(BigInt(s.governor.target + "00".repeat(12)) ^ BigInt(p.h), 32));
    const one = await pass(s.router, data); await one.queue();
    await reverts(s.veto.connect(w.mallory).veto(await opId(one)), "AccessControlUnauthorizedAccount");
    await go(s.veto.connect(w.council).veto(await opId(one)));
    assert.strictEqual(await s.governor.state(one.pid), 2n);
    await skip(4 * 365 * DAY);
    const two = await pass(s.router, data, { desc: "later" }); await two.queue();
    await reverts(s.veto.connect(w.council).veto(await opId(two)), "Expired");
  });
  it("cannot reach user wallets or stakers' funds, and can take only the paymaster's own deposit", async () => {
    const gov = await asGov(), key = passkey();
    await go(s.factory.create(key.x, key.y, 0));
    const user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 100n * E18);
    const account = new ethers.Contract(user, art.PasskeyAccount.abi, gov) as any;
    await reverts(account.execute(MODE, "0x"), "AccountUnauthorized");
    await reverts(account.removeKey(id("any")), "AccountUnauthorized");
    await reverts(s.token.connect(gov).transferFrom(user, w.alice.address, 1n), "ERC20InsufficientAllowance");
    await stakeFor(w.bob, E18);
    await reverts(s.token.connect(gov).transferFrom(s.staking.target, w.alice.address, 1n), "ERC20InsufficientAllowance");
    const deposit: bigint = await ep.balanceOf(s.paymaster.target);
    await go(s.paymaster.connect(gov).withdrawTo(w.alice.address, deposit));
    assert.strictEqual(await ep.balanceOf(s.paymaster.target), 0n);
    assert.strictEqual(await bal(user), 100n * E18);
  });
  it("leaves no admin key behind after deployment", async () => {
    const admin = await s.timelock.DEFAULT_ADMIN_ROLE();
    assert.strictEqual(await s.timelock.hasRole(admin, w.deployer.address), false);
    assert.strictEqual(await s.paymaster.owner(), s.timelock.target);
  });
});

describe("Settings: only the right caller, only inside hard limits", () => {
  it("emission weights", async () => {
    const gov = await asGov();
    await reverts(s.emission.connect(w.mallory).setWeights(4000, 4000), "AccessControlUnauthorizedAccount");
    for (const [a, b] of [[6001, 2000], [2000, 6001], [6000, 4001], [2000, 1000]]) await reverts(s.emission.connect(gov).setWeights(a, b), "BadWeights");
    await go(s.emission.connect(gov).setWeights(6000, 2000));
    assert.strictEqual(await s.emission.stakingBps(), 6000n);
  });
  it("router fee and split", async () => {
    const gov = await asGov();
    await reverts(s.router.connect(w.mallory).setParams(30, 5000, 3000), "AccessControlUnauthorizedAccount");
    await reverts(s.router.connect(gov).setParams(30, 3999, 3000), "BadParams");
    await reverts(s.router.connect(gov).setParams(30, 5000, 5001), "BadParams");
    await go(s.router.connect(gov).setParams(50, 4000, 6000));
  });
  it("paymaster limits, fee caps, signer, sweep and wiring", async () => {
    const gov = await asGov();
    await reverts(s.paymaster.connect(w.mallory).setLimits(1, 1, 1), "OwnableUnauthorizedAccount");
    await reverts(s.paymaster.connect(w.mallory).setSigner(w.mallory.address), "OwnableUnauthorizedAccount");
    await reverts(s.paymaster.connect(w.mallory).setFeeCaps(1, 1, 1, 1), "NotGuardian");
    await reverts(s.paymaster.connect(w.mallory).sweep(0), "NotGuardian");
    await reverts(s.paymaster.connect(w.mallory).revokeSigner(), "NotGuardian");
    await reverts(s.paymaster.connect(w.council).setFeeCaps(2n * 10n ** 9n + 1n, 0, 0, 0), "FeeTooHigh");
    await reverts(s.paymaster.connect(w.council).setFeeCaps(0, 2n * 10n ** 7n + 1n, 0, 0), "FeeTooHigh");
    await reverts(s.paymaster.connect(w.council).setFeeCaps(0, 0, 300_001, 0), "FeeTooHigh");
    await reverts(s.paymaster.connect(w.council).setFeeCaps(0, 0, 0, 1_000_001), "GasLimitTooHigh");
    await go(s.paymaster.connect(w.council).setFeeCaps(2n * 10n ** 9n, 2n * 10n ** 7n, 300_000, 1_000_000));
    await reverts(s.paymaster.connect(gov).wire(w.mallory.address, w.mallory.address), "AlreadySet");
    await reverts(s.paymaster.connect(gov).transferOwnership(ethers.ZeroAddress), "OwnableInvalidOwner");
  });
});

describe("Attack: flash loan (more)", () => {
  it("earns nothing by staking, claiming and exiting in one block", async () => {
    await stakeFor(w.alice, 10_000_000n * E18);
    await fund(s.staking.target, 1_000_000n * E18);
    await go(s.staking.startStream());
    await skip(DAY);
    const X = 40_000_000n * E18;
    await fund(w.mallory.address, X);
    await go(s.token.connect(w.mallory).approve(s.staking.target, X));
    const v = s.staking.connect(w.mallory);
    await rpc("evm_setAutomine", false);
    try {
      const txs = [await v.stake(X, { gasLimit: 400_000 }), await v.claimReward({ gasLimit: 300_000 }), await v.requestExit(X, { gasLimit: 300_000 })];
      await rpc("evm_mine");
      for (const t of txs) await t.wait();
    } finally { await rpc("evm_setAutomine", true); }
    assert.strictEqual(await bal(w.mallory.address), 0n);
    await reverts(v.withdraw(), "NotReady");
  });
});

describe("Attack: governance capture (more)", () => {
  it("refuses proposals from under 1M staked MRD", async () => {
    await stakeFor(w.mallory, 999_999n * E18); await skip(5);
    await reverts(s.governor.connect(w.mallory).propose([s.router.target], [0], [s.router.interface.encodeFunctionData("setParams", [50, 4000, 3000])], "x"),
      "GovernorInsufficientProposerVotes");
  });
  it("extends a vote that reaches quorum at the last minute", async () => {
    await stakeFor(w.bob, 1_000_000n * E18);
    await stakeFor(w.alice, 25_000_000n * E18); await skip(5);
    const a = [[s.router.target], [0], [s.router.interface.encodeFunctionData("setParams", [50, 4000, 3000])]];
    await go(s.governor.connect(w.bob).propose(...a, "late"));
    const pid = await s.governor.hashProposal(...a, id("late"));
    const deadline = await s.governor.proposalDeadline(pid);
    await skip(Number(deadline) - (await now()) - 60);
    await go(s.governor.connect(w.alice).castVote(pid, 1));
    assert.strictEqual(await s.governor.proposalDeadline(pid), BigInt(await now()) + 2n * BigInt(DAY));
  });
});
