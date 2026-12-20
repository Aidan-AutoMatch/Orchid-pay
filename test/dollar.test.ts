import { expect } from "chai";
import { MaxUint256, Wallet, ZeroAddress, parseEther } from "ethers";
import { DAY, E18, factoryOf, go, now, ep, s as coin, w } from "./helpers";
import { DollarSystem, deployDollar } from "../scripts/deployDollar";

const SUPPLY = 1_000_000n;
const CLAIM_TYPE = { Claim: [
  { name: "sender", type: "address" }, { name: "claimAddress", type: "address" }, { name: "destination", type: "address" },
  { name: "relayer", type: "address" }, { name: "minBonus", type: "uint256" }] };

/** The dollar version, deployed beside the coin system the shared fixture already made. */
async function dollars(): Promise<Record<keyof DollarSystem, any>> {
  return deployDollar(factoryOf, w.deployer, {
    entryPoint: String(ep.target), riskSigner: w.risk.address, council: w.council.address, holder: w.deployer.address,
    referencePrice: 333_333_333_333_333n, deposit: parseEther("1"), stake: parseEther("0.1"), supply: SUPPLY,
  });
}

describe("Dollar version", () => {
  it("creates the whole supply once, with no way to make more", async () => {
    const d = await dollars();
    expect(await d.token.symbol()).to.equal("tUSD");
    expect(await d.token.decimals()).to.equal(18n);
    expect(await d.token.totalSupply()).to.equal(SUPPLY * E18);
    expect(await d.token.balanceOf(w.deployer.address)).to.equal(SUPPLY * E18);
    expect(d.token.interface.hasFunction("mint")).to.equal(false);
  });

  it("wires the paymaster, gas reserve and router together and hands them to the council", async () => {
    const d = await dollars();
    expect(await d.paymaster.owner()).to.equal(w.council.address);
    expect(await d.paymaster.router()).to.equal(d.router.target);
    expect(await d.paymaster.gasReserve()).to.equal(d.gasReserve.target);
    expect(await d.paymaster.token()).to.equal(d.token.target);
    expect(await d.links.token()).to.equal(d.token.target);
    expect(await d.router.token()).to.equal(d.token.target);
    expect(await ep.balanceOf(d.paymaster.target)).to.equal(parseEther("1"));
    expect(await d.paymaster.minRate()).to.be.greaterThan(0n);
  });

  it("splits a shop payment: merchant, gas reserve and collector, with nothing burned", async () => {
    const d = await dollars();
    const amount = 1_000n * E18, fee = (amount * 30n) / 10_000n, gas = (fee * 3_000n) / 10_000n;
    await go(d.token.transfer(w.alice.address, amount));
    await go(d.token.connect(w.alice).approve(d.router.target, amount));
    const supply = await d.token.totalSupply();
    await expect(d.router.connect(w.alice).pay(w.merchant.address, amount, `0x${"11".repeat(32)}`))
      .to.emit(d.router, "Paid").withArgs(w.alice.address, w.merchant.address, `0x${"11".repeat(32)}`, amount, fee);
    expect(await d.token.balanceOf(w.merchant.address)).to.equal(amount - fee);
    expect(await d.token.balanceOf(d.gasReserve.target)).to.equal(gas);
    expect(await d.token.balanceOf(w.council.address)).to.equal(fee - gas);
    expect(await d.token.balanceOf(w.alice.address)).to.equal(0n);
    expect(await d.token.totalSupply()).to.equal(supply);
    expect(await d.router.burnBps()).to.equal(0n);
  });

  it("only lets the council change the router's terms, and caps the fee", async () => {
    const d = await dollars();
    await expect(d.router.connect(w.mallory).setParams(10, 1_000)).to.be.revertedWithCustomError(d.router, "AccessControlUnauthorizedAccount");
    await expect(d.router.connect(w.council).setParams(51, 1_000)).to.be.revertedWithCustomError(d.router, "BadParams");
    await go(d.router.connect(w.council).setParams(20, 5_000));
    expect(await d.router.feeBps()).to.equal(20n);
  });

  it("sends a dollar link to someone with no wallet, and pays the relayer's fee", async () => {
    const d = await dollars();
    const amount = 25n * E18, relayFee = E18 / 2n, key = Wallet.createRandom(), friend = Wallet.createRandom().address;
    await go(d.token.transfer(w.alice.address, 100n * E18));
    await go(d.token.connect(w.alice).approve(d.links.target, MaxUint256));
    await go(d.links.connect(w.alice).create(key.address, amount, relayFee, (await now()) + DAY));
    const domain = { name: "Meridian ClaimableLinks", version: "1", chainId: 31337, verifyingContract: d.links.target };
    const claim = { sender: w.alice.address, claimAddress: key.address, destination: friend, relayer: ZeroAddress, minBonus: 0n };
    await go(d.links.connect(w.keeper).claim(claim, await key.signTypedData(domain, CLAIM_TYPE, claim), 0, "0x"));
    expect(await d.token.balanceOf(friend)).to.equal(amount);
    expect(await d.token.balanceOf(w.keeper.address)).to.equal(relayFee);
    expect(await d.links.totalLocked()).to.equal(0n);
  });

  it("returns an unclaimed dollar link to the sender after it expires", async () => {
    const d = await dollars();
    const key = Wallet.createRandom();
    await go(d.token.transfer(w.alice.address, 10n * E18));
    await go(d.token.connect(w.alice).approve(d.links.target, MaxUint256));
    await go(d.links.connect(w.alice).create(key.address, 8n * E18, E18, (await now()) + DAY));
    await expect(d.links.refund(w.alice.address, key.address)).to.be.revertedWithCustomError(d.links, "LinkNotExpired");
    await (await import("./helpers")).skip(DAY + 10);
    await go(d.links.refund(w.alice.address, key.address));
    expect(await d.token.balanceOf(w.alice.address)).to.equal(10n * E18);
  });

  it("leaves the coin system untouched", async () => {
    await dollars();
    expect(await coin.token.symbol()).to.equal("MRD");
  });
});
