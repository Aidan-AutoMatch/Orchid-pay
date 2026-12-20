// Stress test. Many people use the real web server at once, on a slow local chain, while cheats try to spend twice and
// the network drops out. Then it checks every balance on the chain against what people signed.
//   Set-up is in the README. Run: node scripts/stress.js [people] [rounds]
const http = require("node:http"), crypto = require("node:crypto"), path = require("node:path");
const E = require("ethers");
const { contracts: c, accounts } = require(path.join(__dirname, "../frontend/src/contracts/contracts.json"));
const { concat, toBeHex, getBytes, hexlify, keccak256, TypedDataEncoder, parseEther, formatEther, ZeroHash } = E;

const PEOPLE = Number(process.argv[2] || 60), ROUNDS = Number(process.argv[3] || 5);
const SITE = "http://localhost:3000", CHAIN = 31337, NODE_PORT = 8546, PROXY_PORT = 8545;
const LATENCY_MS = 60; // each network call, about what a hosted RPC server takes
const coder = E.AbiCoder.defaultAbiCoder();
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const p = new E.JsonRpcProvider(`http://127.0.0.1:${NODE_PORT}`, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
const C = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, new E.Contract(v.address, v.abi, p)]));
const account = C.account.interface;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (list) => list[crypto.randomInt(list.length)];

// --- A network between the server and the chain that is slow, and can fail ---
//   deaf: requests still reach the chain, but every reply is lost.   down: nothing gets through.
const net = { latency: 0, mode: "up" };
const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (d) => chunks.push(d)).on("end", async () => {
    await wait(net.latency);
    if (net.mode === "down") return req.socket.destroy();
    const out = http.request({ port: NODE_PORT, host: "127.0.0.1", method: "POST", headers: { "content-type": "application/json" } }, (r) => {
      const parts = [];
      r.on("data", (d) => parts.push(d)).on("end", () => { if (net.mode === "deaf") return req.socket.destroy(); res.writeHead(r.statusCode, { "content-type": "application/json" }); res.end(Buffer.concat(parts)); });
    });
    out.on("error", () => req.socket.destroy());
    out.end(Buffer.concat(chunks));
  });
});

// --- Software passkeys ---
const makeKey = () => {
  const k = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }), j = k.publicKey.export({ format: "jwk" });
  const hex = (b) => `0x${Buffer.from(b, "base64url").toString("hex").padStart(64, "0")}`;
  return { priv: k.privateKey, x: hex(j.x), y: hex(j.y) };
};
const keyId = (k) => keccak256(coder.encode(["bytes32", "bytes32"], [k.x, k.y]));
const sign = (k, message) => {
  const b = crypto.sign("sha256", message, { key: k.priv, dsaEncoding: "ieee-p1363" });
  let s = BigInt(hexlify(b.subarray(32)));
  if (s > N / 2n) s = N - s;
  return [hexlify(b.subarray(0, 32)), toBeHex(s, 32)];
};
const deviceSign = (k, hash) => concat([keyId(k), ...sign(k, getBytes(hash))]);
const passkeySign = (k, hash) => {
  const data = `{"type":"webauthn.get","challenge":"${Buffer.from(getBytes(hash)).toString("base64url")}","origin":"${SITE}","crossOrigin":false}`;
  const auth = Buffer.concat([crypto.createHash("sha256").update("localhost").digest(), Buffer.from([0x1d, 0, 0, 0, 0])]);
  const [r, s] = sign(k, Buffer.concat([auth, crypto.createHash("sha256").update(data).digest()]));
  return coder.encode(["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"], [r, s, data.indexOf('"challenge"'), data.indexOf('"type"'), auth, data]);
};

// --- Talking to the server ---
const times = {}, replies = {};
async function api(route, body, ip, label) {
  const start = performance.now();
  const r = await fetch(SITE + route, { method: "POST", headers: { "content-type": "application/json", origin: SITE, "x-forwarded-for": ip }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  if (label) (times[label] ??= []).push(performance.now() - start);
  let json;
  try { json = JSON.parse(text); } catch { throw Object.assign(new Error(`not JSON: ${text.slice(0, 80)}`), { status: r.status }); }
  if (!r.ok) {
    const key = `${r.status} ${json.error}`;
    replies[key] = (replies[key] ?? 0) + 1;
    throw Object.assign(new Error(json.error), { status: r.status });
  }
  return json;
}

const pair = (a, b) => concat([toBeHex(a, 16), toBeHex(b, 16)]);
const OP = { PackedUserOperation: [["sender", "address"], ["nonce", "uint256"], ["initCode", "bytes"], ["callData", "bytes"], ["accountGasLimits", "bytes32"], ["preVerificationGas", "uint256"], ["gasFees", "bytes32"], ["paymasterAndData", "bytes"]].map(([name, type]) => ({ name, type })) };
const ops = [], claims = []; // everything that was signed, to compare with the chain at the end

async function signed(who, calls, effect) {
  const { key, phone, address } = who, first = (await p.getCode(address)) === "0x";
  if (first) calls = [[address, 0n, account.encodeFunctionData("approveDevice", [phone.x, phone.y])], ...calls];
  const base = (await p.getBlock("latest")).baseFeePerGas;
  let max = base * 2n + 2_000_000n;
  if (max < 10_000_000n) max = 10_000_000n;
  const op = {
    sender: address, nonce: String(await C.entryPoint.getNonce(address, 0)),
    initCode: first ? concat([c.factory.address, C.factory.interface.encodeFunctionData("create", [key.x, key.y, 0])]) : "0x",
    callData: account.encodeFunctionData("execute", [`0x01${"00".repeat(31)}`, coder.encode(["tuple(address,uint256,bytes)[]"], [calls])]),
    accountGasLimits: pair(first ? 900_000n : 500_000n, 400_000n), preVerificationGas: "50000", gasFees: pair(2_000_000n, max), paymasterAndData: "0x", signature: "0x",
  };
  const answer = await api("/api/sponsor", { op }, who.ip, "fee quote");
  if (answer.free) op.gasFees = `0x${"00".repeat(32)}`;
  else op.paymasterAndData = answer.paymasterAndData;
  const { signature: _, ...message } = op;
  const hash = TypedDataEncoder.hash({ name: "ERC4337", version: "1", chainId: CHAIN, verifyingContract: c.entryPoint.address }, OP, message);
  op.signature = concat([keyId(key), deviceSign(phone, hash), passkeySign(key, hash)]);
  const record = { who, hash, effect, told: "nothing" };
  ops.push(record);
  return { op, record };
}
const relay = async ({ op, record }, who, label = "payment") => {
  try {
    const r = await api("/api/relay", { type: "operation", op }, who.ip, label);
    record.told = "paid";
    return r;
  } catch (e) {
    if (record.told !== "paid") record.told = e.message;
    throw e;
  }
};

const token = (name, args) => [c.token.address, 0n, C.token.interface.encodeFunctionData(name, args)];
const random = () => parseEther(String(1 + crypto.randomInt(40))) + BigInt(crypto.randomInt(1_000_000));
const transfer = (from, to, v) => signed(from, [token("transfer", [to.address, v])], [[from, -v], [to, v]]);
const purchase = (from, shop, v) => signed(from, [token("approve", [c.router.address, v]), [c.router.address, 0n, C.router.interface.encodeFunctionData("pay", [shop.address, v, E.id("x")])]],
  [[from, -v], [shop, v - (v * 30n) / 10_000n]]);
async function makeLink(from, v) {
  const link = { key: E.Wallet.createRandom(), from, v }, fee = parseEther("1");
  const deadline = (await p.getBlock("latest")).timestamp + 7 * 86_400;
  await relay(await signed(from, [token("approve", [c.links.address, v + fee]), [c.links.address, 0n, C.links.interface.encodeFunctionData("create", [link.key.address, v, fee, deadline])]], [[from, -v - fee]]), from, "make link");
  return link;
}
const A = ["sender", "claimAddress", "destination", "relayer"].map((name) => ({ name, type: "address" }));
async function claim(link, to) {
  const message = { sender: link.from.address, claimAddress: link.key.address, destination: to.address, relayer: accounts.relayer, minBonus: "0" };
  const signature = await link.key.signTypedData({ name: "Meridian ClaimableLinks", version: "1", chainId: CHAIN, verifyingContract: c.links.address }, { Claim: [...A, { name: "minBonus", type: "uint256" }] }, message);
  return api("/api/relay", { type: "claim", claim: message, signature }, to.ip, "claim link");
}
async function faucet(who) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const hash = TypedDataEncoder.hash({ name: "Meridian Faucet", version: "1", chainId: CHAIN, verifyingContract: c.token.address }, { FaucetRequest: [{ name: "wallet", type: "address" }, { name: "issuedAt", type: "uint256" }] }, { wallet: who.address, issuedAt });
  await api("/api/faucet", { address: who.address, x: who.key.x, y: who.key.y, issuedAt, signature: passkeySign(who.key, hash) }, who.ip, "faucet");
}

let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", name, detail); };
const wins = async (list) => (await Promise.allSettled(list)).filter((r) => r.status === "fulfilled").length;

async function main() {
  await new Promise((ok, no) => proxy.once("error", no).listen(PROXY_PORT, "127.0.0.1", ok));
  await p.send("evm_setAutomine", [false]);
  await p.send("evm_setIntervalMining", [200]); // Base makes five blocks a second
  net.latency = LATENCY_MS;
  const startBlock = await p.getBlockNumber(), relayerEth = await p.getBalance(accounts.relayer), fund = await C.entryPoint.balanceOf(c.paymaster.address);
  const person = async (i) => { const key = makeKey(); return { i, key, phone: makeKey(), ip: `10.${i >> 8}.${i & 255}.1`, address: await C.factory.addressOf(key.x, key.y, 0) }; };
  const people = await Promise.all(Array.from({ length: PEOPLE }, (_, i) => person(i)));
  const newcomers = await Promise.all(Array.from({ length: PEOPLE }, (_, i) => person(1_000 + i)));
  const everyone = [...people, ...newcomers];
  const open = performance.now(), seconds = () => ((performance.now() - open) / 1000).toFixed(0);

  console.log(`\n${PEOPLE} people ask for test MRD in the same moment`);
  const retry = async (run, tries = 4) => { for (let i = 1; ; i++) try { return await run(); } catch (e) { if (i === tries) throw e; await wait(1_500 * i); } };
  const funded = await wins(people.map((who) => faucet(who)));
  check("everyone got it at the first try", funded === PEOPLE, `${funded} of ${PEOPLE}, ${seconds()} s`);
  await Promise.allSettled(people.map(async (who) => { if ((await C.token.balanceOf(who.address)) === 0n) await retry(() => faucet(who)); }));

  console.log(`\n${PEOPLE} people each make ${ROUNDS} payments, all at once`);
  let sent = 0, refused = 0, free = [...newcomers];
  const began = performance.now();
  await Promise.all(people.map(async (who) => {
    for (let i = 0; i < ROUNDS; i++) {
      try {
        const kind = crypto.randomInt(4), other = pick(people.filter((x) => x !== who));
        if (kind === 0) await claim(await makeLink(who, random()), free.pop() ?? other);
        else await relay(await (kind === 1 ? transfer : purchase)(who, other, random()), who);
        sent++;
      } catch { refused++; }
    }
  }));
  const took = (performance.now() - began) / 1000;
  check("every payment went through", refused === 0, `${sent} sent, ${refused} refused, ${took.toFixed(0)} s, ${((sent / took) * 60).toFixed(0)} a minute`);

  console.log("\nCheats, while others keep paying");
  const [thief, victim, ...others] = people;
  const crowd = Promise.allSettled(others.slice(0, 15).map(async (who) => relay(await transfer(who, pick(others.filter((x) => x !== who)), random()), who)));
  const twice = await transfer(thief, victim, random());
  check("one payment sent 10 times at once counts once", await wins(Array.from({ length: 10 }, () => relay(twice, thief, null))) === 1);
  const link = await makeLink(victim, random());
  check("one link claimed by 10 people at once pays one", await wins(others.slice(0, 10).map((who) => claim(link, who))) === 1);
  const everything = (await C.token.balanceOf(thief.address)) - parseEther("3");
  const both = await Promise.all(others.slice(0, 3).map((to) => transfer(thief, to, everything)));
  check("the whole balance signed to 3 people pays one", await wins(both.map((x) => relay(x, thief, null))) === 1);
  const forged = await transfer(victim, thief, random());
  forged.op.signature = `${forged.op.signature.slice(0, -2)}${forged.op.signature.endsWith("00") ? "01" : "00"}`;
  const changed = await transfer(victim, thief, random());
  changed.op.callData = changed.op.callData.replace(/.{2}$/, (x) => (x === "01" ? "02" : "01"));
  check("a payment changed after signing is refused", await wins([relay(changed, thief, null)]) === 0);
  const flood = await Promise.allSettled(Array.from({ length: 400 }, (_, i) => api("/api/relay", i % 2 ? "{bad" : { type: "operation", op: { sender: "0x1" } }, "66.6.6.6")));
  check("400 junk requests from one address are cut off", flood.filter((r) => r.reason?.status === 429).length >= 250, `${flood.filter((r) => r.reason?.status === 429).length} blocked by the limit`);
  const calm = (await crowd).filter((r) => r.status === "fulfilled").length;
  check("the others were not disturbed", calm === 15, `${calm} of 15`);

  console.log("\nDuring 30 payments, replies from the network get lost for 2 seconds, then it is down for 5");
  const during = others.slice(0, 30).map(async (who, i) => { await wait(i * 100); return relay(await transfer(who, pick(others.filter((x) => x !== who)), random()), who, "during outage"); });
  const ended = wins(during);
  await wait(4_500);
  net.mode = "deaf";
  await wait(2_000);
  net.mode = "down";
  await wait(5_000);
  net.mode = "up";
  const survived = await ended;
  console.log(`     ${survived} of ${during.length} were confirmed to the user`);
  await wait(6_000);
  const again = await wins(others.slice(0, 20).map(async (who) => relay(await transfer(who, pick(others.filter((x) => x !== who)), random()), who)));
  check("the server works again by itself", again === Math.min(20, others.length), `${again} of 20`);

  console.log("\nThe books");
  await wait(6_000);
  const results = new Map((await C.entryPoint.queryFilter("UserOperationEvent", startBlock)).map((e) => [e.args.userOpHash, e]));
  const fees = new Map((await C.paymaster.queryFilter("GasPaid", startBlock)).map((e) => [e.transactionHash, e.args.mrdCharged]));
  const book = new Map(everyone.map((x) => [x, 0n])), add = (who, v) => book.set(who, book.get(who) + v);
  for (const who of everyone) add(who, 0n);
  const byAddress = new Map(everyone.map((x) => [x.address, x]));
  for (const e of await C.token.queryFilter(C.token.filters.Transfer(accounts.faucet), startBlock)) add(byAddress.get(e.args.to), e.args.value);
  for (const e of await C.links.queryFilter("LinkClaimed", startBlock)) add(byAddress.get(e.args.destination), e.args.amount + e.args.bonus);
  let lied = 0, unsure = 0, reverted = 0;
  for (const { who, hash, effect, told } of ops) {
    const e = results.get(hash);
    if (told === "paid" && !e?.args.success) lied++;
    if (told !== "paid" && e?.args.success) { unsure++; if (!/Check your balance/.test(told)) console.log("     sent, but the user was told:", told); }
    if (!e) continue;
    add(who, -(fees.get(e.transactionHash) ?? 0n));
    if (e.args.success) for (const [x, v] of effect) add(x, v); else reverted++;
  }
  let wrong = 0;
  for (const [who, expected] of book) if ((await C.token.balanceOf(who.address)) !== expected) { wrong++; console.log("     wrong:", who.address, formatEther(await C.token.balanceOf(who.address)), "expected", formatEther(expected)); }
  check(`all ${book.size} balances match what people signed, to the last digit`, wrong === 0);
  check("nobody was told a payment worked when it did not", lied === 0);
  console.log(`     ${unsure} payments went through although the user saw an error; ${reverted} failed on chain`);
  const moves = await C.token.queryFilter("Transfer", 0), holders = new Map();
  for (const { args: [from, to, v] } of moves) { holders.set(from, (holders.get(from) ?? 0n) - v); holders.set(to, (holders.get(to) ?? 0n) + v); }
  holders.delete(E.ZeroAddress);
  check("all MRD adds up to the total supply", [...holders.values()].reduce((a, b) => a + b, 0n) === await C.token.totalSupply());
  check("the links contract holds exactly what is locked", (await C.token.balanceOf(c.links.address)) === (await C.links.totalLocked()) + (await C.links.bonusPool()));
  let lost = 0, txs = 0, gas = 0n;
  for (let b = startBlock + 1, end = await p.getBlockNumber(); b <= end; b++) for (const hash of (await p.getBlock(b)).transactions) {
    const r = await p.getTransactionReceipt(hash);
    if (r.from === accounts.relayer) { txs++; gas += r.gasUsed; if (r.status !== 1) lost++; }
  }
  check("no relayer transaction was wasted", lost === 0, `${lost} of ${txs} failed`);
  check("nothing is stuck", (await p.getTransactionCount(accounts.relayer, "pending")) === (await p.getTransactionCount(accounts.relayer, "latest")));
  console.log(`     gas for each relay: ${gas / BigInt(txs || 1)}. Relayer ${formatEther((await p.getBalance(accounts.relayer)) - relayerEth)} ETH, gas fund ${formatEther((await C.entryPoint.balanceOf(c.paymaster.address)) - fund)} ETH`);

  console.log("\nWaiting times in seconds (typical / slowest 5% / worst)");
  for (const [label, list] of Object.entries(times)) {
    list.sort((a, b) => a - b);
    const at = (q) => (list[Math.min(list.length - 1, Math.floor(list.length * q))] / 1000).toFixed(1);
    console.log(`     ${label.padEnd(14)} ${at(0.5)} / ${at(0.95)} / ${at(1)}   (${list.length})`);
  }
  console.log("\nRefusals"); for (const [text, n] of Object.entries(replies).sort((a, b) => b[1] - a[1])) console.log(`     ${n} x ${text}`);
  console.log(failed ? `\n${failed} checks FAILED` : "\nAll checks passed");
}
main().then(() => process.exit(failed ? 1 : 0), (e) => { console.error(e); process.exit(1); });
