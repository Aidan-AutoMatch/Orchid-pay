// Times real friend payments on Base Sepolia through a running copy of the web app, from the signed payment leaving
// the browser to the confirmed answer coming back.
//   SITE=https://... npx hardhat run scripts/speed-check.ts      (the default is http://localhost:3000)
// The first run makes a throwaway wallet and uses one faucet claim. Set WALLET_FILE to reuse it in later runs.
// Every payment counts towards the free limits: 10 a day per wallet, 5 a minute, and 40 a day per IP address.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AbiCoder, Contract, JsonRpcProvider, Wallet, concat, getBytes, hexlify, parseEther, toBeHex } from "ethers";
import { keyId } from "../frontend/src/lib/recovery";
import type { ChainConfig, Confirmation, SponsorAnswer, UserOp } from "../frontend/src/lib/types";
import {
  BATCH_MODE, CALL_GAS, NO_GAS_FEES, PRE_VERIFICATION_GAS, PRIORITY_FEE, hashFaucetRequest, hashUserOp, packPair,
} from "../frontend/src/lib/userop";

const SITE = process.env.SITE || "http://localhost:3000", FILE = process.env.WALLET_FILE, ROUNDS = Number(process.env.ROUNDS || 4);
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const coder = AbiCoder.defaultAbiCoder(), pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
interface Key { priv: KeyObject; x: string; y: string }

function readKey(pem: string): Key {
  const priv = createPrivateKey(pem), { x, y } = createPublicKey(pem).export({ format: "jwk" });
  const hex = (part?: string) => `0x${Buffer.from(part!, "base64url").toString("hex").padStart(64, "0")}`;
  return { priv, x: hex(x), y: hex(y) };
}
const newPem = () => String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));

function rs(key: Key, message: Uint8Array): [string, string] {
  const raw = sign("sha256", message, { key: key.priv, dsaEncoding: "ieee-p1363" }), high = BigInt(hexlify(raw.subarray(32)));
  return [hexlify(raw.subarray(0, 32)), toBeHex(high > ORDER / 2n ? ORDER - high : high, 32)];
}
/** Signs as a passkey on this site would. */
function passkeySignature(key: Key, hash: string): string {
  const client = `{"type":"webauthn.get","challenge":"${Buffer.from(getBytes(hash)).toString("base64url")}","origin":"${SITE}"}`;
  const data = Buffer.concat([createHash("sha256").update(new URL(SITE).hostname).digest(), Buffer.from([5, 0, 0, 0, 1])]);
  const [r, s] = rs(key, Buffer.concat([data, createHash("sha256").update(client).digest()]));
  return coder.encode(["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
    [r, s, client.indexOf('"challenge"'), client.indexOf('"type"'), data, client]);
}
async function api<T>(path: string, body?: unknown): Promise<{ answer: T; ms: number }> {
  const start = performance.now();
  const response = await fetch(SITE + path, body ? { method: "POST", headers: { "content-type": "application/json", origin: SITE }, body: JSON.stringify(body) } : {});
  const answer = await response.json();
  if (!response.ok) throw new Error(`${path}: ${answer.error}`);
  return { answer, ms: Math.round(performance.now() - start) };
}

async function main() {
  const { answer: config } = await api<ChainConfig>("/api/config");
  if (config.chainId !== 84532) throw new Error("The app is not running on Base Sepolia.");
  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const contract = (name: keyof ChainConfig["contracts"]) => new Contract(config.contracts[name]!.address, config.contracts[name]!.abi, provider);
  const token = contract("token"), factory = contract("factory"), account = contract("account").interface;

  const pems: string[] = FILE && existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [newPem(), newPem()];
  if (FILE && !existsSync(FILE)) writeFileSync(FILE, JSON.stringify(pems), { mode: 0o600 });
  const [key, phone] = pems.map(readKey), me: string = await factory.addressOf(key.x, key.y, 0);
  if ((await token.balanceOf(me)) === 0n) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const { ms } = await api("/api/faucet", { address: me, x: key.x, y: key.y, issuedAt, signature: passkeySignature(key, hashFaucetRequest(me, issuedAt, String(token.target), config.chainId)) });
    console.log(`Free test money: ${ms} ms`);
    await pause(4_000);
  }

  const friend = Wallet.createRandom().address, times: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const first = (await provider.getCode(me)) === "0x", base = (await provider.getBlock("latest"))!.baseFeePerGas ?? 0n;
    const maxFee = base * 2n + PRIORITY_FEE;
    const calls = [...(first ? [[me, 0n, account.encodeFunctionData("approveDevice", [phone.x, phone.y])]] : []),
      [token.target, 0n, token.interface.encodeFunctionData("transfer", [friend, parseEther("1")])]];
    const op: UserOp = {
      sender: me, nonce: String(await contract("entryPoint").getNonce(me, 0)), signature: "0x", paymasterAndData: "0x",
      initCode: first ? concat([String(factory.target), factory.interface.encodeFunctionData("create", [key.x, key.y, 0])]) : "0x",
      callData: account.encodeFunctionData("execute", [BATCH_MODE, coder.encode(["tuple(address,uint256,bytes)[]"], [calls])]),
      accountGasLimits: packPair(first ? 900_000n : 500_000n, CALL_GAS), preVerificationGas: String(PRE_VERIFICATION_GAS),
      gasFees: packPair(PRIORITY_FEE, maxFee > 10_000_000n ? maxFee : 10_000_000n),
    };
    const quote = await api<SponsorAnswer>("/api/sponsor", { op });
    if (quote.answer.free) op.gasFees = NO_GAS_FEES;
    else op.paymasterAndData = quote.answer.paymasterAndData;
    const hash = hashUserOp(op, config.contracts.entryPoint.address, config.chainId);
    op.signature = concat([keyId(key), keyId(phone), ...rs(phone, getBytes(hash)), passkeySignature(key, hash)]);
    const sent = await api<Confirmation>("/api/relay", { type: "operation", op });
    times.push(sent.ms);
    console.log(`Payment ${round + 1}${first ? " (opens the wallet)" : ""}: review ${quote.ms} ms, sent and confirmed ${sent.ms} ms`);
    await pause(16_000); // stays under 5 payments a minute, and gives slow public servers time to catch up
  }
  times.sort((a, b) => a - b);
  console.log(`Middle time, sent and confirmed: ${times[Math.floor(times.length / 2)]} ms`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
