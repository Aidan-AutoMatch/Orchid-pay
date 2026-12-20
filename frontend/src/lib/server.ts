// Server side of the wallet. It talks to one of two networks:
//   local        the default. The Hardhat node holds the test keys and signs for them.
//   baseSepolia  chosen with MERIDIAN_NETWORK=baseSepolia. Keys come from server environment variables.
import "server-only";
import { after } from "next/server";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  Contract, Interface, Wallet, type InterfaceAbi, type JsonRpcProvider, ZeroHash, isError, keccak256, parseUnits,
  type ContractTransactionResponse, type Signer, type TransactionReceipt,
} from "ethers";
import { clientBucket } from "./client-ip";
import { LIMITS, MAX_BODY_BYTES, PolicyError, gasPrice, type NewAccount } from "./policy";
import { openStore, type LimitStore } from "./limit-store";
import { RateLimitError } from "./rate-limit";
import { PatientProvider, isLimited } from "./provider";
import { keyId } from "./recovery";
import { CONTRACT_KEYS, LOCAL_CHAIN_ID, type ChainConfig, type ContractKey } from "./types";

export class UserError extends PolicyError {}

/** The transaction may have gone through, so the person must look before they pay again. */
class UnsureError extends UserError {
  readonly code = "TIMEOUT";
  constructor() {
    super("The network is slow. Check your balance before you try again.", 504);
  }
}

/** The network failed to answer, as opposed to answering with a refusal. */
function lostConnection(error: unknown): boolean {
  if (isLimited(error) || isError(error, "NETWORK_ERROR") || isError(error, "TIMEOUT") || isError(error, "SERVER_ERROR")) return true;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return /^(ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_|EHOST|ENET|UND_ERR)/.test(String(code)) || /socket hang up|fetch failed/i.test(String(message));
}

type Role = "riskSigner" | "faucet" | "relayer";
type Payer = "faucet" | "relayer";
interface Deployment extends Omit<ChainConfig, "accounts"> {
  accounts: Record<Role, string>;
}

const KEY_VARIABLES: Record<Role, string> = {
  riskSigner: "RISK_SIGNER_PRIVATE_KEY", faucet: "FAUCET_PRIVATE_KEY", relayer: "RELAYER_PRIVATE_KEY",
};
const CHAIN_IDS = { local: LOCAL_CHAIN_ID, baseSepolia: 84532 } as const;
type Network = keyof typeof CHAIN_IDS;
/** Base makes a block every 0.2 seconds, so the first checks are quick. A slow one is asked about less often. */
const CONFIRM_MS = 60_000, POLL_MS = 80, SLOW_POLL_MS = 700, QUICK_FOR_MS = 3_000;

export function network(): Network {
  const name = process.env.MERIDIAN_NETWORK || "local";
  if (name !== "local" && name !== "baseSepolia") throw new UserError("The server's MERIDIAN_NETWORK setting is wrong.", 503);
  return name;
}

export const limits = () => LIMITS[network()];

// Next.js can load this file once per route. The counters must be shared, so they live on the global object.
const shared = globalThis as typeof globalThis & { meridianStore?: LimitStore };
/** Opened on first use, so a wrong setting gives visitors a readable error instead of breaking the build. */
export const store = (): LimitStore => (shared.meridianStore ??= openStore(network(), process.env));

let published: Deployment | undefined;
const interfaces = new Map<InterfaceAbi, Interface>();
/** Understanding a contract's definition takes a moment, so each one is kept. */
function interfaceOf(abi: InterfaceAbi): Interface {
  const known = interfaces.get(abi) ?? new Interface(abi);
  if (published) interfaces.set(abi, known); // the local file is read again each time, so keeping those would add up
  return known;
}

export async function readDeployment(): Promise<Deployment> {
  const name = network();
  if (published) return published;
  // On the local chain it is read on every request, so a new deployment is picked up without a restart. The public
  // file is part of the build and cannot change while the server runs.
  const folder = path.join(process.cwd(), "src", "contracts");
  const file = path.join(folder, name === "local" ? "contracts.json" : "contracts.base-sepolia.json");
  let all: Deployment;
  try {
    all = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new UserError("No deployment found. Run the deploy script first.", 503);
  }
  const local = ["127.0.0.1", "localhost"].includes(new URL(all.rpcUrl).hostname);
  if (all.chainId !== CHAIN_IDS[name] || (name === "local" && !local)) {
    throw new UserError("The saved deployment is for a different network.", 503);
  }
  const contracts = Object.fromEntries(
    [...CONTRACT_KEYS, ...(all.contracts.referrals ? ["referrals" as const] : [])]
      .map((key) => [key, { address: all.contracts[key]!.address, abi: all.contracts[key]!.abi }]),
  ) as ChainConfig["contracts"];
  const deployment = { ...all, contracts };
  if (name !== "local") published = deployment;
  return deployment;
}

function walletFor(role: Role, expected: string, provider: JsonRpcProvider): Wallet {
  const key = process.env[KEY_VARIABLES[role]];
  let wallet: Wallet | undefined;
  try {
    if (key) wallet = new Wallet(key, provider);
  } catch { /* reported below, without showing the key */ }
  if (wallet?.address !== expected) {
    console.error(`${KEY_VARIABLES[role]} is missing or does not belong to ${expected}`);
    throw new UserError("The server is not set up for this network.", 503);
  }
  return wallet;
}

export async function connect() {
  const deployment = await readDeployment();
  const local = network() === "local";
  // The address in the file is public. The server can use a private RPC address, which never reaches the browser.
  const url = local ? deployment.rpcUrl : process.env.BASE_SEPOLIA_RPC_URL || deployment.rpcUrl;
  const provider = new PatientProvider(url, deployment.chainId, { staticNetwork: true, cacheTimeout: -1, batchStallTime: 1 });
  const signer = async (role: Role): Promise<Signer> => local
    ? provider.getSigner(deployment.accounts[role])
    : walletFor(role, deployment.accounts[role], provider);
  const contract = async (key: ContractKey, as: Role) =>
    new Contract(deployment.contracts[key].address, interfaceOf(deployment.contracts[key].abi), await signer(as));
  // Several checks need the same wallet's code. One request reads it once.
  const codes = new Map<string, Promise<string>>();
  const codeOf = (address: string): Promise<string> => {
    const known = codes.get(address) ?? provider.getCode(address);
    codes.set(address, known);
    return known;
  };
  return { deployment, provider, signer, contract, codeOf };
}

export type Connection = Awaited<ReturnType<typeof connect>>;

/** The most this server will pay per unit of gas. */
export function gasPriceCap(): bigint {
  const text = process.env.RELAYER_MAX_FEE_GWEI || "0.1";
  if (!/^\d+(\.\d{1,9})?$/.test(text)) throw new UserError("The server's RELAYER_MAX_FEE_GWEI setting is wrong.", 503);
  return parseUnits(text, "gwei");
}

export async function baseFee(provider: JsonRpcProvider): Promise<bigint> {
  const block = await provider.getBlock("latest");
  if (!block) throw new UserError("The network is not responding.", 503);
  return block.baseFeePerGas ?? 0n;
}

export interface Overrides {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  nonce: number;
}

/**
 * Sends one transaction that the server pays for: capped gas price, inside the daily budget, and one at a time per
 * wallet so that two requests never use the same nonce.
 */
export async function sendPaid(
  { provider, deployment }: Connection,
  payer: Payer,
  gasLimit: bigint,
  price: ReturnType<typeof gasPrice>,
  send: (overrides: Overrides) => Promise<ContractTransactionResponse>,
): Promise<TransactionReceipt> {
  if (price.maxFeePerGas > gasPriceCap()) throw new UserError("Network fees are too high right now. Try again later.", 503);
  const from = deployment.accounts[payer];
  // Read before our turn comes. That is safe, because the store remembers any nonce that was sent in the meantime.
  const count = provider.getTransactionCount(from, "pending");
  count.catch(() => {}); // reported below, where it is used
  const settle = await store().reserve(payer, gasLimit * price.maxFeePerGas, limits()[`${payer === "relayer" ? "relay" : "faucet"}Budget`]);

  // If sending fails, the reserved amount stays counted: the transaction may have reached the network anyway.
  const tx = await store().inTurn(`${deployment.deployedAt}:${from}`, async (lowest) => {
    const nonce = Math.max(await count, lowest);
    try {
      return { nonce, result: await send({ gasLimit, ...price, nonce }) };
    } catch (error) {
      throw lostConnection(error) ? new UnsureError() : error;
    }
  });

  const receipt = await confirmed(provider, tx.hash);
  // Bookkeeping the person does not have to wait for. Until it runs, the larger reserved amount stays counted.
  after(async () => settle(receipt.fee + (await dataFee(provider, tx.hash))));
  if (receipt.status !== 1) throw new UserError("The chain rejected this request.", 500);
  return receipt;
}

/** Waits for a transaction. It is on its way, so no failure to read the result may look like a failed payment. */
async function confirmed(provider: JsonRpcProvider, hash: string): Promise<TransactionReceipt> {
  const start = Date.now();
  while (Date.now() - start < CONFIRM_MS) {
    const receipt = await provider.getTransactionReceipt(hash).catch(() => null);
    if (receipt) return receipt;
    await new Promise((resolve) => setTimeout(resolve, Date.now() - start < QUICK_FOR_MS ? POLL_MS : SLOW_POLL_MS));
  }
  throw new UnsureError();
}

/** The layer 1 part of the fee, which Base adds and a normal receipt leaves out. */
async function dataFee(provider: JsonRpcProvider, hash: string): Promise<bigint> {
  if (network() === "local") return 0n;
  const raw = await provider.send("eth_getTransactionReceipt", [hash]).catch(() => null);
  return BigInt(raw?.l1Fee ?? 0);
}

/** One free payment, counted against the sender, the IP address and everyone together. */
export const freeTurn = (wallet: string, ip: string) => {
  const { freePerWallet, freePerIp, freeTotal } = limits();
  const message = "Today's free payments are used up. Review the payment again to see the network fee.";
  return store().take(
    { key: `free:wallet:${wallet}`, ...freePerWallet, message },
    { key: `free:ip:${ip}`, ...freePerIp, message },
    { key: "free:total", ...freeTotal, message },
  );
};

/** True if the address is on chain with our exact wallet code. */
export async function isWallet({ contract, codeOf }: Connection, address: string): Promise<boolean> {
  const paymaster = await contract("paymaster", "relayer");
  const [code, expected] = await Promise.all([codeOf(address), paymaster.accountCodeHash()]);
  return code !== "0x" && expected === keccak256(code);
}

/**
 * The public key that `id` names on a wallet. Returns null unless the address really is a wallet from this app and has
 * that key. A wallet that is not on chain yet has only the key it is derived from.
 */
export async function walletKey(
  connection: Connection, address: string, id: string, created: NewAccount | null,
): Promise<{ x: string; y: string } | null> {
  const { contract, codeOf } = connection;
  const account = (await contract("account", "relayer")).attach(address) as Contract;
  // All at once, because this is on the way of every payment. The key counts only if the address is a real wallet.
  const [code, genuine, found] = await Promise.all([
    codeOf(address), isWallet(connection, address),
    account.keyOf(id).then((row: [string, string, bigint]) => ({ row }), (error: unknown) => ({ error })),
  ]);
  if (code === "0x") {
    if (!created || keyId(created) !== id) return null;
    const factory = await contract("factory", "relayer");
    const expected: string = await factory.addressOf(created.x, created.y, created.index);
    return expected.toLowerCase() === address.toLowerCase() ? created : null;
  }
  if (!genuine) return null;
  if ("error" in found) throw found.error;
  const [x, y, activeAt] = found.row;
  if (x === ZeroHash) return null;
  if (activeAt > BigInt(Math.floor(Date.now() / 1000))) {
    throw new UserError("This passkey is new. For safety, it starts to work one day after it was added.", 403);
  }
  return { x, y };
}

/** Refuses early, and with a clear reason, when the wallet has approved devices and this is not one of them. */
export async function checkDevice({ contract, codeOf }: Connection, address: string, id: string): Promise<void> {
  const account = (await contract("account", "relayer")).attach(address) as Contract;
  const [code, read] = await Promise.all([
    codeOf(address),
    Promise.all([account.deviceIds(), account.deviceOf(id)]).then(
      (rows) => ({ rows: rows as [string[], [string, string, bigint]] }), (error: unknown) => ({ error })),
  ]);
  if (code === "0x") return;
  if ("error" in read) throw read.error;
  const [ids, [x, , activeAt]] = read.rows;
  if (ids.length === 0) return; // this operation approves the first one
  if (x === ZeroHash) throw new UserError("This device is not approved for this wallet.", 403);
  if (activeAt > BigInt(Math.floor(Date.now() / 1000))) {
    throw new UserError("This device is still waiting. Approve it on a device you already use.", 403);
  }
}

const REASONS: Record<string, string> = {
  LinkNotOpen: "This link has already been used.",
  LinkExpired: "This link has expired. Its money can only go back to the sender now.",
  BadSignature: "The key in this link is not valid.",
  ERC20InsufficientBalance: "Not enough money for this and the network fee.",
  DailyCapReached: "The daily gas budget is used up. Try again tomorrow.",
  AA22: "The fee quote expired. Review the payment again.",
  AA10: "This payment was already sent.",
  AA25: "This payment was already sent.",
  AA32: "The fee quote expired. Review the payment again.",
  AA24: "The wallet signature was rejected.",
  AA34: "The fee approval was rejected.",
  NoDevices: "This wallet has no devices yet. Your first payment approves this one.",
  UnknownKey: "This passkey does not control this wallet.",
  KeyExists: "This device has already asked.",
  TooManyKeys: "This wallet already has eight devices. Remove one first.",
  NoRecoveryKey: "These recovery words no longer work for this wallet.",
  BadProof: "This signature does not match the wallet. Try again.",
  NotReady: "The three-day wait is not over yet.",
  NoRecovery: "This recovery was stopped, or it has already finished.",
  Expired: "This recovery took too long. Start it again.",
};

/** Turns a failure into a sentence the user can act on. */
export function explain(error: unknown): { message: string; status: number; retryAfter?: number } {
  if (error instanceof PolicyError) return { message: error.message, status: error.status };
  if (error instanceof RateLimitError) return { message: error.message, status: 429, retryAfter: error.retryAfterSeconds };
  if (lostConnection(error)) {
    const message = process.env.MERIDIAN_NETWORK === "baseSepolia" ? "The network is not responding. Try again soon." : "The local chain is not running.";
    return { message, status: 503 };
  }
  if (isError(error, "INSUFFICIENT_FUNDS")) {
    console.error("A server wallet has run out of ETH for gas.");
    return { message: "This service is out of gas money. Try again later.", status: 503 };
  }
  const details = [String((error as Error).message), JSON.stringify((error as { revert?: unknown }).revert ?? "", (_k, v) =>
    typeof v === "bigint" ? v.toString() : v)].join(" ");
  const known = Object.keys(REASONS).find((name) => details.includes(name));
  if (known) return { message: REASONS[known], status: 400 };
  console.error(error);
  return { message: "The chain rejected this request.", status: 500 };
}

/** Reads the body, and stops as soon as it is larger than any real request. */
async function readJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader?.read();
    if (!part || part.done) break;
    size += part.value.length;
    if (size > MAX_BODY_BYTES) {
      await reader!.cancel();
      throw new UserError("The request is too large.", 413);
    }
    chunks.push(part.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function trustedProxies(): number {
  const count = Number(process.env.TRUSTED_PROXY_COUNT || "0");
  if (!Number.isInteger(count) || count < 0) throw new UserError("The server's TRUSTED_PROXY_COUNT setting is wrong.", 503);
  return count;
}

/** Wraps a JSON POST route: same-site callers only, a limit per IP address, and readable errors. */
export function post<T>(route: string, run: (body: Partial<T>, ip: string) => Promise<unknown>) {
  return async (request: Request): Promise<Response> => {
    try {
      const ip = clientBucket(request.headers.get("x-forwarded-for"), trustedProxies());
      await store().take({ key: `${route}:attempts:${ip}`, ...limits().attemptsPerIp });
      const origin = request.headers.get("origin");
      if (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.get("host"))) {
        throw new UserError("Wrong origin.", 403);
      }
      if (!request.headers.get("content-type")?.startsWith("application/json")) throw new UserError("Send JSON.", 415);
      const body = await readJson(request);
      if (!body || typeof body !== "object") throw new UserError("Send JSON.");
      return Response.json(await run(body as Partial<T>, ip));
    } catch (error) {
      const { message, status, retryAfter } = explain(error);
      const headers = retryAfter ? { "Retry-After": String(retryAfter) } : undefined;
      return Response.json({ error: message }, { status, headers });
    }
  };
}
