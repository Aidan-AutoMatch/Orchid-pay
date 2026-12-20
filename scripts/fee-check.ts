// Checks the fees with real payments on Base Sepolia, through a running copy of the web app:
//   npm run build --prefix frontend && npm run start:testnet --prefix frontend    (in one terminal)
//   npx hardhat run scripts/fee-check.ts                                          (in another)
// SITE=https://... checks a hosted copy instead. It makes throwaway wallets and uses one faucet claim.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { AbiCoder, Contract, Interface, JsonRpcProvider, Wallet, concat, formatEther, getBytes, hexlify, parseEther, toBeHex } from "ethers";
import { platformFee, splitSale } from "../frontend/src/lib/fees";
import { keyId } from "../frontend/src/lib/recovery";
import { invoiceOf, newRequestId } from "../frontend/src/lib/requests";
import type { ChainConfig, Confirmation, LinkClaim, SponsorAnswer, UserOp } from "../frontend/src/lib/types";
import {
  BATCH_MODE, CALL_GAS, CLAIM_TYPES, NO_GAS_FEES, PRE_VERIFICATION_GAS, PRIORITY_FEE, claimDomain, hashFaucetRequest, hashUserOp, packPair,
} from "../frontend/src/lib/userop";

const SITE = process.env.SITE || "http://localhost:3000", ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const coder = AbiCoder.defaultAbiCoder(), pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Call = [string, bigint, string];
interface Key { priv: KeyObject; x: string; y: string }

function makeKey(): Key {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" }), { x, y } = pair.publicKey.export({ format: "jwk" });
  const hex = (part?: string) => `0x${Buffer.from(part!, "base64url").toString("hex").padStart(64, "0")}`;
  return { priv: pair.privateKey, x: hex(x), y: hex(y) };
}
function rs(key: Key, message: Uint8Array): [string, string] {
  const raw = sign("sha256", message, { key: key.priv, dsaEncoding: "ieee-p1363" }), high = BigInt(hexlify(raw.subarray(32)));
  return [hexlify(raw.subarray(0, 32)), toBeHex(high > ORDER / 2n ? ORDER - high : high, 32)];
}
/** Signs as a passkey on this site would. */
function passkeySignature(key: Key, hash: string): string {
  const client = `{"type":"webauthn.get","challenge":"${Buffer.from(getBytes(hash)).toString("base64url")}","origin":"${SITE}"}`;
  const data = Buffer.concat([createHash("sha256").update(new URL(SITE).hostname).digest(), Buffer.from([5, 0, 0, 0, 1])]);
  const [r, v] = rs(key, Buffer.concat([data, createHash("sha256").update(client).digest()]));
  return coder.encode(["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
    [r, v, client.indexOf('"challenge"'), client.indexOf('"type"'), data, client]);
}
async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(SITE + path, body ? { method: "POST", headers: { "content-type": "application/json", origin: SITE }, body: JSON.stringify(body) } : {});
  const answer = await response.json();
  if (!response.ok) throw new Error(`${path}: ${answer.error}`);
  return answer as T;
}

async function main() {
  const config = await api<ChainConfig>("/api/config");
  if (config.chainId !== 84532) throw new Error("The app is not running on Base Sepolia. Start it with npm run start:testnet.");
  const settings = parseEnv(readFileSync(join(__dirname, "..", "frontend", ".env.local"), "utf8"));
  const { treasury, bps } = platformFee(settings.NEXT_PUBLIC_TREASURY_ADDRESS, settings.NEXT_PUBLIC_PLATFORM_FEE_BPS);
  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const contract = (name: keyof ChainConfig["contracts"]) => new Contract(config.contracts[name]!.address, config.contracts[name]!.abi, provider);
  const token = contract("token"), router = contract("router"), links = contract("links"), account = contract("account").interface as Interface;
  const key = makeKey(), phone = makeKey(), me: string = await contract("factory").addressOf(key.x, key.y, 0);
  const call = (to: Contract, name: string, args: unknown[]): Call => [String(to.target), 0n, to.interface.encodeFunctionData(name, args)];
  const at = (who: string, block: number): Promise<bigint> => token.balanceOf(who, { blockTag: block });

  /** Reads again for a while, because public RPC servers can be a few blocks behind. */
  async function read<T>(get: () => Promise<T>): Promise<T> {
    for (let left = 10; ; left--) {
      try { return await get(); } catch (error) { if (!left) throw error; await pause(2_000); }
    }
  }
  async function pay(calls: Call[]): Promise<Confirmation & { free: boolean }> {
    const first = (await provider.getCode(me)) === "0x", base = (await provider.getBlock("latest"))!.baseFeePerGas ?? 0n;
    const wanted = base * 2n + PRIORITY_FEE;
    const op: UserOp = {
      sender: me, nonce: String(await contract("entryPoint").getNonce(me, 0)), signature: "0x", paymasterAndData: "0x",
      initCode: first ? concat([config.contracts.factory.address, contract("factory").interface.encodeFunctionData("create", [key.x, key.y, 0])]) : "0x",
      callData: account.encodeFunctionData("execute", [BATCH_MODE, coder.encode(["tuple(address,uint256,bytes)[]"],
        [[...(first ? [[me, 0n, account.encodeFunctionData("approveDevice", [phone.x, phone.y])]] : []), ...calls]])]),
      accountGasLimits: packPair(first ? 900_000n : 500_000n, CALL_GAS), preVerificationGas: String(PRE_VERIFICATION_GAS),
      gasFees: packPair(PRIORITY_FEE, wanted > 10_000_000n ? wanted : 10_000_000n),
    };
    const answer = await api<SponsorAnswer>("/api/sponsor", { op });
    if (answer.free) op.gasFees = NO_GAS_FEES;
    else op.paymasterAndData = answer.paymasterAndData;
    const hash = hashUserOp(op, config.contracts.entryPoint.address, config.chainId);
    op.signature = concat([keyId(key), keyId(phone), ...rs(phone, getBytes(hash)), passkeySignature(key, hash)]);
    const result = await api<Confirmation>("/api/relay", { type: "operation", op });
    await pause(8_000);
    return { ...result, free: !!answer.free };
  }
  let failed = 0;
  const same = (what: string, got: bigint, want: bigint) => {
    if (got !== want) failed++;
    console.log(`${got === want ? "PASS" : "FAIL"}  ${what}: ${formatEther(got)} MRD${got === want ? "" : `, expected ${formatEther(want)}`}`);
  };
  const explorer = (hash: string) => console.log(`      https://sepolia.basescan.org/tx/${hash}`);

  console.log(`Treasury ${treasury}, fee ${bps} bps, test wallet ${me}`);
  const issuedAt = Math.floor(Date.now() / 1000);
  const given = await api<Confirmation>("/api/faucet", { address: me, x: key.x, y: key.y, issuedAt, signature: passkeySignature(key, hashFaucetRequest(me, issuedAt, String(token.target), config.chainId)) });
  await pause(8_000);
  same("Faucet, all of it arrives", await read(() => at(me, given.block)), parseEther("1000"));

  const friend = Wallet.createRandom().address, five = parseEther("5");
  const sent = await pay([call(token, "transfer", [friend, five])]);
  same("Friend receives", await read(() => at(friend, sent.block)), five);
  same("Sender pays, fee included", (await at(me, sent.block - 1)) - (await at(me, sent.block)), five);
  explorer(sent.hash);

  const once = Wallet.createRandom(), taker = Wallet.createRandom().address;
  const made = await pay([call(token, "approve", [links.target, five]), call(links, "create", [once.address, five, 0n, Math.floor(Date.now() / 1000) + 86_400])]);
  same("Link costs the sender", (await read(() => at(me, made.block - 1))) - (await at(me, made.block)), five);
  const claim: LinkClaim = { sender: me, claimAddress: once.address, destination: taker, relayer: config.accounts.relayer, minBonus: "0" };
  const claimed = await api<Confirmation>("/api/relay", { type: "claim", claim, signature: await once.signTypedData(claimDomain(String(links.target), config.chainId), CLAIM_TYPES, claim) });
  await pause(8_000);
  same("Link pays the person who claims", await read(() => at(taker, claimed.block)), five);
  explorer(claimed.hash);

  const price = parseEther("100"), sale = splitSale(price, bps, await router.feeBps()), merchant = Wallet.createRandom().address;
  const bought = await pay([call(token, "transfer", [treasury, sale.feeAmount]), call(token, "approve", [router.target, sale.routed]),
    call(router, "pay", [merchant, sale.routed, invoiceOf(newRequestId())])]);
  const [before, after] = [bought.block - 1, bought.block];
  same("Treasury receives 1% of a 100 MRD sale", (await read(() => at(treasury, after))) - (await at(treasury, before)), sale.feeAmount);
  same("Seller receives the rest, less the coin fee", (await at(merchant, after)) - (await at(merchant, before)), sale.netAmount);
  const logs = (await read(async () => (await provider.getTransactionReceipt(bought.hash)) ?? Promise.reject(new Error("no receipt")))).logs;
  const burned = logs.filter((log) => log.address === token.target).map((log) => token.interface.parseLog(log)).filter((e) => e?.name === "Transfer" && BigInt(e.args.to) === 0n)
    .reduce((sum, e) => sum + (e!.args.value as bigint), 0n);
  same("Burned, half of the coin fee", burned, sale.coinFee * (await router.burnBps()) / 10_000n);
  same("Buyer pays, less the network fee", (await at(me, before)) - (await at(me, after)) - BigInt(bought.fee), price);
  explorer(bought.hash);
  if (!sent.free || !made.free || bought.free) failed++, console.log("FAIL  free payments:", sent.free, made.free, bought.free);
  console.log(`Relayer has ${formatEther(await provider.getBalance(config.accounts.relayer))} test ETH left.`);
  if (failed) process.exitCode = 1;
  else console.log("Everything is right.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
