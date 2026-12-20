// The platform fee: exact math, the settings, a real sale from a passkey wallet, and free payments between people.
import { assert } from "chai";
import { Contract, concat } from "ethers";
import { percent, platformBps, platformFee, splitFee, splitSale, swapFeeParams } from "../frontend/src/lib/fees";
import { isFree, type FreeTargets } from "../frontend/src/lib/free";
import { findPayment, incoming } from "../frontend/src/lib/payments";
import { checkOperation } from "../frontend/src/lib/policy";
import { invoiceOf, matchPayments, newRequestId, receiptOf, type PayRequest } from "../frontend/src/lib/requests";
import type { UserOp as WireOp } from "../frontend/src/lib/types";
import { CALL_GAS, NO_GAS_FEES } from "../frontend/src/lib/userop";
import {
  Call, E18, MODE, PAID, Passkey, art, assertion, bal, buildOp, coder, deviceSignature, ep, fund, go, keyId, now, passkey,
  provider, s, send, w,
} from "./helpers";

const TREASURY = "0x884C6DdFA00a3d66b3477F30C000653f2a66D865";
const ZERO = `0x${"00".repeat(20)}`;

describe("fees: exact math", () => {
  it("takes exactly 1% and never loses or makes a unit", () => {
    assert.deepEqual(splitFee(1_000n * E18, 100), { grossAmount: 1_000n * E18, feeAmount: 10n * E18, netAmount: 990n * E18 });
    for (const gross of [0n, 1n, 99n, 100n, 101n, 12_345_678_901_234_567_891n, 10n ** 27n]) {
      const { feeAmount, netAmount } = splitFee(gross, 100);
      assert.equal(feeAmount, gross / 100n);
      assert.equal(feeAmount + netAmount, gross);
    }
    assert.equal(splitFee(5n, 0).feeAmount, 0n);
    for (const [amount, bps] of [[-1n, 100], [1n, -1], [1n, 10_001]] as const) assert.throws(() => splitFee(amount, bps), RangeError);
  });

  it("takes the coin fee from what is left after the platform fee", () => {
    const sale = splitSale(1_000n * E18, 100, 30n);
    assert.equal(sale.feeAmount, 10n * E18);
    assert.equal(sale.routed, 990n * E18);
    assert.equal(sale.coinFee, 297n * E18 / 100n);
    assert.equal(sale.netAmount, 98_703n * E18 / 100n);
    assert.equal(sale.feeAmount + sale.coinFee + sale.netAmount, sale.grossAmount);
  });

  it("shows percentages", () => {
    assert.deepEqual([100, 30n, 25, 5, 0, 150].map(percent), ["1.0%", "0.3%", "0.25%", "0.05%", "0.0%", "1.5%"]);
  });

  it("stops when the settings are missing or wrong", () => {
    assert.deepEqual(platformFee(TREASURY, "100"), { treasury: TREASURY, bps: 100 });
    for (const address of ["", "0x1", ZERO, TREASURY.replace("884C", "884c")]) assert.throws(() => platformFee(address, "100"), /not set up/, address);
    for (const bps of ["", "1%", "-1", "1001", "0100", "1.5"]) assert.throws(() => platformFee(TREASURY, bps), /not set up/, bps);
    assert.equal(platformBps("5000"), 0);
  });

  it("gives swap services the same fee and address", () => {
    assert.deepEqual(swapFeeParams(w.bob.address, { treasury: TREASURY, bps: 100 }),
      { swapFeeRecipient: TREASURY, swapFeeBps: "100", swapFeeToken: w.bob.address });
  });
});

describe("fees: on chain", () => {
  let key: Passkey, phone: Passkey, user: string, targets: FreeTargets;
  const account = () => new Contract(user, art.PasskeyAccount.abi).interface;
  const approveDevice = (): Call => [user, 0, account().encodeFunctionData("approveDevice", [phone.x, phone.y])];
  const transfer = (to: string, amount: bigint): Call => [s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [to, amount])];
  const approve = (to: string, amount: bigint): Call => [s.token.target, 0, s.token.interface.encodeFunctionData("approve", [to, amount])];
  const execute = (...calls: Call[]) => account().encodeFunctionData("execute", [MODE, coder.encode(["tuple(address,uint256,bytes)[]"], [calls])]);

  beforeEach(async () => {
    [key, phone] = [passkey(), passkey()];
    user = await s.factory.addressOf(key.x, key.y, 0);
    targets = { token: s.token.target, links: s.links.target, referrals: w.council.address };
    await fund(user, 2_000n * E18);
  });

  it("pays the seller, the treasury and the burn in one sale, and both sides recognise it", async () => {
    const price = 1_000n * E18, sale = splitSale(price, 100, await s.router.feeBps()), id = newRequestId();
    const from = await provider.getBlockNumber() + 1, supply = await s.token.totalSupply();
    const receipt = await send(await buildOp(key, [approveDevice(), transfer(TREASURY, sale.feeAmount), approve(s.router.target, sale.routed),
      [s.router.target, 0, s.router.interface.encodeFunctionData("pay", [w.merchant.address, sale.routed, invoiceOf(id)])]], { mode: PAID, callGas: CALL_GAS }));
    assert.equal(await bal(TREASURY), 10n * E18);
    assert.equal(await bal(w.merchant.address), sale.netAmount);
    assert.equal(supply - (await s.token.totalSupply()), sale.coinFee / 2n);
    assert.equal(await s.token.allowance(user, s.router.target), 0n);

    const to = receipt.blockNumber, request: PayRequest = { kind: "shop", to: w.merchant.address, amount: price, id };
    const config: any = { accounts: { faucet: w.liquidity.address }, contracts: { links: { address: s.links.target }, paymaster: { address: s.paymaster.target } } };
    const seen = await incoming(s as any, config, w.merchant.address, from, to);
    const item = { ...request, amount: String(price), block: from - 1 };
    const expected = { tx: receipt.hash, block: to, payer: user, fee: String(sale.coinFee), platform: String(10n * E18) };
    assert.deepEqual(matchPayments([item], seen, 100)[0].receipt, expected);
    assert.isUndefined(matchPayments([item], seen, 99)[0].receipt); // one unit too little is not paid
    assert.deepEqual(receiptOf((await findPayment(s as any, request, "", from, to, 100))!, price), expected);
  });

  /** An operation with a gas price of zero and no paymaster. */
  async function free(...calls: Call[]) {
    const op = await buildOp(key, calls, { mode: PAID });
    Object.assign(op, { gasFees: NO_GAS_FEES, paymasterAndData: "0x" });
    const hash = await ep.getUserOpHash(op);
    op.signature = concat([keyId(key), deviceSignature(hash, phone), assertion(key, hash)]);
    return op;
  }

  it("sends a first payment to a friend for free, and every unit arrives", async () => {
    const op = await free(approveDevice(), transfer(w.bob.address, 2_000n * E18)); // the whole balance, so any fee would fail
    assert.isTrue(isFree(op.sender, op.callData, targets));
    const deposit = await ep.balanceOf(s.paymaster.target);
    const receipt = await send(op);
    const event = receipt.logs.map((l: any) => (l.address === ep.target ? ep.interface.parseLog(l) : null)).find((e: any) => e?.name === "UserOperationEvent");
    assert.isTrue(event.args.success);
    assert.equal(event.args.actualGasCost, 0n);
    assert.equal(await bal(w.bob.address), 2_000n * E18);
    assert.equal(await bal(user), 0n);
    assert.equal(await ep.balanceOf(s.paymaster.target), deposit);
  });

  it("makes a link for free, and every unit is in it", async () => {
    const expires = (await now()) + 86_400;
    const op = await free(approveDevice(), approve(s.links.target, 2_000n * E18),
      [s.links.target, 0, s.links.interface.encodeFunctionData("create", [w.bob.address, 2_000n * E18, 0, expires])]);
    assert.isTrue(isFree(op.sender, op.callData, targets));
    await send(op);
    const link = await s.links.links(user, w.bob.address);
    assert.deepEqual([link.amount, link.relayFee, await bal(user)], [2_000n * E18, 0n, 0n]);
  });

  it("gives nothing else away for free", async () => {
    const one = transfer(w.bob.address, 1n), self = (name: string, args: unknown[]): Call => [user, 0, account().encodeFunctionData(name, args)];
    const create = (amount: bigint, fee: bigint): Call => [s.links.target, 0, s.links.interface.encodeFunctionData("create", [w.bob.address, amount, fee, 9_999_999_999])];
    const ok: Call[][] = [[one], [approveDevice(), one], [self("queuePayment", [w.bob.address, 1])], [self("sendQueued", [1])],
      [[s.links.target, 0, s.links.interface.encodeFunctionData("refund", [user, w.bob.address])]], [approve(s.links.target, 5n), create(5n, 0n)]];
    for (const calls of ok) assert.isTrue(isFree(user, execute(...calls), targets));
    const no: Call[][] = [
      [], [approveDevice()], [one, one], [transfer(w.bob.address, 0n)], [[s.token.target, 1, one[2]]], [approveDevice(), approveDevice(), one],
      [approve(s.links.target, 5n)], [create(5n, 0n)], [approve(s.links.target, 5n), create(5n, 1n)], [approve(s.links.target, 6n), create(5n, 0n)],
      [approve(s.links.target, 5n), one], [approve(s.router.target, 5n), one], [self("setDailyLimit", [1]), one], [self("setDailyLimit", [1])],
      [[s.links.target, 0, s.links.interface.encodeFunctionData("refund", [w.bob.address, w.bob.address])]],
      [approve(s.router.target, 5n), [s.router.target, 0, s.router.interface.encodeFunctionData("pay", [w.bob.address, 5, invoiceOf(newRequestId())])]],
      [[w.mallory.address, 0, "0x"], one],
    ];
    for (const [i, calls] of no.entries()) assert.isFalse(isFree(user, execute(...calls), targets), `case ${i}`);
    assert.isFalse(isFree(user, `${execute(one)}00`, targets));
    assert.isFalse(isFree(user, "0x", targets));
    assert.isFalse(isFree(w.bob.address, execute(approveDevice(), one), targets));
  });

  it("accepts a gas price of zero only for free operations", async () => {
    const op = await free(transfer(w.bob.address, 1n));
    const wire = { ...op, nonce: String(op.nonce), preVerificationGas: String(op.preVerificationGas) } as WireOp;
    checkOperation(wire, s.factory.target, true);
    assert.throws(() => checkOperation(wire, s.factory.target), /gas price/);
    const paid = await buildOp(key, [], { mode: PAID });
    assert.throws(() => checkOperation({ ...wire, gasFees: paid.gasFees }, s.factory.target, true), /gas price/);
  });
});
