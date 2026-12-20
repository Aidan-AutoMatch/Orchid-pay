// The relayer. It submits operations and link claims that users signed in their browser, and pays the ETH.
// It cannot change them: every field that matters is covered by the user's signature.
// Checks run from cheapest to dearest, and a wallet's own limit is touched only after its signature is verified.
// Otherwise a stranger could use up someone else's limit with junk.
import { dataLength, dataSlice, getAddress, isAddress, isHexString, verifyTypedData, type Contract, type Result, type TransactionReceipt } from "ethers";
import { isFree } from "@/lib/free";
import { CLAIM_GAS, OPERATION_GAS, RECOVERY_GAS, checkOperation, checkSponsorData, gasPrice, operationGasPrice } from "@/lib/policy";
import type { Rule } from "@/lib/rate-limit";
import { UserError, baseFee, checkDevice, connect, freeTurn, gasPriceCap, isWallet, limits, post, sendPaid, store, walletKey } from "@/lib/server";
import type { ChainConfig, Confirmation, DeviceRequest, LinkClaim, RecoveryRequest, RelayRequest, UserOp } from "@/lib/types";
import { CLAIM_TYPES, claimDomain, hashUserOp } from "@/lib/userop";
import { approveGift, welcomeGift } from "@/lib/welcome";
import { verifyWebAuthn } from "@/lib/webauthn";

// Practice runs use the pending block. A quiet chain's latest block has an old clock, which would make a fresh
// fee approval look as if it has not started yet.
const SIMULATE = { blockTag: "pending" } as const;

export const maxDuration = 120; // seconds. Waiting for the network can take more than a minute.

function event(receipt: TransactionReceipt, source: Contract, address: string, name: string): Result | undefined {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    const parsed = source.interface.parseLog(log);
    if (parsed?.name === name) return parsed.args;
  }
}

/** Counts a relay against the IP address and the wallets behind it, and against any extra rules. */
async function count(ip: string, wallets: string[], ...extra: Rule[]): Promise<void> {
  const { relayPerIp, relayPerWallet } = limits();
  await store().take(
    { key: `relay:ip:${ip}`, ...relayPerIp },
    ...[...new Set(wallets)].flatMap((wallet) =>
      relayPerWallet.map((window) => ({ key: `relay:wallet:${window.windowMs}:${wallet}`, ...window }))),
    ...extra,
  );
}

/**
 * Allows one relay at a time per wallet or link. Two requests that spend the same thing would both pass the practice
 * run, and then the relayer would pay for the one that fails.
 */
const hold = (key: string) =>
  store().take({ key: `relay:busy:${key}`, limit: 1, windowMs: 120_000, message: "Your last request is still being sent. Wait a moment." });

/** The relayer is not repaid for these, so only payments between people are accepted. */
function checkFree(op: UserOp, { token, links, referrals }: ChainConfig["contracts"]): void {
  if (!isHexString(op.signature) || op.signature.length % 2 || dataLength(op.signature) > 2_048
    || !isFree(op.sender, op.callData, { token: token.address, links: links.address, referrals: referrals?.address })) {
    throw new UserError("This payment is not free. Review it again.");
  }
}

async function submitOperation(op: UserOp | undefined, ip: string): Promise<Confirmation> {
  const connection = await connect();
  const { deployment, provider, contract } = connection;
  const { paymaster, entryPoint, factory } = deployment.contracts;
  const free = op?.paymasterAndData === "0x";
  const created = checkOperation(op, factory.address, free);
  if (free) checkFree(op!, deployment.contracts);
  else checkSponsorData(op!, paymaster.address);
  const operation = { ...op!, sender: getAddress(op!.sender) };

  // A signature starts with the ids of the passkey and the device, then the device's own part.
  if (dataLength(operation.signature) < 129) throw new UserError("The wallet signature was rejected.", 401);
  // The checks of the device and the price start now and are used below, so a payment waits for one round of reads.
  const device = checkDevice(connection, operation.sender, dataSlice(operation.signature, 32, 64)), fee = baseFee(provider);
  for (const early of [device, fee]) early.catch(() => {}); // reported where they are awaited
  const key = await walletKey(connection, operation.sender, dataSlice(operation.signature, 0, 32), created);
  const hash = hashUserOp(operation, entryPoint.address, deployment.chainId);
  if (!key || !verifyWebAuthn(hash, dataSlice(operation.signature, 128), key.x, key.y)) {
    throw new UserError("The wallet signature was rejected.", 401);
  }

  await device;

  const release = await hold(operation.sender);
  try {
    const price = (free ? gasPrice : operationGasPrice.bind(null, operation))(await fee, gasPriceCap());
    const [entry, sponsor] = await Promise.all([contract("entryPoint", "relayer"), contract("paymaster", "relayer")]);
    const args = [[operation], deployment.accounts.relayer] as const;
    const counted = count(ip, [operation.sender]).then(() => (free ? freeTurn(operation.sender, ip) : undefined));
    const [turn, practice] = await Promise.allSettled([
      counted, entry.handleOps.staticCall(...args, { gasLimit: OPERATION_GAS, ...SIMULATE }), // a rejected operation costs nothing here
    ]);
    if (turn.status === "rejected") throw turn.reason;
    if (practice.status === "rejected") {
      await turn.value?.(); // nothing is sent, so the free payment is not used up
      throw practice.reason;
    }
    const receipt = await sendPaid(connection, "relayer", OPERATION_GAS, price, (gas) => entry.handleOps(...args, gas));
    const result = event(receipt, entry, entryPoint.address, "UserOperationEvent");
    const paid = event(receipt, sponsor, paymaster.address, "GasPaid");
    if (!result?.success) throw new UserError(`The payment failed on chain. Nothing was sent${free ? "" : ", but the network fee was charged"}.`);
    return { hash: receipt.hash, block: receipt.blockNumber, fee: String(paid?.mrdCharged ?? 0n) };
  } finally {
    await release();
  }
}

async function submitClaim(claim: LinkClaim | undefined, signature: unknown, ip: string): Promise<Confirmation> {
  const connection = await connect();
  const { deployment, provider, contract } = connection;
  const addresses = [claim?.sender, claim?.claimAddress, claim?.destination, claim?.relayer];
  if (!claim || !addresses.every((a) => typeof a === "string" && isAddress(a)) || claim.minBonus !== "0" || !isHexString(signature, 65)) {
    throw new UserError("The request is not valid.");
  }
  const [sender, claimAddress, destination, relayer] = addresses.map((a) => getAddress(a!));
  if (relayer !== getAddress(deployment.accounts.relayer)) throw new UserError("This claim is for a different relayer.");
  const message: LinkClaim = { sender, claimAddress, destination, relayer, minBonus: "0" };
  let signedBy = "";
  try {
    signedBy = verifyTypedData(claimDomain(deployment.contracts.links.address, deployment.chainId), CLAIM_TYPES, message, signature);
  } catch { /* not a possible signature */ }
  if (signedBy !== claimAddress) throw new UserError("The key in this link is not valid.", 401);

  const links = await contract("links", "relayer");
  const link = await links.links(sender, claimAddress);
  if (link.status !== 1n) throw new UserError("This link has already been used, or it does not exist.");

  const release = await hold(`${sender}:${claimAddress}`);
  try {
    const [fee, gift] = await Promise.all([
      baseFee(provider),
      // The gift is extra, so a problem with it must never stop people from getting their own money.
      welcomeGift(connection, sender, destination)
        .then((amount) => (amount > 0n ? approveGift(connection, sender, claimAddress, destination) : null))
        .catch((error) => void console.error("The welcome gift is not available", error)),
      count(ip, [sender, destination], { key: "claim:total", ...limits().claimTotal }),
    ]);
    const price = gasPrice(fee, gasPriceCap());
    const args = [message, signature, gift?.deadline ?? 0, gift?.signature ?? "0x"] as const;
    await links.claim.staticCall(...args, { gasLimit: CLAIM_GAS, ...SIMULATE });
    const receipt = await sendPaid(connection, "relayer", CLAIM_GAS, price, (gas) => links.claim(...args, gas));
    const claimed = event(receipt, links, deployment.contracts.links.address, "LinkClaimed");
    return { hash: receipt.hash, block: receipt.blockNumber, fee: "0", bonus: String(claimed?.bonus ?? 0n) };
  } finally {
    await release();
  }
}

/**
 * Asks for a new device, or starts or finishes a recovery. Someone who cannot spend yet has nothing to pay with, so
 * the service pays. The practice run passes only with the passkey or the recovery words, or once the wait is over, so
 * nobody else can spend its ETH.
 */
async function submitForWallet(wallet: unknown, ip: string, method: string, args: unknown[]): Promise<Confirmation> {
  if (typeof wallet !== "string" || !isAddress(wallet)) throw new UserError("The request is not valid.");
  const address = getAddress(wallet);
  const connection = await connect();
  if (!(await isWallet(connection, address))) throw new UserError("That is not a wallet from this app.");
  const account = (await connection.contract("account", "relayer")).attach(address) as Contract;
  await account[method].staticCall(...args, { gasLimit: RECOVERY_GAS, ...SIMULATE });
  const release = await hold(address);
  try {
    await count(ip, [address]);
    const price = gasPrice(await baseFee(connection.provider), gasPriceCap());
    await account[method].staticCall(...args, { gasLimit: RECOVERY_GAS, ...SIMULATE });
    const receipt = await sendPaid(connection, "relayer", RECOVERY_GAS, price, (gas) => account[method](...args, gas));
    return { hash: receipt.hash, block: receipt.blockNumber, fee: "0" };
  } finally {
    await release();
  }
}

function startRecovery(request: RecoveryRequest | undefined, ip: string): Promise<Confirmation> {
  const { wallet, x, y, dx, dy, proof, deadline, signature } = request ?? {};
  if (!isHexString(x, 32) || !isHexString(y, 32) || !isHexString(dx, 32) || !isHexString(dy, 32) || !isHexString(signature, 65) || !Number.isSafeInteger(deadline)
    || !isHexString(proof) || proof.length % 2 || dataLength(proof) > 2_048) {
    throw new UserError("The request is not valid.");
  }
  return submitForWallet(wallet, ip, "startRecovery", [x, y, dx, dy, proof, deadline, signature]);
}

function requestDevice(request: DeviceRequest | undefined, ip: string): Promise<Confirmation> {
  const { wallet, dx, dy, id, signature } = request ?? {};
  if (!isHexString(dx, 32) || !isHexString(dy, 32) || !isHexString(id, 32)
    || !isHexString(signature) || signature.length % 2 || dataLength(signature) > 2_048) {
    throw new UserError("The request is not valid.");
  }
  return submitForWallet(wallet, ip, "requestDevice", [dx, dy, id, signature]);
}

export const POST = post<{ type: RelayRequest["type"]; op: UserOp; claim: LinkClaim; signature: string; recovery: RecoveryRequest; wallet: string; device: DeviceRequest }>("relay", async (body, ip) => {
  if (body.type === "operation") return submitOperation(body.op, ip);
  if (body.type === "claim") return submitClaim(body.claim, body.signature, ip);
  if (body.type === "recover") return startRecovery(body.recovery, ip);
  if (body.type === "device") return requestDevice(body.device, ip);
  if (body.type === "finish") return submitForWallet(body.wallet, ip, "finishRecovery", []);
  throw new UserError("The request is not valid.");
});
