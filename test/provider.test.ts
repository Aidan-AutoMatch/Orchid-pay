// The network connection: refused requests are repeated, real errors are not, and long searches stay in order.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { assert } from "chai";
import { LOG_RANGE, scan } from "../frontend/src/lib/payments";
import { PatientProvider, isLimited } from "../frontend/src/lib/provider";

const LIMITED = { code: -32007, message: "25/second request limit reached" };

describe("network connection", () => {
  let server: Server, provider: PatientProvider, seen: Record<string, number>, answer: (method: string, time: number) => object;

  beforeEach(async () => {
    seen = {};
    server = createServer(async (request, response) => {
      let text = "";
      for await (const part of request) text += part;
      const body = JSON.parse(text), list = Array.isArray(body) ? body : [body];
      const answers = list.map(({ id, method }: { id: number; method: string }) =>
        ({ jsonrpc: "2.0", id, ...answer(method, (seen[method] = (seen[method] ?? 0) + 1)) }));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    provider = new PatientProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 84532, { staticNetwork: true, cacheTimeout: -1 });
  });
  afterEach(() => { provider.destroy(); server.close(); });

  it("repeats only the requests that were refused for arriving too fast", async () => {
    answer = (method, time) => (method === "eth_chainId" || time > 1 ? { result: method === "eth_chainId" ? "0x14a34" : "0x7" } : { error: LIMITED });
    const [chain, block] = await Promise.all([provider.send("eth_chainId", []), provider.send("eth_blockNumber", [])]);
    assert.deepEqual([chain, block], ["0x14a34", "0x7"]);
    assert.deepEqual(seen, { eth_chainId: 1, eth_blockNumber: 2 });
  });

  it("does not repeat a real error, and gives up in the end", async () => {
    answer = (method) => ({ error: method === "eth_blockNumber" ? LIMITED : { code: -32000, message: "nonce too low" } });
    const failure = async (method: string) => provider.send(method, []).then(() => null, (error) => error);
    assert.isFalse(isLimited(await failure("eth_chainId")));
    assert.equal(seen.eth_chainId, 1);
    assert.isTrue(isLimited(await failure("eth_blockNumber"))); // the relayer treats this as "check before you pay again"
    assert.equal(seen.eth_blockNumber, 5);
  }).timeout(10_000);

  it("searches every block once and in order, and stops when told", async () => {
    const parts: [number, number][] = [], seenTo: number[] = [];
    await scan(10, 10 + LOG_RANGE * 5, async (from, to) => { parts.push([from, to]); return to; }, (result, to) => {
      assert.equal(result, to);
      seenTo.push(to);
    }, 2, 1);
    assert.lengthOf(parts, 6);
    assert.deepEqual(parts[0], [10, 9 + LOG_RANGE]);
    for (let i = 1; i < parts.length; i++) assert.equal(parts[i][0], parts[i - 1][1] + 1);
    assert.equal(parts.at(-1)![1], 10 + LOG_RANGE * 5);
    assert.deepEqual(seenTo, [...seenTo].sort((a, b) => a - b));
    let searches = 0;
    await scan(0, LOG_RANGE * 10, async () => ++searches, () => true, 2, 1);
    assert.equal(searches, 2);
    await scan(5, 4, async () => assert.fail("nothing to search"), () => {});
  });
});
