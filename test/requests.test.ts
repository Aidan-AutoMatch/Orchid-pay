// Payment requests: the QR link, matching payments to requests, and paying a seller from a real passkey wallet.
import { assert } from "chai";
import { Contract } from "ethers";
import { joinPurchases, type Transfer } from "../frontend/src/lib/activity";
import { findPayment, incoming } from "../frontend/src/lib/payments";
import {
  invoiceOf, matchPayments, newRequestId, parseRequest, readCode, requestUrl, savePayment, savedPayment, savedRequests,
  updateRequests, type PayRequest, type SavedRequest,
} from "../frontend/src/lib/requests";
import { CALL_GAS } from "../frontend/src/lib/userop";
import { Call, E18, PAID, Passkey, art, bal, buildOp, ep, fund, go, passkey, provider, s, send, w } from "./helpers";

const SITE = "https://wallet.example";
const hashOf = (url: string) => new URL(url).hash;

describe("payment requests: links", () => {
  const request = (): PayRequest => ({ kind: "shop", to: w.merchant.address, amount: 12_345_678n * 10n ** 11n, id: newRequestId() });

  it("survives the trip through a link, down to the last decimal", () => {
    for (const amount of [1n, E18, 1_234_567n * E18 + 89n]) {
      for (const kind of ["shop", "friend"] as const) {
        const made = { ...request(), amount, kind };
        assert.deepEqual(parseRequest(hashOf(requestUrl(SITE, s.token.target, made)), s.token.target), made);
      }
    }
  });

  it("refuses damaged and tampered links", () => {
    const made = request(), hash = hashOf(requestUrl(SITE, s.token.target, made));
    const flip = (c: string) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
    const at = made.to.search(/[a-fA-F]/);
    const typo = made.to.slice(0, at) + flip(made.to[at]) + made.to.slice(at + 1);
    const bad = [
      "", "#", hash.slice(0, 60), hash.replace(made.to, typo), hash.replace(made.to, made.to.toLowerCase()),
      hash.replace(made.to, s.token.target), hash.replace("for=shop", "for=other"),
      hash.replace(/mrd=[^&]+/, "mrd=0"), hash.replace(/mrd=[^&]+/, "mrd=-5"), hash.replace(/mrd=[^&]+/, "mrd=1e9"),
      hash.replace(made.id.slice(2), "zz"),
    ];
    for (const link of bad) assert.isNull(parseRequest(link, s.token.target), link);
    assert.equal(parseRequest(hash, w.alice.address), "old");
  });

  it("opens only this app's codes", () => {
    const url = requestUrl(SITE, s.token.target, request());
    assert.deepEqual(readCode(url, SITE, s.token.target), { open: url.slice(SITE.length) });
    assert.deepEqual(readCode(` ${w.bob.address} `, SITE, s.token.target), { address: w.bob.address });
    for (const text of ["", "hello", url.replace("wallet.example", "wallet.example.evil.com"), `${SITE}/other#a`, `${SITE}/pay`,
      "javascript:alert(1)", url.replace("https", "http"), url.replace("wallet.example", "wallet.example@evil.com")]) {
      assert.isNull(readCode(text, SITE, s.token.target), text);
    }
  });
});

describe("payment requests: matching", () => {
  const saved = (kind: "shop" | "friend", amount: bigint, block: number): SavedRequest =>
    ({ kind, to: "0xme", amount: String(amount), id: newRequestId(), block });
  const paid = (tx: string, block: number, amount: bigint, invoice?: string) => ({ tx, block, amount, invoice, payer: "0xyou", fee: 0n });

  it("needs the right invoice and the full price for a sale", () => {
    const sale = saved("shop", 10n, 5);
    const open = (...found: Parameters<typeof matchPayments>[1]) => !matchPayments([sale], found)[0].receipt;
    assert.isTrue(open(paid("a", 6, 9n, invoiceOf(sale.id))));
    assert.isTrue(open(paid("a", 6, 10n, invoiceOf(newRequestId()))));
    assert.isTrue(open(paid("a", 6, 10n)));
    assert.isTrue(open(paid("a", 5, 10n, invoiceOf(sale.id))));
    assert.isFalse(open(paid("a", 6, 10n, invoiceOf(sale.id))));
  });

  it("uses each transfer from a friend once, newest request first", () => {
    const old = saved("friend", 10n, 1), recent = saved("friend", 10n, 3);
    const once = matchPayments([recent, old], [paid("a", 4, 10n), paid("a", 4, 10n)]);
    assert.deepEqual(once.map((r) => r.receipt?.tx), ["a", undefined]);
    const twice = matchPayments(once, [paid("a", 4, 10n), paid("b", 6, 10n)]);
    assert.deepEqual(twice.map((r) => r.receipt?.tx), ["a", "b"]);
    assert.isUndefined(matchPayments([old], [paid("c", 4, 11n)])[0].receipt);
  });

  it("keeps lists and payments apart, and ignores damaged data", () => {
    const data = new Map<string, string>();
    const store = () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
    const sale = saved("shop", 1n, 1);
    for (let i = 0; i < 25; i++) updateRequests(store, "one", "0xa", (l) => ({ next: i, items: [sale, ...l.items] }));
    assert.lengthOf(savedRequests(store, "one", "0xa").items, 20);
    assert.isEmpty(savedRequests(store, "one", "0xb").items);
    savePayment(store, "one", sale.id, { block: 7 });
    assert.equal(savedPayment(store, "one", sale.id)?.block, 7);
    assert.isNull(savedPayment(store, "two", sale.id));
    for (const key of data.keys()) data.set(key, "{");
    assert.isEmpty(savedRequests(store, "one", "0xa").items);
    assert.isNull(savedPayment(store, "one", sale.id));
  });
});

describe("payment requests: on chain", () => {
  const price = 250n * E18;
  let key: Passkey, phone: Passkey, user: string, config: any;
  const approveDevice = (): Call =>
    [user, 0, new Contract(user, art.PasskeyAccount.abi).interface.encodeFunctionData("approveDevice", [phone.x, phone.y])];
  const purchase = (id: string, approval = price): Call[] => [
    [s.token.target, 0, s.token.interface.encodeFunctionData("approve", [s.router.target, approval])],
    [s.router.target, 0, s.router.interface.encodeFunctionData("pay", [w.merchant.address, price, invoiceOf(id)])]];
  async function run(calls: Call[], device?: Passkey) {
    const receipt = await send(await buildOp(key, calls, { mode: PAID, device }));
    const event = receipt.logs.map((log: any) => (log.address === ep.target ? ep.interface.parseLog(log) : null))
      .find((e: any) => e?.name === "UserOperationEvent");
    return { ok: event.args.success as boolean, receipt };
  }

  beforeEach(async () => {
    key = passkey();
    phone = passkey();
    user = await s.factory.addressOf(key.x, key.y, 0);
    await fund(user, 10_000n * E18);
    config = { accounts: { faucet: w.liquidity.address }, contracts: { links: { address: s.links?.target }, paymaster: { address: s.paymaster.target }, referrals: { address: w.council.address } } };
  });

  it("pays a seller with the wallet's very first payment, inside the app's gas limit", async () => {
    const id = newRequestId(), from = await provider.getBlockNumber() + 1;
    const op = await buildOp(key, [approveDevice(), ...purchase(id)], { mode: PAID, callGas: CALL_GAS });
    const before = await bal(w.merchant.address);
    const receipt = await send(op);
    const fee = (price * 30n) / 10_000n;
    assert.equal((await bal(w.merchant.address)) - before, price - fee);
    assert.equal(await s.token.allowance(user, s.router.target), 0n);

    const to = receipt.blockNumber, request: PayRequest = { kind: "shop", to: w.merchant.address, amount: price, id };
    const seen = await incoming(s as any, config, w.merchant.address, from, to);
    assert.lengthOf(seen, 1); // the transfer inside the purchase is not counted again
    const [item] = matchPayments([{ ...request, amount: String(price), block: from - 1 }], seen);
    assert.deepEqual(item.receipt, { tx: receipt.hash, block: to, payer: user, fee: String(fee) });
    assert.equal((await findPayment(s as any, request, "", from, to))?.tx, receipt.hash);
    assert.isUndefined(await findPayment(s as any, { ...request, id: newRequestId() }, "", from, to));
  });

  it("refuses to leave an approval open after paying", async () => {
    assert.isFalse((await run([approveDevice(), ...purchase(newRequestId(), price + 1n)])).ok);
  });

  it("counts a purchase against the daily limit", async () => {
    const limit: Call = [user, 0, new Contract(user, art.PasskeyAccount.abi).interface.encodeFunctionData("setDailyLimit", [price * 3n / 2n])];
    assert.isTrue((await run([approveDevice(), limit])).ok);
    assert.isTrue((await run(purchase(newRequestId()), phone)).ok);
    assert.isFalse((await run(purchase(newRequestId()), phone)).ok);
  });

  it("finds a friend's transfer, but not test MRD", async () => {
    const from = await provider.getBlockNumber() + 1;
    await fund(w.bob.address, price); // comes from the account that stands in for the faucet
    const { receipt } = await run([approveDevice(), [s.token.target, 0, s.token.interface.encodeFunctionData("transfer", [w.bob.address, price])]]);
    const seen = await incoming(s as any, config, w.bob.address, from, receipt.blockNumber);
    assert.deepEqual(seen.map((p) => [p.tx, p.payer, p.amount]), [[receipt.hash, user, price]]);
    const request: PayRequest = { kind: "friend", to: w.bob.address, amount: price, id: newRequestId() };
    assert.equal((await findPayment(s as any, request, user, from, receipt.blockNumber))?.tx, receipt.hash);
  });

  it("shows a purchase as one line with the full price", async () => {
    const { receipt } = await run([approveDevice(), ...purchase(newRequestId())]);
    const list: Transfer[] = receipt.logs.filter((l: any) => l.address === s.token.target).map((l: any) => ({ l, e: s.token.interface.parseLog(l) }))
      .filter(({ e }: any) => e?.name === "Transfer")
      .map(({ l, e }: any) => ({ tx: l.transactionHash, index: l.index, block: l.blockNumber, from: e.args.from, to: e.args.to, value: String(e.args.value) }));
    const joined = joinPurchases(list, user, s.paymaster.target).filter((t) => t.from === user);
    const toSeller = joined.filter((t) => t.to === w.merchant.address);
    assert.lengthOf(toSeller, 4);
    assert.equal(toSeller.reduce((sum, t) => sum + BigInt(t.value), 0n), price);
    assert.isTrue(joined.some((t) => t.to === s.paymaster.target)); // the network fee stays its own line
  });
});
