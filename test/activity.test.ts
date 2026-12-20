import { assert } from "chai";
import { mergeTransfers, saveTransfers, savedTransfers, type Transfer } from "../frontend/src/lib/activity";

const transfer = (block: number, index = 0): Transfer => ({ tx: `0x${block}`, index, block, from: "0xa", to: "0xb", value: "1000000000000000000" });
function browser(full = false) {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); data.set(key, value); },
  };
}

describe("wallet: saved activity", () => {
  it("keeps payments across visits, without repeats and newest first", () => {
    const store = browser();
    saveTransfers(() => store, "one", "0xa", [transfer(5), transfer(7)]);
    saveTransfers(() => store, "one", "0xa", [transfer(7), transfer(6), transfer(7, 1)]);
    assert.deepEqual(savedTransfers(() => store, "one", "0xa").map((t) => [t.block, t.index]), [[7, 1], [7, 0], [6, 0], [5, 0]]);
    assert.lengthOf(mergeTransfers([transfer(1)], [transfer(1)]), 1);
  });

  it("keeps each wallet and deployment apart", () => {
    const store = browser();
    saveTransfers(() => store, "one", "0xa", [transfer(5)]);
    assert.isEmpty(savedTransfers(() => store, "one", "0xb"));
    assert.isEmpty(savedTransfers(() => store, "two", "0xa"));
  });

  it("keeps the newest 200", () => {
    const store = browser();
    saveTransfers(() => store, "one", "0xa", Array.from({ length: 250 }, (_, i) => transfer(i)));
    const list = savedTransfers(() => store, "one", "0xa");
    assert.lengthOf(list, 200);
    assert.equal(list[0].block, 249);
  });

  it("ignores damaged data and full storage", () => {
    const store = browser();
    saveTransfers(() => store, "one", "0xa", [transfer(5)]);
    const [key] = store.data.keys();
    for (const bad of ["{", "5", '{"a":1}']) {
      store.data.set(key, bad);
      assert.isEmpty(savedTransfers(() => store, "one", "0xa"));
    }
    store.data.set(key, JSON.stringify([null, 5, {}, { ...transfer(1), value: "-1" }, transfer(2)]));
    assert.deepEqual(savedTransfers(() => store, "one", "0xa"), [transfer(2)]);
    const blocked = () => { throw new Error("SecurityError"); };
    saveTransfers(() => browser(true), "one", "0xa", [transfer(5)]);
    saveTransfers(blocked, "one", "0xa", [transfer(5)]);
    assert.isEmpty(savedTransfers(blocked, "one", "0xa"));
  });
});
