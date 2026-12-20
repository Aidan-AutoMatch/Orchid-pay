// Invite links, and the inviter that this browser remembers until the new wallet's first payment records them.
import { getAddress } from "ethers";
import { tagOf } from "./requests";

type Store = () => Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const inviteUrl = (origin: string, token: string, inviter: string) =>
  `${origin}/join#${new URLSearchParams({ by: inviter, v: tagOf(token) })}`;

const checked = (address: string | null): string | null => {
  try {
    return address && getAddress(address) === address ? address : null; // the letter case is a checksum
  } catch {
    return null;
  }
};

/** Returns the inviter's address, or null for a damaged link or one from another deployment. */
export function parseInvite(hash: string, token: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  return params.get("v") === tagOf(token) ? checked(params.get("by")) : null;
}

const slot = (deployment: string) => `meridian-inviter:${deployment}`;

export function savedInviter(store: Store, deployment: string): string | null {
  try {
    return checked(store().getItem(slot(deployment)));
  } catch {
    return null;
  }
}

/** Keeps the first inviter, because a later link must not replace the person who really brought them. */
export function saveInviter(store: Store, deployment: string, inviter: string): void {
  try {
    if (!savedInviter(store, deployment)) store().setItem(slot(deployment), inviter);
  } catch { /* the wallet works without it */ }
}

export function forgetInviter(store: Store, deployment: string): void {
  try {
    store().removeItem(slot(deployment));
  } catch { /* nothing was saved */ }
}

export interface FriendRow { friend: string; ready: bigint; growing: bigint; lastEpoch: bigint }

/** One claim covers this many friends, so that it fits in the app's gas limit even with a year of rewards each. */
export const FRIENDS_PER_CLAIM = 5;
/** Collecting less than this would mostly pay for the network fee. */
export const MIN_CLAIM = 5n * 10n ** 18n;

/** The friends with the most to collect, and their total. */
export function nextClaim(rows: FriendRow[]): { friends: string[]; amount: bigint } {
  const best = rows.filter((row) => row.ready > 0n).sort((a, b) => (a.ready < b.ready ? 1 : -1)).slice(0, FRIENDS_PER_CLAIM);
  return { friends: best.map((row) => row.friend), amount: best.reduce((sum, row) => sum + row.ready, 0n) };
}
