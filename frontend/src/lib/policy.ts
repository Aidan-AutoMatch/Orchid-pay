// What the relayer, risk service and faucet agree to pay for. Change the limits here.
import { AbiCoder, dataLength, dataSlice, id, isAddress, isHexString } from "ethers";
import type { Rule } from "./rate-limit";
import type { UserOp } from "./types";
import {
  JOIN_CALL_GAS, MAX_FEE_LIMIT, PRE_VERIFICATION_GAS, PRIORITY_FEE, decodePaymaster, paymasterHead, unpackPair,
} from "./userop";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const ETHER = 10n ** 18n;

type Window = Pick<Rule, "limit" | "windowMs">;
export interface Limits {
  /** Every call to an endpoint, valid or not. */
  attemptsPerIp: Window;
  relayPerIp: Window;
  relayPerWallet: Window[];
  /** Payments between people that the relayer sends for free. After these, the sender pays the network fee in MRD. */
  freePerWallet: Window;
  freePerIp: Window;
  freeTotal: Window;
  /** Link claims, which are always free for the person who claims. */
  claimTotal: Window;
  faucetPerIp: Window;
  faucetPerWallet: Window;
  faucetTotal: Window;
  /** ETH each wallet can spend on gas in a UTC day. */
  relayBudget: bigint;
  faucetBudget: bigint;
  /** Wallets whose links carry the welcome gift. Add only people who send links to real people they know. */
  welcomeSenders: "any" | string[];
}

export const LIMITS: Record<"local" | "baseSepolia", Limits> = {
  // Loose enough for testing by hand. Local ETH is free.
  local: {
    attemptsPerIp: { limit: 120, windowMs: MINUTE },
    relayPerIp: { limit: 1_000, windowMs: DAY },
    relayPerWallet: [{ limit: 30, windowMs: MINUTE }, { limit: 1_000, windowMs: DAY }],
    freePerWallet: { limit: 100, windowMs: DAY },
    freePerIp: { limit: 1_000, windowMs: DAY },
    freeTotal: { limit: 5_000, windowMs: DAY },
    claimTotal: { limit: 5_000, windowMs: DAY },
    faucetPerIp: { limit: 100, windowMs: HOUR },
    faucetPerWallet: { limit: 20, windowMs: HOUR },
    faucetTotal: { limit: 1_000, windowMs: DAY },
    relayBudget: 10n * ETHER,
    faucetBudget: ETHER,
    welcomeSenders: "any",
  },
  baseSepolia: {
    attemptsPerIp: { limit: 20, windowMs: MINUTE },
    relayPerIp: { limit: 100, windowMs: DAY },
    relayPerWallet: [{ limit: 5, windowMs: MINUTE }, { limit: 50, windowMs: DAY }],
    freePerWallet: { limit: 10, windowMs: DAY },
    freePerIp: { limit: 40, windowMs: DAY },
    freeTotal: { limit: 200, windowMs: DAY },
    claimTotal: { limit: 200, windowMs: DAY },
    faucetPerIp: { limit: 10, windowMs: DAY }, // enough for a group of testers on one Wi-Fi network
    faucetPerWallet: { limit: 1, windowMs: DAY },
    faucetTotal: { limit: 200, windowMs: DAY },
    relayBudget: ETHER / 100n, // 0.01 ETH
    faucetBudget: ETHER / 1_000n, // 0.001 ETH
    welcomeSenders: ["0x80FE2fE372DDc340782d402fDc4a6B1bB4B21E6B"], // the founder's wallet
  },
};

export const MAX_BODY_BYTES = 32_768;
export const OPERATION_GAS = 4_000_000n;
export const CLAIM_GAS = 350_000n;
export const RECOVERY_GAS = 1_500_000n;
export const FAUCET_GAS = 100_000n;

/** A request that is refused, with a sentence for the user. */
export class PolicyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Gas price for a transaction the server pays for. Refuses when the network costs more than `cap`. */
export function gasPrice(baseFee: bigint, cap: bigint) {
  if (baseFee + PRIORITY_FEE > cap) throw new PolicyError("Network fees are too high right now. Try again later.", 503);
  const wanted = baseFee * 2n + PRIORITY_FEE;
  return { maxFeePerGas: wanted < cap ? wanted : cap, maxPriorityFeePerGas: PRIORITY_FEE };
}

/**
 * Gas price for relaying an operation. The EntryPoint repays the relayer at the operation's own price, so the
 * transaction uses the same numbers. An operation priced below the network would make the relayer pay the difference.
 */
export function operationGasPrice(op: UserOp, baseFee: bigint, cap: bigint) {
  gasPrice(baseFee, cap);
  const [, offered] = unpackPair(op.gasFees);
  if (offered < baseFee + PRIORITY_FEE) throw new PolicyError("The fee quote expired. Review the payment again.");
  return { maxFeePerGas: offered < cap ? offered : cap, maxPriorityFeePerGas: PRIORITY_FEE };
}

const MAX_VERIFICATION_GAS = 900_000n;
const CREATE = id("create(bytes32,bytes32,uint256)").slice(0, 10);

export interface NewAccount { x: string; y: string; index: bigint }

const isBytes = (value: unknown, max: number): value is string =>
  typeof value === "string" && isHexString(value) && value.length % 2 === 0 && dataLength(value) <= max;
export const isAmount = (value: unknown): value is string => typeof value === "string" && /^\d{1,78}$/.test(value);

/**
 * Checks an operation's shape and gas before anything is signed or sent. Returns the keys of an account it creates.
 * A `free` operation must have a gas price of zero, because the relayer pays for it.
 */
export function checkOperation(op: UserOp | undefined, factory: string, free = false): NewAccount | null {
  const bad = () => new PolicyError("The payment request is not valid.");
  if (!op || typeof op !== "object" || typeof op.sender !== "string" || !isAddress(op.sender)) throw bad();
  if (!isAmount(op.nonce) || !isAmount(op.preVerificationGas)) throw bad();
  if (!isHexString(op.accountGasLimits, 32) || !isHexString(op.gasFees, 32)) throw bad();
  if (!isBytes(op.callData, 4_096) || !isBytes(op.initCode, 512)) throw bad();

  const [verification, call] = unpackPair(op.accountGasLimits);
  const [priority, maxFee] = unpackPair(op.gasFees);
  if (verification > MAX_VERIFICATION_GAS || call > JOIN_CALL_GAS) throw new PolicyError("This payment asks for too much gas.");
  // Less than this amount, and the relayer would not be repaid for its own overhead.
  if (BigInt(op.preVerificationGas) !== PRE_VERIFICATION_GAS) throw bad();
  if (free ? priority !== 0n || maxFee !== 0n : priority !== PRIORITY_FEE || maxFee < priority || maxFee > MAX_FEE_LIMIT) {
    throw new PolicyError("The gas price is outside the allowed range.");
  }
  if (op.initCode === "0x") return null;
  if (dataLength(op.initCode) !== 20 + 4 + 3 * 32 || dataSlice(op.initCode, 0, 20) !== factory.toLowerCase()
    || dataSlice(op.initCode, 20, 24) !== CREATE) {
    throw new PolicyError("Only wallets from this app are sponsored.");
  }
  try {
    const [x, y, index] = AbiCoder.defaultAbiCoder()
      .decode(["bytes32", "bytes32", "uint256"], dataSlice(op.initCode, 24));
    return { x, y, index };
  } catch {
    throw bad();
  }
}

/** Accepts only sponsor data for our paymaster, with the gas limits this app uses. */
export function checkSponsorData(op: UserOp, paymaster: string): void {
  if (!isBytes(op.signature, 2_048) || !isBytes(op.paymasterAndData, 150)) throw new PolicyError("The request is not valid.");
  try {
    decodePaymaster(op.paymasterAndData);
  } catch {
    throw new PolicyError("The request is not valid.");
  }
  // The EntryPoint repays the relayer from our paymaster's deposit, so no other paymaster is accepted.
  if (dataSlice(op.paymasterAndData, 0, 52) !== paymasterHead(paymaster).toLowerCase()) {
    throw new PolicyError("Only this app's paymaster is accepted.");
  }
}
