// Shared fixture. Root hooks deploy the whole system once and restore that state before every test.
import hre from "hardhat";
import { assert } from "chai";
import crypto from "node:crypto";
import { ethers, BigNumberish, BrowserProvider, Contract, ContractRunner, HDNodeWallet, InterfaceAbi, JsonRpcSigner, ContractFactory, AbiCoder, parseEther, concat, toBeHex, toQuantity, zeroPadValue, id } from "ethers";
import { deployAll, System } from "../scripts/deployAll";
export const E18 = 10n ** 18n, DAY = 86400, PERIOD = 30 * DAY;
export const coder = AbiCoder.defaultAbiCoder();
const pack = (hi: bigint, lo: bigint) => concat([toBeHex(hi, 16), toBeHex(lo, 16)]);

const NAMES = ["deployer", "council", "liquidity", "community", "contributors", "investors", "alice", "bob", "mallory", "merchant", "bundler", "keeper"] as const;
type Actors = Record<(typeof NAMES)[number], JsonRpcSigner> & { risk: HDNodeWallet };
/** Contracts whose methods come from artifacts at run time; `connect` keeps them callable. */
type Live = Omit<Contract, "connect"> & { connect(runner: ContractRunner): any; target: string; [method: string]: any };
export type Call = [target: string, value: number, data: string];
export interface Passkey { priv: crypto.KeyObject; x: string; y: string }
export interface UserOp {
  sender: string; nonce: bigint; initCode: string; callData: string; accountGasLimits: string;
  preVerificationGas: bigint; gasFees: string; paymasterAndData: string; signature: string;
}
export interface OpOptions {
  day?: number; after?: number; until?: number; mode?: number; rate?: bigint; vgl?: bigint; pvg?: bigint;
  callGas?: bigint; postOpGas?: number; priority?: bigint; maxFee?: bigint; riskSigner?: HDNodeWallet; signWith?: Passkey; device?: Passkey; tamper?: (op: UserOp) => void;
}

export let provider: BrowserProvider;
export let w: Actors;
export let s: Record<keyof System, Live>;
export let ep: Live;
let snap: string;
export const art: Record<string, { abi: InterfaceAbi; bytecode: string }> = {};
export const factoryOf = async (n: string) => { const a = (art[n] ??= await hre.artifacts.readArtifact(n)); return new ContractFactory(a.abi, a.bytecode, w.deployer); };
export const go = async (p: Promise<any>) => (await p).wait();
export const rpc = (m: string, ...p: unknown[]): Promise<any> => hre.network.provider.send(m, p);
export const skip = async (t: BigNumberish) => { await rpc("evm_increaseTime", Number(t)); await rpc("evm_mine"); };
export const now = async () => (await provider.getBlock("latest"))!.timestamp;
export const bal = (a: string): Promise<bigint> => s.token.balanceOf(a);
// Passes only if the call fails for the named reason (by name or by error selector).
export async function reverts(p: Promise<any>, name: string) {
  let err: any;
  try { await (await p)?.wait?.(); } catch (e) { err = e; }
  assert.ok(err, `expected ${name}, but the call succeeded`);
  const text = [err.message, err.shortMessage, err.info?.error?.message, JSON.stringify(err.info?.error?.data ?? err.data ?? "")].join(" ");
  assert.ok(text.includes(name) || text.includes(id(`${name}()`).slice(2, 10)), `expected ${name}, got: ${text.slice(0, 600)}`);
}

// ---- passkey helpers: a software key that signs exactly like a WebAuthn authenticator
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export function passkey(): Passkey {
  const k = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const j = k.publicKey.export({ format: "jwk" });
  const hex = (b: string) => "0x" + Buffer.from(b, "base64url").toString("hex").padStart(64, "0");
  return { priv: k.privateKey, x: hex(j.x!), y: hex(j.y!) };
}
export const keyId = (key: Pick<Passkey, "x" | "y">) => ethers.keccak256(coder.encode(["bytes32", "bytes32"], [key.x, key.y]));
/** The device part of a wallet signature: its id, r and s. Zeros stand for no device. */
export function deviceSignature(hash: string, device?: Passkey): string {
  if (!device) return `0x${"00".repeat(96)}`;
  const raw = crypto.sign("sha256", ethers.getBytes(hash), { key: device.priv, dsaEncoding: "ieee-p1363" });
  const s = BigInt(ethers.hexlify(raw.subarray(32)));
  return concat([keyId(device), raw.subarray(0, 32), toBeHex(s > N / 2n ? N - s : s, 32)]);
}
export function assertion(key: Passkey, hash: string): string {
  const clientData = `{"type":"webauthn.get","challenge":"${Buffer.from(hash.slice(2), "hex").toString("base64url")}","origin":"https://wallet.example"}`;
  const authData = Buffer.concat([crypto.createHash("sha256").update("wallet.example").digest(), Buffer.from([5, 0, 0, 0, 1])]);
  const msg = Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]);
  const sig = crypto.sign("sha256", msg, { key: key.priv, dsaEncoding: "ieee-p1363" });
  const r = BigInt("0x" + sig.subarray(0, 32).toString("hex"));
  let v = BigInt("0x" + sig.subarray(32).toString("hex"));
  if (v > N / 2n) v = N - v;
  return coder.encode(["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
    [toBeHex(r, 32), toBeHex(v, 32), clientData.indexOf('"challenge"'), clientData.indexOf('"type"'), authData, clientData]);
}
export const PAID = 0, ONBOARD = 1, EARNED = 2, RATE = 100_000n * E18; // 1 ETH = 100,000 MRD
export const MODE = "0x0100000000000000000000000000000000000000000000000000000000000000";
export async function buildOp(key: Passkey, calls: Call[], o: OpOptions = {}): Promise<UserOp> {
  const args = [key.x, key.y, 0];
  const sender = await s.factory.addressOf(...args);
  const fresh = (await provider.getCode(sender)) === "0x";
  const acct = new ethers.Interface(art.PasskeyAccount?.abi ?? (await hre.artifacts.readArtifact("PasskeyAccount")).abi);
  const execData = coder.encode(["tuple(address,uint256,bytes)[]"], [calls]);
  const t = await now();
  const day = o.day ?? Math.floor(t / DAY);
  const after = o.after ?? Math.max(t - 60, day * DAY);
  const until = o.until ?? Math.min(t + 600, (day + 1) * DAY - 1);
  const terms = concat([toBeHex(o.mode ?? ONBOARD, 1), toBeHex(after, 6), toBeHex(until, 6), toBeHex(day, 4), toBeHex(o.rate ?? RATE, 16)]);
  const head = concat([await s.paymaster.getAddress(), toBeHex(200000, 16), toBeHex(o.postOpGas ?? 120000, 16)]);
  const op: UserOp = {
    sender, nonce: await ep.getNonce(sender, 0),
    initCode: fresh ? concat([await s.factory.getAddress(), s.factory.interface.encodeFunctionData("create", args)]) : "0x",
    callData: acct.encodeFunctionData("execute", [MODE, execData]),
    accountGasLimits: pack(o.vgl ?? 900000n, o.callGas ?? 400000n), preVerificationGas: o.pvg ?? 50000n,
    gasFees: pack(o.priority ?? 2_000_000n, o.maxFee ?? 10n ** 8n),
    paymasterAndData: concat([head, terms, "0x" + "00".repeat(65)]), signature: "0x",
  };
  const d = await s.paymaster.digest(op, terms);
  op.paymasterAndData = concat([head, terms, await (o.riskSigner ?? w.risk).signMessage(ethers.getBytes(d))]);
  if (o.tamper) o.tamper(op);
  const signer = o.signWith ?? key;
  const hash = await ep.getUserOpHash(op);
  op.signature = concat([keyId(signer), deviceSignature(hash, o.device), assertion(signer, hash)]);
  return op;
}
/** Sends an operation in a block with the given base fee, 0.01 gwei unless stated. */
export const BASE_FEE = 10_000_000n;
export const send = async (op: UserOp, baseFee = BASE_FEE) => {
  await rpc("hardhat_setNextBlockBaseFeePerGas", toQuantity(baseFee));
  return go(ep.connect(w.bundler).handleOps([op], w.bundler.address, { gasLimit: 8_000_000, maxFeePerGas: baseFee, maxPriorityFeePerGas: 0 }));
};
export const payCalls = async (merchant: string, amount: bigint): Promise<Call[]> => [
  [await s.token.getAddress(), 0, s.token.interface.encodeFunctionData("approve", [await s.router.getAddress(), amount])],
  [await s.router.getAddress(), 0, s.router.interface.encodeFunctionData("pay", [merchant, amount, id("invoice-1")])]];
export const fund = (to: string, amount: bigint) => go(s.token.connect(w.liquidity).transfer(to, amount));

export const stakeFor = async (who: JsonRpcSigner, amount: bigint) => {
  await fund(who.address, amount);
  await go(s.token.connect(who).approve(await s.staking.getAddress(), amount));
  await go(s.staking.connect(who).stake(amount));
};
export async function pass(target: Live, data: string, { voters = [w.alice], desc = "p" } = {}) {
  const a: [string[], number[], string[]] = [[await target.getAddress()], [0], [data]];
  await go(s.governor.connect(voters[0]).propose(...a, desc));
  const pid = await s.governor.hashProposal(...a, id(desc));
  await skip(2 * DAY + 2);
  for (const v of voters) await go(s.governor.connect(v).castVote(pid, 1));
  await skip(7 * DAY + 2);
  return { pid, a, h: id(desc), queue: () => go(s.governor.queue(...a, id(desc))), execute: () => go(s.governor.execute(...a, id(desc))) };
}

before(async () => {
  provider = new BrowserProvider(hre.network.provider, undefined, { cacheTimeout: -1 });
  w = { risk: ethers.Wallet.createRandom() } as Actors;
  for (let i = 0; i < NAMES.length; i++) w[NAMES[i]] = await provider.getSigner(i);
  await factoryOf("PasskeyAccount");
  ep = await (await factoryOf("EntryPoint")).deploy() as unknown as Live;
  await ep.waitForDeployment();
  s = await deployAll(factoryOf, w.deployer, {
    entryPoint: await ep.getAddress(), riskSigner: w.risk.address, council: w.council.address, liquidity: w.liquidity.address,
    contributors: w.contributors.address, investors: w.investors.address,
    referencePrice: 10n ** 13n, deposit: parseEther("5"), stake: parseEther("1"),
  }) as unknown as Record<keyof System, Live>;
  snap = await rpc("evm_snapshot");
});
beforeEach(async () => { await rpc("evm_revert", snap); snap = await rpc("evm_snapshot"); });
export async function asGov() {
  await rpc("hardhat_impersonateAccount", s.timelock.target);
  await rpc("hardhat_setBalance", s.timelock.target, "0xde0b6b3a7640000");
  return new ethers.JsonRpcSigner(provider, s.timelock.target);
}
// Writes `value` into a (possibly nested) public mapping by locating its base slot.
export async function setMap(c: Live, name: string, keys: (string | BigNumberish)[], value: bigint) {
  for (let i = 0; i < 32; i++) {
    let slot = toBeHex(i, 32);
    for (const k of keys) slot = ethers.keccak256(coder.encode([typeof k === "string" ? "address" : "uint256", "uint256"], [k, slot]));
    const old = await provider.getStorage(c.target, slot);
    await rpc("hardhat_setStorageAt", c.target, slot, zeroPadValue(toBeHex(value), 32));
    if ((await c[name](...keys)) === value) return;
    await rpc("hardhat_setStorageAt", c.target, slot, zeroPadValue(old, 32));
  }
  throw new Error(`slot for ${name} not found`);
}
export const extra = (i: number) => provider.getSigner(12 + i);
