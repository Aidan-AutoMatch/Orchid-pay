import type { InterfaceAbi } from "ethers";

export const CONTRACT_KEYS = ["token", "links", "factory", "account", "entryPoint", "paymaster", "router"] as const;
export type ContractKey = (typeof CONTRACT_KEYS)[number];
type Deployed = { address: string; abi: InterfaceAbi };

export const LOCAL_CHAIN_ID = 31337;

/** The part of contracts.json that the browser needs. */
export interface ChainConfig {
  chainId: number;
  rpcUrl: string;
  startBlock: number;
  /** Changes with every deployment, so saved data from an old chain is never mixed in. */
  deployedAt: string;
  accounts: { faucet: string; relayer: string };
  /** Invites and welcome gifts are switched off wherever `referrals` is not deployed. */
  contracts: Record<ContractKey, Deployed> & { referrals?: Deployed };
}

/** ERC-4337 v0.8 packed operation, with numbers as decimal strings so it survives JSON. */
export interface UserOp {
  sender: string;
  nonce: string;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: string;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

/** The relayer sends the operation for free, or the paymaster pays for it and charges MRD on these terms. */
export type SponsorAnswer = { free: true } | { free?: undefined; paymasterAndData: string };

export interface LinkClaim {
  sender: string;
  claimAddress: string;
  destination: string;
  relayer: string;
  minBonus: string;
}

export interface Confirmation {
  hash: string;
  block: number;
  /** MRD charged for gas, in wei. Zero when the relayer was paid another way. */
  fee: string;
  /** MRD wei added to a claimed link as a welcome gift. */
  bonus?: string;
}

/** Proves that the caller holds the wallet's key. The key is included because the wallet may not be on chain yet. */
export interface FaucetRequest {
  address: string;
  x: string;
  y: string;
  /** Unix time in seconds. */
  issuedAt: number;
  signature: string;
}

/** Signed by the recovery words. `x` and `y` are the new passkey, and `proof` is its own signature. */
export interface RecoveryRequest {
  wallet: string;
  x: string;
  y: string;
  /** The device that the owner is using. */
  dx: string;
  dy: string;
  proof: string;
  deadline: number;
  signature: string;
}

/** A new device, signed for by the passkey that `id` names. */
export interface DeviceRequest {
  wallet: string;
  dx: string;
  dy: string;
  id: string;
  signature: string;
}

export type RelayRequest =
  | { type: "operation"; op: UserOp }
  | { type: "claim"; claim: LinkClaim; signature: string }
  | { type: "recover"; recovery: RecoveryRequest }
  | { type: "finish"; wallet: string }
  | { type: "device"; device: DeviceRequest };
