// Shared by the local and testnet deploy scripts: describes the deployed contracts and saves files for the web app.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import hre, { ethers } from "hardhat";
import type { InterfaceAbi } from "ethers";
import type { Contract } from "ethers";

export interface Entry {
  contract: string;
  address: string;
  abi: InterfaceAbi;
}

/** `names` holds the contract names in deployment order, which is the order of `system`. */
export async function describeContracts(entryPoint: string, system: Record<string, Contract>, names: string[]): Promise<Record<string, Entry>> {
  const contracts: Record<string, Entry> = {};
  const deployed = [["entryPoint", "EntryPoint", entryPoint] as const,
    ...Object.entries(system).map(([key, contract], i) => [key, names[i], contract.target as string] as const)];
  for (const [key, contract, address] of deployed) {
    if ((await ethers.provider.getCode(address)) === "0x") throw new Error(`${contract} has no code at ${address}`);
    contracts[key] = { contract, address, abi: (await hre.artifacts.readArtifact(contract)).abi };
  }
  return contracts;
}

/** Writes to a temporary file first, so a running web app never reads half a file. */
export function writeFileSafely(file: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text, { mode });
  renameSync(`${file}.tmp`, file);
}
