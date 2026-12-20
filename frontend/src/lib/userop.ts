// Building blocks for gasless operations. Used by the browser and by the API routes.
import { TypedDataEncoder, concat, dataLength, dataSlice, getAddress, toBeHex } from "ethers";
import type { UserOp } from "./types";

export const PAID_MODE = 0;
/** ERC-7821 mode for a batch of calls that either all succeed or all revert. */
export const BATCH_MODE = `0x01${"00".repeat(31)}`;
export const PRIORITY_FEE = 2_000_000n; // the paymaster's limit, 0.002 gwei
export const MAX_FEE_LIMIT = 200_000_000n; // the paymaster's limit, 0.2 gwei
export const CALL_GAS = 400_000n;
/** For the one payment that also records who invited this wallet. The paymaster's limit is 500,000. */
export const JOIN_CALL_GAS = 480_000n;
export const PAYMASTER_GAS = 200_000n;
export const POST_OP_GAS = 120_000n;
export const PRE_VERIFICATION_GAS = 50_000n;
/** A gas price of zero. The EntryPoint then charges nobody, and the relayer pays the network. Used for free payments. */
export const NO_GAS_FEES = `0x${"00".repeat(32)}`;

const TERMS_LENGTH = 33;
const HEAD_LENGTH = 52;

export const packPair = (high: bigint, low: bigint): string => concat([toBeHex(high, 16), toBeHex(low, 16)]);

export function unpackPair(packed: string): [bigint, bigint] {
  return [BigInt(dataSlice(packed, 0, 16)), BigInt(dataSlice(packed, 16, 32))];
}

/** Terms that the risk service signs: mode, validity window, day and MRD per ETH. */
export function encodeTerms(after: number, until: number, day: number, rate: bigint): string {
  return concat([toBeHex(PAID_MODE, 1), toBeHex(after, 6), toBeHex(until, 6), toBeHex(day, 4), toBeHex(rate, 16)]);
}

export function paymasterHead(paymaster: string): string {
  return concat([paymaster, toBeHex(PAYMASTER_GAS, 16), toBeHex(POST_OP_GAS, 16)]);
}

export function decodePaymaster(data: string) {
  if (dataLength(data) !== HEAD_LENGTH + TERMS_LENGTH + 65) throw new Error("Unexpected sponsor data");
  return {
    paymaster: getAddress(dataSlice(data, 0, 20)),
    gas: BigInt(dataSlice(data, 20, 36)) + BigInt(dataSlice(data, 36, 52)),
    mode: Number(dataSlice(data, 52, 53)),
    rate: BigInt(dataSlice(data, 69, 85)),
  };
}

/** The most MRD the paymaster can take. It holds this amount and returns what is not used. */
export function maxCharge(op: UserOp): bigint {
  const { gas, rate } = decodePaymaster(op.paymasterAndData);
  const [verification, call] = unpackPair(op.accountGasLimits);
  const [, maxFee] = unpackPair(op.gasFees);
  return ((verification + call + gas + BigInt(op.preVerificationGas)) * maxFee * rate) / 10n ** 18n;
}

const USER_OP_TYPES = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
  ],
};

/** EIP-712 hash of the operation. Worked out locally, so the browser never signs a hash a server gave it. */
export function hashUserOp(op: UserOp, entryPoint: string, chainId: number): string {
  const { signature: _unsigned, ...message } = op;
  const domain = { name: "ERC4337", version: "1", chainId, verifyingContract: entryPoint };
  return TypedDataEncoder.hash(domain, USER_OP_TYPES, message);
}

export const CLAIM_TYPES = {
  Claim: [
    { name: "sender", type: "address" },
    { name: "claimAddress", type: "address" },
    { name: "destination", type: "address" },
    { name: "relayer", type: "address" },
    { name: "minBonus", type: "uint256" },
  ],
};

export const BONUS_TYPES = {
  Bonus: [
    { name: "sender", type: "address" },
    { name: "claimAddress", type: "address" },
    { name: "destination", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
};

export const claimDomain = (links: string, chainId: number) => ({
  name: "Meridian ClaimableLinks", version: "1", chainId, verifyingContract: links,
});

const FAUCET_TYPES = {
  FaucetRequest: [
    { name: "wallet", type: "address" },
    { name: "issuedAt", type: "uint256" },
  ],
};

/** What a wallet signs to ask for test MRD. */
export function hashFaucetRequest(wallet: string, issuedAt: number, token: string, chainId: number): string {
  const domain = { name: "Meridian Faucet", version: "1", chainId, verifyingContract: token };
  return TypedDataEncoder.hash(domain, FAUCET_TYPES, { wallet, issuedAt });
}
