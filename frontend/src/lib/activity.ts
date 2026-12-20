// Token transfers this browser has seen. Public servers only search recent blocks quickly, so without this list the
// activity would be empty a few minutes after a payment. Everything here is public chain data.

export interface Transfer {
  tx: string;
  index: number;
  block: number;
  from: string;
  to: string;
  /** MRD wei, as text because JSON has no large whole numbers. */
  value: string;
}

/** A function, because a browser that blocks storage throws as soon as it is touched. */
type Store = () => Pick<Storage, "getItem" | "setItem">;

const KEEP = 200;
const slot = (deployment: string, address: string) => `meridian-activity:${deployment}:${address}`;

const isTransfer = (t: Partial<Transfer> | null): t is Transfer =>
  typeof t === "object" && t !== null && Number.isSafeInteger(t.index) && Number.isSafeInteger(t.block)
  && typeof t.tx === "string" && typeof t.from === "string" && typeof t.to === "string"
  && typeof t.value === "string" && /^\d{1,78}$/.test(t.value);

/** Joins lists without repeats, newest first. */
export function mergeTransfers(...lists: Transfer[][]): Transfer[] {
  return [...new Map(lists.flat().map((t) => [`${t.tx}:${t.index}`, t])).values()]
    .sort((a, b) => b.block - a.block || b.index - a.index);
}

export function savedTransfers(store: Store, deployment: string, address: string): Transfer[] {
  try {
    const list: unknown = JSON.parse(store().getItem(slot(deployment, address)) ?? "[]");
    return Array.isArray(list) ? list.filter(isTransfer) : [];
  } catch {
    return [];
  }
}

/** Adds to the saved list. It reads the list again first, because another tab may have added to it. */
export function saveTransfers(store: Store, deployment: string, address: string, found: Transfer[]): void {
  try {
    const all = mergeTransfers(savedTransfers(store, deployment, address), found).slice(0, KEEP);
    store().setItem(slot(deployment, address), JSON.stringify(all));
  } catch { /* storage is full or blocked: the wallet works without it */ }
}

const NOBODY = `0x${"00".repeat(20)}`;

/**
 * A purchase leaves the wallet as four transfers: to the seller, the burn, and two shares of the seller's fee. This
 * points all of them at the seller, so the activity shows one line with the price. The burn marks a purchase, and the
 * seller gets by far the largest part.
 */
export function joinPurchases(list: Transfer[], address: string, paymaster: string): Transfer[] {
  const sellers = new Map<string, Transfer>();
  const burns = new Set(list.filter((t) => t.from === address && t.to === NOBODY).map((t) => t.tx));
  const isPart = (t: Transfer) => burns.has(t.tx) && t.from === address && t.to !== paymaster;
  for (const t of list.filter(isPart)) {
    const largest = sellers.get(t.tx);
    if (!largest || BigInt(t.value) > BigInt(largest.value)) sellers.set(t.tx, t);
  }
  return list.map((t) => (isPart(t) ? { ...t, to: sellers.get(t.tx)!.to } : t));
}
