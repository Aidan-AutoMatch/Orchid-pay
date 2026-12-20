import { isIP } from "node:net";

/** The first four groups of an IPv6 address. One customer usually controls at least that whole /64 block. */
function network64(ip: string): string {
  const [head, tail] = ip.toLowerCase().split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const size = [...left, ...right].reduce((n, group) => n + (group.includes(".") ? 2 : 1), 0);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - size)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/**
 * Who to count a request against. Callers can send any X-Forwarded-For they like, and each proxy adds the address it
 * saw at the end. So only the last `trustedProxies` entries can be believed. With none, or with a header that does not
 * fit, everyone shares one limit. That is strict, but it cannot be dodged.
 */
export function clientBucket(forwardedFor: string | null, trustedProxies: number): string {
  if (trustedProxies < 1) return "shared";
  const chain = (forwardedFor ?? "").split(",").map((part) => part.trim());
  const ip = (chain[chain.length - trustedProxies] ?? "").replace(/^::ffff:(?=\d+\.)/i, "");
  const version = isIP(ip);
  if (version === 0) return "shared";
  return version === 4 ? ip : network64(ip);
}
