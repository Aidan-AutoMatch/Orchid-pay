import { expect } from "chai";
import { HDNodeWallet, JsonRpcSigner, MaxUint256, Signature, Wallet, ZeroAddress, concat, toBeHex } from "ethers";
import { Call, DAY, E18, PAID, Passkey, asGov, bal, buildOp, fund, go, now, passkey, provider, s, send, skip, w } from "./helpers";

const GIFT = 100n * E18, FEE = 2n * E18, BONUS = 20n * E18, HOUR = 3600;
interface Claim { sender: string; claimAddress: string; destination: string; relayer: string; minBonus: bigint }
interface Pass { deadline: number | bigint; signature: string }
const NO_PASS: Pass = { deadline: 0, signature: "0x" };
const CLAIM_TYPE = { Claim: [
  { name: "sender", type: "address" }, { name: "claimAddress", type: "address" }, { name: "destination", type: "address" },
  { name: "relayer", type: "address" }, { name: "minBonus", type: "uint256" }] };
const BONUS_TYPE = { Bonus: [
  { name: "sender", type: "address" }, { name: "claimAddress", type: "address" },
  { name: "destination", type: "address" }, { name: "deadline", type: "uint256" }] };

// Everything below signs the way a browser would, from the published types and not from the contract's own hash.
const domain = (over = {}) => ({ name: "Meridian ClaimableLinks", version: "1", chainId: 31337, verifyingContract: s.links.target, ...over });
const ephemeral = () => Wallet.createRandom();
const newWallet = () => Wallet.createRandom().address; // a recipient with no ETH, no MRD and no history
const expiry = async (seconds: number = DAY) => (await now()) + seconds;
const claimOf = (sender: string, key: HDNodeWallet, destination: string, over: Partial<Claim> = {}): Claim =>
  ({ sender, claimAddress: key.address, destination, relayer: ZeroAddress, minBonus: 0n, ...over });
const signClaim = (key: HDNodeWallet, c: Claim, over = {}) => key.signTypedData(domain(over), CLAIM_TYPE, c);
const approve = async (c: Claim, signer: HDNodeWallet = w.risk, ttl = HOUR): Promise<Pass> => {
  const deadline = (await now()) + ttl;
  const { sender, claimAddress, destination } = c;
  return { deadline, signature: await signer.signTypedData(domain(), BONUS_TYPE, { sender, claimAddress, destination, deadline }) };
};
const submit = (c: Claim, signature: string, pass = NO_PASS, relayer: JsonRpcSigner = w.keeper): Promise<any> =>
  s.links.connect(relayer).claim(c, signature, pass.deadline, pass.signature);
const refuses = (p: Promise<any>, error: string) => expect(p).to.be.revertedWithCustomError(s.links as any, error);

async function give(who: JsonRpcSigner, amount = 10_000n * E18) {
  await fund(who.address, amount);
  await go(s.token.connect(who).approve(s.links.target, MaxUint256));
}
async function createLink(who: JsonRpcSigner = w.alice, seconds: number = DAY, amount = GIFT, fee = FEE) {
  const key = ephemeral();
  await go(s.links.connect(who).create(key.address, amount, fee, await expiry(seconds)));
  return key;
}
/** Creates a link and claims it for `destination` with a genuine risk service approval. */
async function welcome(who: JsonRpcSigner, destination: string, signer = w.risk) {
  const key = await createLink(who), c = claimOf(who.address, key, destination);
  await go(submit(c, await signClaim(key, c), await approve(c, signer)));
}

describe("ClaimableLinks: creating links", () => {
  beforeEach(() => give(w.alice));

  it("locks the gift and the relay fee against the one-time address", async () => {
    const key = ephemeral(), expiresAt = await expiry(), before = await bal(w.alice.address);
    await expect(s.links.connect(w.alice).create(key.address, GIFT, FEE, expiresAt))
      .to.emit(s.links as any, "LinkCreated").withArgs(w.alice.address, key.address, GIFT, FEE, expiresAt);
    expect(before - (await bal(w.alice.address))).to.equal(GIFT + FEE);
    expect(await bal(s.links.target)).to.equal(GIFT + FEE);
    expect(await s.links.totalLocked()).to.equal(GIFT + FEE);
    expect(await s.links.bonusPool()).to.equal(0n);
    expect([...(await s.links.links(w.alice.address, key.address))]).to.deep.equal([GIFT, FEE, BigInt(expiresAt), 1n]);
  });
  it("rejects a zero address, a zero amount and expiry times outside one hour to one year", async () => {
    const create = async (address: string, amount: bigint, seconds: number) =>
      s.links.connect(w.alice).create(address, amount, 0, await expiry(seconds));
    await refuses(create(ZeroAddress, GIFT, DAY), "BadClaimAddress");
    await refuses(create(newWallet(), 0n, DAY), "BadAmount");
    await refuses(create(newWallet(), GIFT, HOUR - 60), "BadDuration");
    await refuses(create(newWallet(), GIFT, 365 * DAY + 60), "BadDuration");
  });
  it("needs the sender's allowance and balance", async () => {
    const until = await expiry();
    await expect(s.links.connect(w.bob).create(newWallet(), GIFT, 0, until))
      .to.be.revertedWithCustomError(s.token as any, "ERC20InsufficientAllowance");
    await go(s.token.connect(w.bob).approve(s.links.target, MaxUint256));
    await expect(s.links.connect(w.bob).create(newWallet(), GIFT, 0, until))
      .to.be.revertedWithCustomError(s.token as any, "ERC20InsufficientBalance");
  });
  it("cannot be blocked by someone who copies the one-time address first", async () => {
    await give(w.mallory);
    const key = ephemeral(), until = await expiry(), to = newWallet();
    await go(s.links.connect(w.mallory).create(key.address, 1n, 0, until));
    await go(s.links.connect(w.alice).create(key.address, GIFT, FEE, until));
    const c = claimOf(w.alice.address, key, to);
    await go(submit(c, await signClaim(key, c)));
    expect(await bal(to)).to.equal(GIFT);
  });
});

describe("ClaimableLinks: gasless claiming", () => {
  beforeEach(() => give(w.alice));

  it("pays the exact gift to a wallet with zero ETH, and the relay fee to the relayer", async () => {
    const key = await createLink(), to = newWallet(), c = claimOf(w.alice.address, key, to);
    const signature = await signClaim(key, c);
    await expect(submit(c, signature)).to.emit(s.links as any, "LinkClaimed")
      .withArgs(w.alice.address, key.address, to, GIFT, 0n);
    expect(await bal(to)).to.equal(GIFT);
    expect(await bal(w.keeper.address)).to.equal(FEE);
    expect(await provider.getBalance(to)).to.equal(0n);
    expect(await provider.getBalance(key.address)).to.equal(0n);
    expect(await s.links.totalLocked()).to.equal(0n);
    expect(await bal(s.links.target)).to.equal(0n);
  });
  it("runs create, claim and the first spend through the paymaster with nobody holding ETH", async () => {
    const account = (k: Passkey): Promise<string> => s.factory.addressOf(k.x, k.y, 0);
    const [sender, relayer, recipient] = [passkey(), passkey(), passkey()];
    const [from, via, to] = await Promise.all([sender, relayer, recipient].map(account));
    await fund(from, 200n * E18);
    await fund(via, 10n * E18); // the relayer's float, needed for the paymaster's temporary hold
    const op = { mode: PAID, maxFee: 2n * 10n ** 7n }, key = ephemeral();
    const on = (c: typeof s.token, name: string, args: unknown[]): Call => [c.target, 0, c.interface.encodeFunctionData(name, args)];

    await send(await buildOp(sender, [on(s.token, "approve", [s.links.target, GIFT + FEE]),
      on(s.links, "create", [key.address, GIFT, FEE, await expiry()])], op));
    expect(await bal(s.links.target)).to.equal(GIFT + FEE);

    const c = claimOf(from, key, to, { relayer: via });
    const claimCall = on(s.links, "claim", [c, await signClaim(key, c), 0, "0x"]);
    const float = await bal(via);
    await send(await buildOp(relayer, [claimCall], op));
    expect(await bal(to)).to.equal(GIFT); // the recipient's account does not even exist on chain yet
    expect(await provider.getCode(to)).to.equal("0x");
    const gas = float + FEE - (await bal(via));
    console.log(`      claim gas paid by the relayer, with account creation: ${Number(gas) / 1e18} MRD`);
    expect(gas).to.be.lessThan(FEE); // the fee covers the relayer's gas

    await send(await buildOp(recipient, [on(s.token, "transfer", [w.bob.address, 50n * E18])], op));
    expect(await bal(w.bob.address)).to.equal(50n * E18);
    for (const a of [from, via, to, key.address]) expect(await provider.getBalance(a)).to.equal(0n);

    // Replaying the claim costs the relayer gas and moves nothing else.
    const [held, left] = [await bal(to), await bal(via)];
    await send(await buildOp(relayer, [claimCall], op));
    expect(await bal(to)).to.equal(held);
    expect(await bal(via)).to.be.lessThan(left);
  });
  it("stops a relayer from redirecting the money or changing any signed field", async () => {
    const key = await createLink(), c = claimOf(w.alice.address, key, newWallet(), { relayer: w.keeper.address, minBonus: 1n });
    const signature = await signClaim(key, c);
    await refuses(submit({ ...c, destination: w.mallory.address }, signature), "BadSignature");
    await refuses(submit({ ...c, minBonus: 0n }, signature), "BadSignature");
    await refuses(submit({ ...c, relayer: w.mallory.address }, signature, NO_PASS, w.mallory), "BadSignature");
    await refuses(submit({ ...c, relayer: ZeroAddress }, signature, NO_PASS, w.mallory), "BadSignature");
    await refuses(submit(c, signature, NO_PASS, w.mallory), "WrongRelayer");
  });
  it("rejects wrong keys, malformed signatures and destinations that would lose the money", async () => {
    const key = await createLink(), c = claimOf(w.alice.address, key, newWallet());
    await refuses(submit(c, await signClaim(ephemeral(), c)), "BadSignature");
    await refuses(submit(c, "0x"), "BadSignature");
    await refuses(submit(c, "0x" + "00".repeat(65)), "BadSignature");
    for (const destination of [ZeroAddress, s.links.target, s.token.target]) {
      const bad = { ...c, destination };
      await refuses(submit(bad, await signClaim(key, bad)), "BadDestination");
    }
  });
  it("works with no relay fee", async () => {
    const key = await createLink(w.alice, DAY, GIFT, 0n), to = newWallet(), c = claimOf(w.alice.address, key, to);
    await go(submit(c, await signClaim(key, c)));
    expect(await bal(to)).to.equal(GIFT);
    expect(await bal(w.keeper.address)).to.equal(0n);
  });
});

describe("ClaimableLinks: expired links", () => {
  beforeEach(() => give(w.alice));

  it("refunds the gift and the relay fee to the sender, whoever asks", async () => {
    const before = await bal(w.alice.address), key = await createLink();
    await refuses(s.links.connect(w.alice).refund(w.alice.address, key.address), "LinkNotExpired");
    await skip(DAY);
    await expect(s.links.connect(w.mallory).refund(w.alice.address, key.address))
      .to.emit(s.links as any, "LinkRefunded").withArgs(w.alice.address, key.address, GIFT + FEE);
    expect(await bal(w.alice.address)).to.equal(before);
    expect(await bal(w.mallory.address)).to.equal(0n);
    expect(await s.links.totalLocked()).to.equal(0n);
  });
  it("switches from claim to refund at the exact expiry second", async () => {
    const key = ephemeral(), until = await expiry(), c = claimOf(w.alice.address, key, newWallet());
    await go(s.links.connect(w.alice).create(key.address, GIFT, FEE, until));
    const signature = await signClaim(key, c);
    const at = (t: number) => provider.send("evm_setNextBlockTimestamp", [t]).then(() => provider.send("evm_mine", []));
    await at(until - 1);
    // Calls below are simulated against the latest block.
    const claimNow = () => s.links.connect(w.keeper).claim.staticCall(c, signature, 0, "0x", { blockTag: "latest" });
    const refundNow = () => s.links.refund.staticCall(w.alice.address, key.address, { blockTag: "latest" });
    await claimNow();
    await refuses(refundNow(), "LinkNotExpired");
    await at(until);
    await refuses(claimNow(), "LinkExpired");
    await refundNow();
    await go(s.links.refund(w.alice.address, key.address));
  });
  it("never pays a link twice through refund and claim", async () => {
    const claimed = await createLink(), c = claimOf(w.alice.address, claimed, newWallet());
    await go(submit(c, await signClaim(claimed, c)));
    const open = await createLink(), o = claimOf(w.alice.address, open, newWallet());
    await skip(DAY);
    await refuses(s.links.refund(w.alice.address, claimed.address), "LinkNotOpen");
    await go(s.links.refund(w.alice.address, open.address));
    await refuses(s.links.refund(w.alice.address, open.address), "LinkNotOpen");
    await refuses(submit(o, await signClaim(open, o)), "LinkNotOpen");
    await refuses(s.links.refund(w.alice.address, newWallet()), "LinkNotOpen");
  });
});

describe("ClaimableLinks: replay attacks", () => {
  beforeEach(() => give(w.alice));

  it("accepts a claim once, and refuses the mirrored form of its signature", async () => {
    const key = await createLink(), c = claimOf(w.alice.address, key, newWallet()), signature = await signClaim(key, c);
    const { r, s: low, v } = Signature.from(signature);
    const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const mirrored = concat([r, toBeHex(order - BigInt(low), 32), toBeHex(v === 27 ? 28 : 27)]);
    await refuses(submit(c, mirrored), "BadSignature");
    await go(submit(c, signature));
    await refuses(submit(c, signature), "LinkNotOpen");
    await refuses(submit(c, mirrored), "LinkNotOpen");
  });
  it("never lets a sender reuse a one-time address, so old signatures stay dead", async () => {
    const key = await createLink(), until = await expiry(), c = claimOf(w.alice.address, key, newWallet());
    await refuses(s.links.connect(w.alice).create(key.address, GIFT, FEE, until), "LinkExists");
    await go(submit(c, await signClaim(key, c)));
    await refuses(s.links.connect(w.alice).create(key.address, GIFT, FEE, until), "LinkExists");
  });
  it("does not accept a signature made for another sender, chain, contract or version", async () => {
    await give(w.bob);
    const key = await createLink(), c = claimOf(w.alice.address, key, newWallet());
    await go(s.links.connect(w.bob).create(key.address, GIFT, FEE, await expiry()));
    await refuses(submit({ ...c, sender: w.bob.address }, await signClaim(key, c)), "BadSignature");
    for (const over of [{ chainId: 8453 }, { verifyingContract: s.router.target }, { version: "2" }]) {
      await refuses(submit(c, await signClaim(key, c, over)), "BadSignature");
    }
    await go(submit(c, await signClaim(key, c)));
  });
});

describe("ClaimableLinks: welcome bonus and bot farming", () => {
  beforeEach(async () => { await give(w.alice); await fund(s.links.target, 1000n * E18); });

  it("pays an approved first-time wallet once, for ever", async () => {
    const to = newWallet();
    await welcome(w.alice, to);
    expect(await bal(to)).to.equal(GIFT + BONUS);
    await skip(DAY);
    await welcome(w.alice, to);
    expect(await bal(to)).to.equal(2n * GIFT + BONUS);
    expect(await s.links.bonusPool()).to.equal(1000n * E18 - BONUS);
  });
  it("gives a bot that sends links to its own fresh wallets nothing without approval", async () => {
    await give(w.mallory);
    const pool = await s.links.bonusPool();
    for (let i = 0; i < 10; i++) {
      const to = newWallet(), key = await createLink(w.mallory), c = claimOf(w.mallory.address, key, to);
      const pass = [NO_PASS, await approve(c, ephemeral()), await approve(c, w.risk, -HOUR)][i % 3]; // none, forged, expired
      await go(submit(c, await signClaim(key, c), pass));
      expect(await bal(to)).to.equal(GIFT); // its own money back, and no bonus
    }
    expect(await s.links.bonusPool()).to.equal(pool);
  });
  it("does not let one approval serve another wallet, link, sender or deadline", async () => {
    await give(w.mallory);
    const key = await createLink(w.mallory), good = claimOf(w.mallory.address, key, newWallet()), pass = await approve(good);
    const other = await createLink(w.mallory);
    const tries: [HDNodeWallet, Claim, Pass][] = [
      [key, { ...good, destination: newWallet() }, pass],
      [other, { ...good, claimAddress: other.address }, pass],
      [key, good, { ...pass, deadline: pass.deadline as number + 1 }],
    ];
    for (const [k, c, p] of tries) {
      const c1 = { ...c, minBonus: 1n };
      await refuses(submit(c1, await signClaim(k, c1), p), "BonusTooLow");
    }
    await go(s.links.connect(w.alice).create(key.address, GIFT, FEE, await expiry()));
    const c2 = { ...good, sender: w.alice.address, minBonus: 1n };
    await refuses(submit(c2, await signClaim(key, c2), pass), "BonusTooLow");
  });
  it("stops a relayer from dropping the bonus the recipient was promised", async () => {
    const key = await createLink(), to = newWallet(), c = claimOf(w.alice.address, key, to, { minBonus: BONUS });
    const signature = await signClaim(key, c);
    await refuses(submit(c, signature, NO_PASS, w.mallory), "BonusTooLow");
    await go(submit(c, signature, await approve(c)));
    expect(await bal(to)).to.equal(GIFT + BONUS);
  });
  it("limits one sender to five bonuses a day, and still delivers every gift", async () => {
    const wallets = Array.from({ length: 7 }, newWallet);
    // Start early in a day so the loop cannot cross midnight.
    await skip(DAY - ((await now()) % DAY) + 60);
    for (const to of wallets) await welcome(w.alice, to);
    const got = await Promise.all(wallets.map(bal));
    expect(got).to.deep.equal(wallets.map((_, i) => GIFT + (i < 5 ? BONUS : 0n)));
    expect(await s.links.welcomed(wallets[6])).to.equal(false); // can still earn it later
    await skip(DAY);
    await welcome(w.alice, wallets[6]);
    expect(await bal(wallets[6])).to.equal(2n * GIFT + BONUS);
  });
  it("caps a farm with a stolen approval key and unlimited senders at the daily budget, until the council stops it", async () => {
    await go(s.links.connect(await asGov()).setBonus(BONUS, 3n * BONUS, 5));
    await skip(DAY - ((await now()) % DAY) + 60);
    const pool: bigint = await s.links.bonusPool();
    await give(w.mallory); await give(w.bob);
    for (let i = 0; i < 8; i++) await welcome(i % 2 ? w.mallory : w.bob, newWallet());
    expect(pool - (await s.links.bonusPool())).to.equal(3n * BONUS);
    await go(s.links.connect(w.council).revokeBonusSigner());
    await skip(DAY);
    const to = newWallet();
    await welcome(w.mallory, to);
    expect(await bal(to)).to.equal(GIFT);
    expect(pool - (await s.links.bonusPool())).to.equal(3n * BONUS);
  });
  it("never pays a bonus or a withdrawal out of other people's links", async () => {
    const gov = await asGov();
    await createLink(w.alice, DAY, 1000n * E18);
    await refuses(s.links.connect(gov).withdrawBonus(w.mallory.address, 1000n * E18 + 1n), "OverLimit");
    await go(s.links.connect(gov).withdrawBonus(s.treasury.target, 1000n * E18 - BONUS + 1n)); // one wei short of a bonus
    const to = newWallet();
    await welcome(w.alice, to);
    expect(await bal(to)).to.equal(GIFT);
    expect(await s.links.totalLocked()).to.equal(1000n * E18 + FEE);
  });
  it("lets only the timelock change bonuses, inside hard limits, and only the council stop them", async () => {
    const gov = await asGov(), denied = "AccessControlUnauthorizedAccount";
    await refuses(s.links.connect(w.mallory).setBonus(1, 1, 1), denied);
    await refuses(s.links.connect(w.council).setBonusSigner(w.mallory.address), denied);
    await refuses(s.links.connect(w.mallory).withdrawBonus(w.mallory.address, 1), denied);
    await refuses(s.links.connect(w.mallory).revokeBonusSigner(), denied);
    await refuses(s.links.connect(gov).setBonus(200n * E18 + 1n, 0, 0), "OverLimit");
    await refuses(s.links.connect(gov).setBonus(0, 100_000n * E18 + 1n, 0), "OverLimit");
    const signer = ephemeral(), to = newWallet();
    await go(s.links.connect(gov).setBonusSigner(signer.address));
    await welcome(w.alice, to, signer);
    expect(await bal(to)).to.equal(GIFT + BONUS);
  });
});

describe("ClaimableLinks: solvency", () => {
  it("always holds exactly the open links plus the bonus pool across 200 random actions", async () => {
    let seed = 5; // high bits only: the low bits of this generator repeat quickly
    const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return Math.floor((seed / 2147483647) * n); };
    const people = [w.alice, w.bob, w.mallory], open: [JsonRpcSigner, HDNodeWallet, bigint][] = [];
    for (const p of people) await give(p, 100_000n * E18);
    await fund(s.links.target, 500n * E18);
    let locked = 0n, claims = 0, refunds = 0;
    for (let i = 0; i < 200; i++) {
      const action = rnd(10);
      if (action < 5 || !open.length) {
        const who = people[rnd(3)], amount = BigInt(rnd(500) + 1) * E18, fee = BigInt(rnd(3)) * E18;
        open.push([who, await createLink(who, HOUR * (rnd(48) + 2), amount, fee), amount + fee]);
        locked += amount + fee;
      } else if (action < 9) {
        const at = rnd(open.length), [who, key, total] = open[at], c = claimOf(who.address, key, newWallet());
        const late = BigInt((await now()) + 1) >= (await s.links.links(who.address, key.address)).expiresAt;
        if (late) { await go(s.links.refund(who.address, key.address)); refunds++; }
        else { await go(submit(c, await signClaim(key, c), await approve(c))); claims++; }
        open.splice(at, 1); locked -= total;
      } else await skip(rnd(10 * HOUR));
      expect(await s.links.totalLocked()).to.equal(locked);
      expect(await bal(s.links.target)).to.be.at.least(locked);
    }
    expect(claims).to.be.greaterThan(10);
    expect(refunds).to.be.greaterThan(5);
    await skip(3 * DAY);
    for (const [who, key] of open) await go(s.links.refund(who.address, key.address));
    expect(await s.links.totalLocked()).to.equal(0n);
  });
});
