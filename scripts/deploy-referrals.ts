// Adds invite rewards to the live Base Sepolia contracts. It changes no other contract, wallet or balance.
//   npx hardhat run scripts/deploy-referrals.ts --network baseSepolia
import { readFileSync } from "node:fs";
import { join } from "node:path";
import hre, { ethers } from "hardhat";
import { formatEther, parseEther } from "ethers";
import { writeFileSafely } from "./output";
import { addReferrals } from "./referrals";

const FILE = join(hre.config.paths.root, "frontend", "src", "contracts", "contracts.base-sepolia.json");
const CONFIRMATIONS = 2; // public RPC servers can lag behind each other

async function main(): Promise<void> {
  if (hre.network.name !== "baseSepolia") throw new Error("run this with --network baseSepolia");
  const { chainId } = await ethers.provider.getNetwork();
  const deployment = JSON.parse(readFileSync(FILE, "utf8"));
  if (Number(chainId) !== 84532 || deployment.chainId !== 84532) throw new Error("this is not Base Sepolia");
  if (deployment.contracts.referrals) throw new Error(`already deployed at ${deployment.contracts.referrals.address}`);
  const [deployer] = await ethers.getSigners();
  if (deployer?.address !== deployment.accounts.deployer) throw new Error("DEPLOYER_PRIVATE_KEY in .env is not the key that deployed the contracts");
  const before = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer       ${deployer.address} has ${formatEther(before)} ETH`);
  if (before < parseEther("0.0001")) throw new Error("the deployer needs at least 0.0001 test ETH");

  deployment.contracts.referrals = await addReferrals(deployment.contracts, deployer, CONFIRMATIONS);
  writeFileSafely(FILE, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`Spent          ${formatEther(before - (await ethers.provider.getBalance(deployer.address)))} ETH`);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
