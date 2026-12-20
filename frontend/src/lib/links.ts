// Links this browser created. The one-time keys stay here so a link can be copied again before it is claimed.
import { Wallet, isAddress, isHexString } from "ethers";

export interface SavedLink {
  claimAddress: string;
  key: string;
  sender: string;
  amount: string;
  expiresAt: number;
}

const slot = (deployment: string) => `meridian-links:${deployment}`;

export function savedLinks(deployment: string): SavedLink[] {
  try {
    const list = JSON.parse(localStorage.getItem(slot(deployment)) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveLink(deployment: string, link: SavedLink): void {
  localStorage.setItem(slot(deployment), JSON.stringify([link, ...savedLinks(deployment)]));
}

/** The key sits after "#", which browsers never send to a server. */
export const linkUrl = (link: Pick<SavedLink, "sender" | "key">) =>
  `${window.location.origin}/claim#from=${link.sender}&key=${link.key}`;

export function parseLink(hash: string): { sender: string; key: Wallet } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const sender = params.get("from") ?? "", key = params.get("key") ?? "";
  if (!isAddress(sender) || !isHexString(key, 32)) return null;
  try {
    return { sender, key: new Wallet(key) };
  } catch {
    return null;
  }
}
