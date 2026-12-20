// Finds payments on chain, for both sides of a payment request.
import type { Contract, EventLog } from "ethers";
import { platformBps } from "./fees";
import { invoiceOf, routedPrice, type Incoming, type PayRequest } from "./requests";
import type { ChainConfig, ContractKey } from "./types";

type Contracts = Record<ContractKey, Contract>;

/** Public RPC servers search at most this many blocks at a time. */
export const LOG_RANGE = 200;
/** How far back to look for something recent: a little over half an hour, at five blocks a second. */
export const RECENT_BLOCKS = 10_000;
/** Public servers can be a moment behind, so each search starts a few seconds before the last one ended. */
export const OVERLAP = 25;

/**
 * Searches a long stretch of blocks, `atOnce` parts at a time with a rest in between, because public servers allow
 * about 25 requests a second. `found` gets the results in order and can stop the search.
 */
export async function scan<T>(
  from: number, to: number, search: (from: number, to: number) => Promise<T>, found: (result: T, to: number) => boolean | void,
  atOnce = 2, restMs = 400,
): Promise<void> {
  for (let start = from; start <= to; start += LOG_RANGE * atOnce) {
    if (start > from) await new Promise((resolve) => setTimeout(resolve, restMs));
    const parts: [number, number][] = [];
    for (let at = start; at <= to && parts.length < atOnce; at += LOG_RANGE) parts.push([at, Math.min(at + LOG_RANGE - 1, to)]);
    const results = await Promise.all(parts.map(([a, b]) => search(a, b)));
    for (const [i, result] of results.entries()) if (found(result, parts[i][1])) return;
  }
}

/** Payments that arrived at `address`, oldest first. Test MRD, claimed links, rewards and fee refunds are not payments. */
export async function incoming(
  { router, token }: Contracts, config: ChainConfig, address: string, from: number, to: number,
): Promise<Incoming[]> {
  const [bought, moved] = await Promise.all([
    router.queryFilter(router.filters.Paid(null, address), from, to) as Promise<EventLog[]>,
    token.queryFilter(token.filters.Transfer(null, address), from, to) as Promise<EventLog[]>,
  ]);
  const { accounts, contracts } = config;
  const ignored = new Set([accounts.faucet, contracts.links.address, contracts.paymaster.address, contracts.referrals?.address, address]);
  const purchases = new Set(bought.map((log) => log.transactionHash));
  return [
    ...bought.map(({ transactionHash: tx, blockNumber: block, args }) =>
      ({ tx, block, payer: args.payer, amount: args.amount, fee: args.fee, invoice: args.invoice })),
    ...moved.filter((log) => !purchases.has(log.transactionHash) && !ignored.has(log.args.from))
      .map(({ transactionHash: tx, blockNumber: block, args }) => ({ tx, block, payer: args.from, amount: args.value, fee: 0n })),
  ].sort((a, b) => a.block - b.block);
}

/**
 * Looks for a payment of this request since `from`. For a friend, only `payer`'s own transfer counts, because a
 * transfer does not say which request it is for.
 */
export async function findPayment(
  contracts: Contracts, request: PayRequest, payer: string, from: number, to: number, bps: number = platformBps(),
): Promise<Incoming | undefined> {
  const { router, token } = contracts;
  let answer: Incoming | undefined;
  await scan(from, to, (start, end) => (request.kind === "shop"
    ? router.queryFilter(router.filters.Paid(null, request.to, invoiceOf(request.id)), start, end)
    : token.queryFilter(token.filters.Transfer(payer, request.to), start, end)) as Promise<EventLog[]>, (logs) => {
    const match = logs.find(({ args }) => (request.kind === "shop" ? args.amount >= routedPrice(request.amount, bps) : args.value === request.amount));
    if (match) {
      const { transactionHash: tx, blockNumber: block, args } = match;
      answer = request.kind === "shop"
        ? { tx, block, payer: args.payer, amount: args.amount, fee: args.fee, invoice: args.invoice }
        : { tx, block, payer, amount: request.amount, fee: 0n };
    }
    return !!match;
  }, 18, 1_000);
  return answer;
}
