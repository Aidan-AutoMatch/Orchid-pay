// The same rules must hold in one server's memory and in the shared database, so both stores run the same tests.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { assert } from "chai";
import { MemoryStore, RedisStore, openStore, upstash, type LimitStore, type RedisCommand } from "../frontend/src/lib/limit-store";
import { RateLimitError } from "../frontend/src/lib/rate-limit";
const RedisMock = require("ioredis-mock");

const GWEI = 1_000_000_000n;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function refused(work: Promise<unknown>, type: new (...args: any[]) => Error = Error, text = /./): Promise<Error> {
  try {
    await work;
  } catch (error) {
    assert.instanceOf(error, type);
    assert.match((error as Error).message, text);
    return error as Error;
  }
  throw new Error("the call was allowed");
}

let databases = 0;
function database() {
  const redis = new RedisMock({ port: 7_000 + databases++ });
  const command: RedisCommand = ([name, ...args]) => redis[String(name).toLowerCase()](...args.map(String));
  return { redis, command };
}

const stores: [string, () => LimitStore][] = [
  ["memory", () => new MemoryStore()],
  ["shared database", () => new RedisStore(database().command, "test", "secret")],
];

for (const [name, open] of stores) {
  describe(`limit store: ${name}`, () => {
    it("counts against every rule or none, and can take a hit back once", async () => {
      const store = open();
      const ip = { key: "ip", limit: 2, windowMs: 60_000 }, wallet = { key: "wallet", limit: 1, windowMs: 60_000, message: "Wallet full." };
      const release = await store.take(ip, wallet);
      await refused(store.take(ip, wallet), RateLimitError, /Wallet full/);
      await store.take(ip); // the refused call did not use up the second IP hit
      await refused(store.take(ip), RateLimitError, /Too many requests/);
      await release();
      await release();
      await store.take(ip, wallet);
      await refused(store.take(ip), RateLimitError);
    });

    it("lets only the limit through when many requests arrive together", async () => {
      const store = open(), rule = { key: "rush", limit: 5, windowMs: 60_000 };
      const results = await Promise.allSettled(Array.from({ length: 30 }, () => store.take(rule)));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
    });

    it("stops at the daily budget and corrects to the real cost once", async () => {
      const store = open(), cap = 100n * GWEI;
      const settle = await store.reserve("relayer", 60n * GWEI, cap);
      await refused(store.reserve("relayer", 41n * GWEI, cap), RateLimitError, /budget/);
      await store.reserve("faucet", 100n * GWEI, cap); // each payer has its own budget
      await settle(10n * GWEI);
      await settle(0n);
      await refused(store.reserve("relayer", 91n * GWEI, cap), RateLimitError);
      await store.reserve("relayer", 90n * GWEI, cap);
    });

    it("never gives two requests the same nonce, and goes on after a failure", async () => {
      const store = open(), used: number[] = [];
      let active = 0;
      const send = (fail = false) => store.inTurn("wallet", async (lowest) => {
        assert.equal(++active, 1, "two requests were sending at once");
        await sleep(5);
        active--;
        if (fail) throw new Error("not sent");
        const nonce = Math.max(7, lowest); // the network keeps answering 7, as a slow RPC server would
        used.push(nonce);
        return { nonce, result: nonce };
      });
      const results = await Promise.allSettled([send(), send(true), send(), send()]);
      assert.equal(results.filter((r) => r.status === "rejected").length, 1);
      assert.deepEqual(used, [7, 8, 9]);
    }).timeout(20_000);
  });
}

describe("limit store: several servers", () => {
  it("shares limits, budgets and nonces between two servers", async () => {
    const { command } = database();
    const [a, b] = [0, 1].map(() => new RedisStore(command, "test", "secret"));
    const rule = { key: "ip", limit: 2, windowMs: 60_000 };
    await a.take(rule);
    await b.take(rule);
    await refused(a.take(rule), RateLimitError);
    await a.reserve("relayer", 60n * GWEI, 100n * GWEI);
    await refused(b.reserve("relayer", 60n * GWEI, 100n * GWEI), RateLimitError);
    const send = (store: RedisStore) => store.inTurn("wallet", async (lowest) => ({ nonce: lowest, result: lowest }));
    assert.deepEqual((await Promise.all([send(a), send(b), send(a)])).sort(), [0, 1, 2]);
  });

  it("frees places as the window moves, and says how long to wait", async () => {
    let now = Date.now();
    const store = new RedisStore(database().command, "test", "secret", { clock: () => now });
    const rule = { key: "a", limit: 2, windowMs: 60_000 };
    await store.take(rule);
    now += 20_000;
    await store.take(rule);
    const error = await refused(store.take(rule), RateLimitError);
    assert.equal((error as RateLimitError).retryAfterSeconds, 40);
    now += 40_000;
    await store.take(rule);
    await refused(store.take(rule), RateLimitError);
  });

  it("starts a new budget each day, and a late correction leaves it alone", async () => {
    let now = Date.now();
    const store = new RedisStore(database().command, "test", "secret", { clock: () => now });
    const late = await store.reserve("relayer", 100n * GWEI, 100n * GWEI);
    now += 86_400_000;
    await late(0n);
    await store.reserve("relayer", 100n * GWEI, 100n * GWEI);
    await refused(store.reserve("relayer", GWEI, 100n * GWEI), RateLimitError);
  });

  it("recovers when a server stops while it holds a wallet, and gives up if the wait is too long", async () => {
    const { command } = database();
    const store = new RedisStore(command, "test", "secret", { lockMs: 400, maxWaitMs: 5_000 });
    const hasty = new RedisStore(command, "test", "secret", { lockMs: 400, maxWaitMs: 50 });
    const stuck = store.inTurn("wallet", () => sleep(1_500).then(() => ({ nonce: 1, result: "late" })));
    await sleep(20);
    await refused(hasty.inTurn("wallet", async () => ({ nonce: 1, result: "" })), RateLimitError, /busy/);
    assert.equal(await store.inTurn("wallet", async () => ({ nonce: 2, result: "next" })), "next");
    await stuck;
  }).timeout(10_000);

  it("stores no IP address or wallet, and every key expires", async () => {
    const { redis, command } = database();
    const store = new RedisStore(command, "test", "secret");
    await store.take({ key: "relay:ip:203.0.113.9", limit: 2, windowMs: 60_000 });
    await store.reserve("relayer", GWEI, 100n * GWEI);
    await store.inTurn("wallet", async () => ({ nonce: 1, result: 1 }));
    const keys: string[] = await redis.keys("*");
    assert.lengthOf(keys, 3); // the lock is gone
    for (const key of keys) {
      assert.notInclude(key, "203.0.113.9");
      assert.isAbove(await redis.pttl(key), 0, key);
    }
  });
});

describe("limit store: connection", () => {
  it("sends commands the way Upstash expects, and refuses requests when it fails", async () => {
    const seen: unknown[] = [];
    let status = 200, reply = '{"result":"OK"}';
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (part) => { body += part; }).on("end", () => {
        seen.push([request.method, request.headers.authorization, JSON.parse(body)]);
        response.writeHead(status).end(reply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const command = upstash(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "token", 1_000);
    const { error } = console;
    console.error = () => {};
    try {
      assert.equal(await command(["SET", "a", 1]), "OK");
      assert.deepEqual(seen[0], ["POST", "Bearer token", ["SET", "a", "1"]]);
      reply = '{"result":null}';
      assert.isNull(await command(["GET", "b"]));
      [status, reply] = [401, '{"error":"WRONGPASS"}'];
      await refused(new RedisStore(command, "test", "secret").take({ key: "a", limit: 9, windowMs: 1_000 }), Error, /not available/);
      await new Promise((resolve) => server.close(resolve));
      await refused(command(["GET", "a"]), Error, /not available/);
    } finally {
      console.error = error;
      server.close();
    }
  });

  it("refuses to run on Vercel without the shared database", () => {
    const { error } = console;
    console.error = () => {};
    try {
      const url = "https://example.upstash.io";
      assert.throws(() => openStore("baseSepolia", { VERCEL: "1" }), /not set up/);
      assert.throws(() => openStore("baseSepolia", { UPSTASH_REDIS_REST_URL: url }), /not set up/);
      assert.throws(() => openStore("baseSepolia", { KV_REST_API_URL: "http://example.com", KV_REST_API_TOKEN: "t" }), /not set up/);
      assert.instanceOf(openStore("baseSepolia", { VERCEL: "1", KV_REST_API_URL: url, KV_REST_API_TOKEN: "t" }), RedisStore);
      assert.instanceOf(openStore("baseSepolia", {}), MemoryStore);
      assert.instanceOf(openStore("local", {}), MemoryStore);
    } finally {
      console.error = error;
    }
  });
});
