import { assert } from "chai";
import { BigNumberish, ethers, id } from "ethers";
import { DAY, E18, PERIOD, bal, factoryOf, fund, go, now, pass, provider, reverts, rpc, s, skip, w } from "./helpers";

describe("Supply", () => {
  it("mints exactly 600M at genesis and lets nobody else mint", async () => {
    assert.strictEqual(await s.token.totalSupply(), 600_000_000n * E18);
    await reverts(s.token.connect(w.deployer).mint(w.deployer.address, 1), "AccessControlUnauthorizedAccount");
  });
  it("does not let burned tokens be minted again", async () => {
    await go(s.token.connect(w.liquidity).burn(50_000_000n * E18));
    assert.strictEqual(await s.token.everMinted(), 600_000_000n * E18);
  });
  it("follows the model curve, and a late poke gives the same total", async () => {
    await skip(PERIOD * 12);
    await go(s.emission.poke(5)); await go(s.emission.poke(100));
    const got = Number((await s.emission.emitted()) / 10n ** 12n) / 1e6 / 1e6;
    let e = 0; for (let i = 0; i < 12; i++) e += (400 - e) * 0.014132191330736;
    assert.ok(Math.abs(got - e) < 1e-5, `${got} vs ${e}`);
    await go(s.emission.poke(100));
    assert.strictEqual(await s.emission.periodsDone(), 12n);
  });
  it("stays under the cap after 100 years", async () => {
    await skip(PERIOD * 1217);
    for (let i = 0; i < 7; i++) await go(s.emission.poke(200, { gasLimit: 12_000_000 }));
    assert.strictEqual(await s.emission.periodsDone(), 1217n);
    assert.ok((await s.token.everMinted()) < (await s.token.MAX_EVER_MINTED()));
  });
  it("holds the contributor cliff for 12 months", async () => {
    const r = (v: any) => v["releasable(address)"](s.token.target);
    await skip(364 * DAY); assert.strictEqual(await r(s.vContributors), 0n);
    await skip(3 * DAY); assert.ok((await r(s.vContributors)) > 30_000_000n * E18);
  });
});

describe("Token: normal transfers", () => {
  it("moves the exact amount with no fee, and keeps total supply", async () => {
    await fund(w.alice.address, 1000n * E18);
    const supply = await s.token.totalSupply();
    await go(s.token.connect(w.alice).transfer(w.bob.address, 400n * E18));
    assert.strictEqual(await bal(w.alice.address), 600n * E18);
    assert.strictEqual(await bal(w.bob.address), 400n * E18);
    assert.strictEqual(await s.token.totalSupply(), supply);
    await go(s.token.connect(w.alice).transfer(w.bob.address, 0));
    await go(s.token.connect(w.alice).transfer(w.alice.address, 600n * E18));
    assert.strictEqual(await bal(w.alice.address), 600n * E18);
  });
  it("spends allowances exactly, and leaves an unlimited allowance untouched", async () => {
    await fund(w.alice.address, 1000n * E18);
    await go(s.token.connect(w.alice).approve(w.bob.address, 300n * E18));
    await go(s.token.connect(w.bob).transferFrom(w.alice.address, w.merchant.address, 200n * E18));
    assert.strictEqual(await s.token.allowance(w.alice.address, w.bob.address), 100n * E18);
    await reverts(s.token.connect(w.bob).transferFrom(w.alice.address, w.bob.address, 101n * E18), "ERC20InsufficientAllowance");
    await go(s.token.connect(w.alice).approve(w.bob.address, ethers.MaxUint256));
    await go(s.token.connect(w.bob).transferFrom(w.alice.address, w.bob.address, 500n * E18));
    assert.strictEqual(await s.token.allowance(w.alice.address, w.bob.address), ethers.MaxUint256);
  });
  it("accepts a signed permit once, and refuses a replay or an expired one", async () => {
    const value = 50n * E18, deadline = BigInt(await now()) + 3600n;
    const domain = { name: "Meridian", version: "1", chainId: (await provider.getNetwork()).chainId, verifyingContract: s.token.target };
    const types = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" },
      { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
    const sign = async (nonce: BigNumberish, dl: BigNumberish) => ethers.Signature.from(await w.alice.signTypedData(domain, types,
      { owner: w.alice.address, spender: w.bob.address, value, nonce, deadline: dl }));
    const sig = await sign(0n, deadline);
    await go(s.token.connect(w.mallory).permit(w.alice.address, w.bob.address, value, deadline, sig.v, sig.r, sig.s));
    assert.strictEqual(await s.token.allowance(w.alice.address, w.bob.address), value);
    await reverts(s.token.connect(w.mallory).permit(w.alice.address, w.bob.address, value, deadline, sig.v, sig.r, sig.s), "ERC2612InvalidSigner");
    const late = await sign(1n, BigInt(await now()) - 1n);
    await reverts(s.token.permit(w.alice.address, w.bob.address, value, BigInt(await now()) - 1n, late.v, late.r, late.s), "ERC2612ExpiredSignature");
  });
  it("burns only the holder's own tokens or an approved amount", async () => {
    await fund(w.alice.address, 100n * E18);
    await reverts(s.token.connect(w.mallory).burnFrom(w.alice.address, E18), "ERC20InsufficientAllowance");
    await go(s.token.connect(w.alice).approve(w.bob.address, E18));
    await go(s.token.connect(w.bob).burnFrom(w.alice.address, E18));
    assert.strictEqual(await bal(w.alice.address), 99n * E18);
  });
});

describe("Token: edge cases", () => {
  it("rejects overdrafts and the zero address", async () => {
    await fund(w.alice.address, 10n * E18);
    await reverts(s.token.connect(w.alice).transfer(w.bob.address, 10n * E18 + 1n), "ERC20InsufficientBalance");
    await reverts(s.token.connect(w.alice).transfer(ethers.ZeroAddress, 1n), "ERC20InvalidReceiver");
    await reverts(s.token.connect(w.alice).approve(ethers.ZeroAddress, 1n), "ERC20InvalidSpender");
    await reverts(s.token.connect(w.alice).burn(10n * E18 + 1n), "ERC20InsufficientBalance");
  });
  it("refuses a genesis that is not exactly 600M, mismatched lists or no minter", async () => {
    const F = await factoryOf("MeridianToken"), a = w.alice.address;
    await reverts(F.deploy(a, [a], [599_999_999n * E18]), "BadGenesis");
    await reverts(F.deploy(a, [a, a], [600_000_000n * E18]), "BadGenesis");
    await reverts(F.deploy(ethers.ZeroAddress, [a], [600_000_000n * E18]), "BadGenesis");
  });
  it("lets the emission minter reach the lifetime cap exactly and never pass it", async () => {
    await rpc("hardhat_impersonateAccount", s.emission.target);
    await rpc("hardhat_setBalance", s.emission.target, "0xde0b6b3a7640000");
    const minter = new ethers.JsonRpcSigner(provider, s.emission.target);
    await go(s.token.connect(w.liquidity).burn(80_000_000n * E18)); // burning makes no room for new minting
    await reverts(s.token.connect(minter).mint(w.alice.address, 400_000_000n * E18 + 1n), "CapExceeded");
    await go(s.token.connect(minter).mint(w.alice.address, 400_000_000n * E18));
    assert.strictEqual(await s.token.everMinted(), 1_000_000_000n * E18);
    await reverts(s.token.connect(minter).mint(w.alice.address, 1n), "CapExceeded");
  });
  it("has no owner, pause, blacklist, upgrade or flash-mint function", async () => {
    const names = s.token.interface.fragments.filter((f: any) => f.type === "function").map((f: any) => f.name.toLowerCase());
    for (const bad of ["owner", "pause", "blacklist", "freeze", "upgrade", "flash", "setminter"])
      assert.ok(!names.some((n: string) => n.includes(bad)), `token exposes ${bad}`);
  });
  it("mints nothing before the first emission period, and a payment too small for a fee costs no fee", async () => {
    await go(s.emission.poke(10));
    assert.strictEqual(await s.emission.emitted(), 0n);
    await fund(w.alice.address, 333n);
    await go(s.token.connect(w.alice).approve(s.router.target, 333n));
    await go(s.router.connect(w.alice).pay(w.merchant.address, 333n, id("tiny")));
    assert.strictEqual(await bal(w.merchant.address), 333n);
  });
  it("refuses a payment without an allowance", async () => {
    await fund(w.alice.address, 100n * E18);
    await reverts(s.router.connect(w.alice).pay(w.merchant.address, 100n * E18, id("x")), "ERC20InsufficientAllowance");
  });
});
