// Saved names and the check for look-alike addresses.
import { assert } from "chai";
import { Wallet, getAddress } from "ethers";
import { alike, imitates, savedPeople, updatePeople, withPerson, type Person } from "../frontend/src/lib/people";
import { parseWallet, readCode, walletUrl } from "../frontend/src/lib/requests";

const SITE = "https://wallet.example", TOKEN = Wallet.createRandom().address, OWN = Wallet.createRandom().address;
const dad = getAddress(`0x1234${"a".repeat(32)}5678`), fake = getAddress(`0x1234${"b".repeat(32)}5678`);

function memory() {
  const data = new Map<string, string>();
  return () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
}

describe("people: saved names", () => {
  it("saves, renames and removes people, apart for each wallet", () => {
    const store = memory();
    updatePeople(store, "d1", OWN, (list) => withPerson(list, { name: "  Dad ", address: dad.toLowerCase() }));
    assert.deepEqual(savedPeople(store, "d1", OWN), [{ name: "Dad", address: dad }]);
    updatePeople(store, "d1", OWN, (list) => withPerson(list, { name: "Father", address: dad }));
    assert.deepEqual(savedPeople(store, "d1", OWN), [{ name: "Father", address: dad }]);
    assert.deepEqual(savedPeople(store, "d2", OWN), []);
    assert.deepEqual(savedPeople(store, "d1", TOKEN), []);
    updatePeople(store, "d1", OWN, () => []);
    assert.deepEqual(savedPeople(store, "d1", OWN), []);
  });

  it("refuses an empty name and two people with one name", () => {
    const list = withPerson([], { name: "Dad", address: dad });
    assert.throws(() => withPerson(list, { name: "  ", address: OWN }), "Enter a name");
    assert.throws(() => withPerson(list, { name: "dad", address: OWN }), "already have someone called dad");
  });

  it("ignores damaged saved data", () => {
    const store = memory();
    for (const text of ["{", "5", "null", `[null,{"name":"x"},{"name":"x","address":"0x1"},{"name":" ","address":"${dad}"}]`]) {
      store().setItem(`meridian-people:d1:${OWN}`, text);
      assert.deepEqual(savedPeople(store, "d1", OWN), [], text);
    }
  });
});

describe("people: look-alike addresses", () => {
  const people: Person[] = [{ name: "Dad", address: dad }];
  it("spots an address that only looks the same when shortened", () => {
    assert.isTrue(alike(dad, fake));
    assert.isFalse(alike(dad, dad.toLowerCase()));
    assert.isFalse(alike(dad, OWN));
  });
  it("says who is being imitated, and leaves real ones alone", () => {
    assert.equal(imitates(fake, OWN, people, []), "Dad's address");
    assert.equal(imitates(fake, OWN, people, [fake]), "Dad's address"); // even after one wrong payment
    assert.equal(imitates(fake, OWN, [], [dad]), "an address you paid before");
    assert.equal(imitates(fake, dad, [], []), "your own address");
    assert.isNull(imitates(dad, OWN, people, [fake]));
    assert.isNull(imitates(OWN, dad, people, [dad]));
  });
});

describe("people: a wallet's own code", () => {
  it("carries the address, and the scanner reads it", () => {
    const url = walletUrl(SITE, TOKEN, dad);
    assert.equal(parseWallet(new URL(url).hash, TOKEN), dad);
    assert.deepEqual(readCode(url, SITE, TOKEN), { address: dad });
  });
  it("refuses damaged codes, older versions and other sites", () => {
    const url = walletUrl(SITE, TOKEN, dad);
    assert.equal(parseWallet(new URL(url).hash, OWN), "old");
    for (const text of [url.replace(dad, dad.toLowerCase()), url.replace(dad, TOKEN), `${SITE}/#send`, `${SITE}/`,
      url.replace("wallet.example", "evil.example"), walletUrl(SITE, OWN, dad)]) {
      assert.isNull(readCode(text, SITE, TOKEN), text);
    }
  });
});
