// Deploys ReferralRewards next to a system that is already live, and fills both reward pots. Nothing else changes.
import { artifacts, ethers } from "hardhat";
import { Contract, formatEther, parseEther, type Signer } from "ethers";
import type { Entry } from "./output";

/** Pays the invite share. At 10% of burn, this covers purchases worth about 6.7 million MRD. */
const INVITE_POT = parseEther("1000");
/** Pays 20 MRD to each new person, so it covers 100 people. */
const WELCOME_POT = parseEther("2000");

export async function addReferrals(contracts: Record<string, Entry>, deployer: Signer, confirmations = 1): Promise<Entry> {
  const token = new Contract(contracts.token.address, contracts.token.abi, deployer);
  const links = new Contract(contracts.links.address, contracts.links.abi, deployer);
  const factory = await ethers.getContractFactory("ReferralRewards", deployer);
  const rewards = await factory.deploy(contracts.token.address, contracts.router.address);
  await rewards.deploymentTransaction()!.wait(confirmations);
  const address = await rewards.getAddress();
  await (await token.transfer(address, INVITE_POT)).wait(confirmations);
  const missing = WELCOME_POT - ((await links.bonusPool()) as bigint);
  if (missing > 0n) await (await token.transfer(links.target, missing)).wait(confirmations);
  console.log(`Invite rewards ${address} with ${formatEther(await token.balanceOf(address))} MRD`);
  console.log(`Welcome gifts  ${formatEther(await links.bonusPool())} MRD`);
  return { contract: "ReferralRewards", address, abi: (await artifacts.readArtifact("ReferralRewards")).abi };
}
