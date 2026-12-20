// Payment requests: the link behind a QR code, and how a payment is matched to it. Nothing here touches the browser
// directly, so the tests can run it.
import { formatEther, getAddress, hexlify, isHexString, randomBytes, zeroPadValue } from "ethers";
import { platformBps, splitFee } from "./fees";
import { readAmount } from "./format";

/** "shop" pays through PaymentRouter, where the seller pays a fee and half of it is burned. "friend" is a transfer. */
export type Kind = "shop" | "friend";

export interface PayRequest {
  kind: Kind;
  to: string;
  amount: bigint;
  /** 16 random bytes. A shop payment carries it on chain as the invoice. */
  id: string;
}

export const newRequestId = () => hexlify(randomBytes(16));
export const invoiceOf = (id: string) => zeroPadValue(id, 32);

/** The last part of the token address. Links from an older deployment would pay a wallet that no longer exists. */
export const tagOf = (token: string) => token.slice(-8).toLowerCase();

/** The details sit after "#", which browsers never send to a server. */
export const requestUrl = (origin: string, token: string, { kind, to, amount, id }: PayRequest) =>
  `${origin}/pay#${new URLSearchParams({ to, mrd: formatEther(amount).replace(/\.0$/, ""), for: kind, id: id.slice(2), v: tagOf(token) })}`;

/** Returns null for a damaged link, and "old" for one from another deployment. */
export function parseRequest(hash: string, token: string): PayRequest | "old" | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const to = params.get("to") ?? "", kind = params.get("for"), id = `0x${params.get("id") ?? ""}`;
  const amount = readAmount(params.get("mrd") ?? "");
  if (amount === null || (kind !== "shop" && kind !== "friend") || !isHexString(id, 16)) return null;
  try {
    if (to === token || getAddress(to) !== to) return null; // the letter case is a checksum, so a changed address is caught. MRD sent to its own contract is lost
  } catch {
    return null;
  }
  return params.get("v") === tagOf(token) ? { kind, to, amount, id: id.toLowerCase() } : "old";
}

/** A wallet's own code: it opens the send screen with the address filled in, and the sender picks the amount. */
export const walletUrl = (origin: string, token: string, address: string) =>
  `${origin}/#${new URLSearchParams({ to: address, v: tagOf(token) })}`;

/** Reads a wallet's own code. Returns null for a damaged one, and "old" for one from another deployment. */
export function parseWallet(hash: string, token: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, "")), to = params.get("to") ?? "";
  try {
    if (to === token || getAddress(to) !== to) return null;
  } catch {
    return null;
  }
  return params.get("v") === tagOf(token) ? to : "old";
}

/** What a scanned code asks this app to open. Codes for other sites are refused, so a code cannot lead to a fake app. */
export function readCode(text: string, origin: string, token: string): { open: string } | { address: string } | null {
  const clean = text.trim();
  try {
    return { address: getAddress(clean) };
  } catch { /* not an address */ }
  if (!URL.canParse(clean)) return null;
  const url = new URL(clean);
  if (url.origin === origin && url.pathname === "/") {
    const address = parseWallet(url.hash, token);
    return address && address !== "old" ? { address } : null;
  }
  if (url.origin !== origin || !["/pay", "/claim", "/join"].includes(url.pathname) || !url.hash) return null;
  return { open: `${url.pathname}${url.hash}` };
}

// ---- The requester's list

/** `fee` is the coin's own fee. `platform` is the platform fee, which never reached the seller. Both are MRD wei. */
export interface Receipt { tx: string; block: number; payer: string; fee: string; platform?: string }

export interface SavedRequest {
  kind: Kind;
  to: string;
  /** MRD wei. */
  amount: string;
  id: string;
  /** The chain's newest block when it was made. Only later payments count. */
  block: number;
  receipt?: Receipt;
}

/** A payment that reached the requester. `invoice` is set when it came through the router. */
export interface Incoming { tx: string; block: number; payer: string; amount: bigint; fee: bigint; invoice?: string }

/** The least that must go through PaymentRouter to settle a sale. The platform fee goes to the treasury directly. */
export const routedPrice = (price: bigint, bps: number = platformBps()) => splitFee(price, bps).netAmount;

/** The receipt of a payment towards `price`. */
export function receiptOf({ tx, block, payer, fee, amount, invoice }: Incoming, price: bigint): Receipt {
  return { tx, block, payer, fee: String(fee), ...(invoice && amount < price && { platform: String(price - amount) }) };
}

export interface RequestList { next: number; items: SavedRequest[] }

/**
 * Marks requests as paid. A shop payment must carry the invoice and the full price less the platform fee, because anyone can send a small
 * payment with the same invoice. A friend's payment has no invoice, so it goes to the newest open request for exactly
 * that amount. Each payment settles one request at most.
 */
export function matchPayments(items: SavedRequest[], found: Incoming[], bps: number = platformBps()): SavedRequest[] {
  const list = items.map((item) => ({ ...item }));
  for (const payment of found) {
    const { tx, block, amount, invoice } = payment;
    if (list.some((item) => item.receipt?.tx === tx)) continue;
    const open = list.filter((item) => !item.receipt && block > item.block && (invoice
      ? item.kind === "shop" && invoiceOf(item.id) === invoice && amount >= routedPrice(BigInt(item.amount), bps)
      : item.kind === "friend" && amount === BigInt(item.amount)));
    const match = open.sort((a, b) => b.block - a.block)[0];
    if (match) match.receipt = receiptOf(payment, BigInt(match.amount));
  }
  return list;
}

/** A function, because a browser that blocks storage throws as soon as it is touched. */
type Store = () => Pick<Storage, "getItem" | "setItem">;

const KEEP = 20;
const listSlot = (deployment: string, address: string) => `meridian-requests:${deployment}:${address}`;

export function savedRequests(store: Store, deployment: string, address: string): RequestList {
  try {
    const saved = JSON.parse(store().getItem(listSlot(deployment, address)) ?? "null") as RequestList | null;
    if (saved && Number.isSafeInteger(saved.next) && Array.isArray(saved.items)) return saved;
  } catch { /* damaged or blocked */ }
  return { next: 0, items: [] };
}

/** Reads the list again before it changes it, because another tab may have changed it too. Newest first. */
export function updateRequests(
  store: Store, deployment: string, address: string, change: (list: RequestList) => RequestList,
): RequestList {
  const list = change(savedRequests(store, deployment, address));
  const kept = { next: list.next, items: list.items.slice(0, KEEP) };
  try {
    store().setItem(listSlot(deployment, address), JSON.stringify(kept));
  } catch { /* storage is full or blocked: the request still works while the page is open */ }
  return kept;
}

// ---- The payer's record, so a reopened link does not get paid twice

export interface Payment {
  /** The newest block just before the payment was sent. */
  block: number;
  receipt?: Receipt;
}

const paymentSlot = (deployment: string, id: string) => `meridian-paid:${deployment}:${id}`;

export function savedPayment(store: Store, deployment: string, id: string): Payment | null {
  try {
    const saved = JSON.parse(store().getItem(paymentSlot(deployment, id)) ?? "null") as Payment | null;
    return saved && Number.isSafeInteger(saved.block) ? saved : null;
  } catch {
    return null;
  }
}

export function savePayment(store: Store, deployment: string, id: string, payment: Payment): void {
  try {
    store().setItem(paymentSlot(deployment, id), JSON.stringify(payment));
  } catch { /* the chain is still checked before every payment */ }
}
