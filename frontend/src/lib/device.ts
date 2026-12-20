// This device's own key for a wallet. The browser makes it and never reveals it, even to this page, so a copy of the
// passkey somewhere else is not enough to spend. Each wallet gets its own, so two wallets cannot be linked by it.
import { concat, hexlify, getBytes, toBeHex } from "ethers";
import { p256 } from "@noble/curves/p256";
import type { PublicPoint } from "./passkey-data";
import { keyId } from "./recovery";

interface Stored extends PublicPoint { privateKey: CryptoKey }

export interface DeviceKey extends PublicPoint {
  id: string;
  /** The device's part of a wallet signature: its id, then r and s. */
  sign(hash: string): Promise<string>;
}

const STORE = "devices";

const done = <T,>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function withStore<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const request = indexedDB.open("meridian-devices", 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  const db = await done(request);
  try {
    return await done(use(db.transaction(STORE, mode).objectStore(STORE)));
  } finally {
    db.close();
  }
}

async function make(wallet: string): Promise<Stored> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const stored = { privateKey: pair.privateKey, x: hexlify(raw.slice(1, 33)), y: hexlify(raw.slice(33)) };
  try {
    await withStore("readwrite", (store) => store.add(stored, wallet));
    return stored;
  } catch (error) {
    const other = await read(wallet); // another tab was first
    if (other) return other;
    throw error;
  }
}

const read = (wallet: string) => withStore<Stored | undefined>("readonly", (store) => store.get(wallet));

/** Finds or makes this device's key. */
export async function deviceKey(wallet: string): Promise<DeviceKey> {
  let stored: Stored;
  try {
    stored = (await read(wallet)) ?? (await make(wallet));
    void navigator.storage?.persist?.().catch(() => false); // asks the browser not to clear it
  } catch {
    throw new Error("This browser can't keep a key for this device. Leave private browsing, then try again.");
  }
  const { x, y, privateKey } = stored, id = keyId({ x, y });
  return {
    x, y, id,
    sign: async (hash) => {
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new Uint8Array(getBytes(hash))));
      const { r, s } = p256.Signature.fromCompact(raw).normalizeS(); // the contract accepts only the lower form
      return concat([id, toBeHex(r, 32), toBeHex(s, 32)]);
    },
  };
}
