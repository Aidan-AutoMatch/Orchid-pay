import { parseEther } from "ethers";

/** Whole and decimal parts, rounded down so a balance never looks larger than it is. */
export function parts(amount: bigint, decimals = 2): [string, string] {
  const unit = 10n ** BigInt(18 - decimals);
  const digits = (amount / unit).toString().padStart(decimals + 1, "0");
  return [BigInt(digits.slice(0, -decimals)).toLocaleString("en-US"), digits.slice(-decimals)];
}

/** "1,000" or "12.5". Very small amounts show as "<0.01" instead of zero. */
export function mrd(amount: bigint, decimals = 2): string {
  if (amount > 0n && amount < 10n ** BigInt(18 - decimals)) return `<0.${"1".padStart(decimals, "0")}`;
  const [whole, rest] = parts(amount, decimals);
  const trimmed = rest.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

/** Reads what a person typed. Returns null when it is not a positive amount. */
export function readAmount(text: string): bigint | null {
  const clean = text.trim().replaceAll(",", "");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(clean)) return null;
  try {
    const value = parseEther(clean.startsWith(".") ? `0${clean}` : clean.replace(/\.$/, ""));
    return value > 0n ? value : null;
  } catch {
    return null; // more than 18 decimals
  }
}

export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** A Unix time as "Dec 19, 3:04 PM". */
export const when = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** An amount of test dollars: "$20" or "$12.50". Whole dollars drop the cents, like `mrd`. */
export const usd = (amount: bigint, decimals = 2): string => `$${mrd(amount, decimals)}`;
