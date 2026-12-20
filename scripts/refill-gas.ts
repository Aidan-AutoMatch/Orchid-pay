// Moves test ETH from the deployer to what pays the network fees on Base Sepolia. There are two pots:
//   relayer   pays for free payments, links and claims. It is not repaid, so this is the one that runs out.
//   fund      the paymaster's deposit, for shop payments and for payments after the daily free limit.
//   npx hardhat run scripts/refill-gas.ts --network baseSepolia              fills the relayer
//   TO=fund npx hardhat run scripts/refill-gas.ts --network baseSepolia      fills the fund
// AMOUNT sets how much (0.0005 if left out). PREVIEW=1 checks everything and sends nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import hre, { ethers } from "hardhat";
import { Contract, formatEther, parseEther } from "ethers";

const PAYMENT_COST = 2_600_000_000_000n; // wei, the average of five live payments on 17 December 2026
const FREE_COST = 2_000_000_000_000n; // wei, the average of two first payments and two link claims on the same day
const KEEP = parseEther("0.0001"); // stays with the deployer, for its own fees

async function main(): Promise<void> {
  const { chainId } = await ethers.provider.getNetwork();
  if (hre.network.name !== "baseSepolia" || chainId !== 84532n) throw new Error("run this with --network baseSepolia");
  const text = process.env.AMOUNT || "0.0005";
  if (!/^\d+(\.\d{1,18})?$/.test(text) || parseEther(text) === 0n) throw new Error("AMOUNT must be an amount of ETH, such as 0.0005");
  const amount = parseEther(text), to = process.env.TO || "relayer";
  if (to !== "relayer" && to !== "fund") throw new Error("TO must be relayer or fund");
  const { contracts, accounts } = JSON.parse(readFileSync(join(hre.config.paths.root, "frontend/src/contracts/contracts.base-sepolia.json"), "utf8"));
  const [deployer] = await ethers.getSigners();
  if (deployer?.address !== accounts.deployer) throw new Error("DEPLOYER_PRIVATE_KEY in .env is not the key that deployed the contracts");
  const paymaster = new Contract(contracts.paymaster.address, contracts.paymaster.abi, deployer);
  const entryPoint = new Contract(contracts.entryPoint.address, contracts.entryPoint.abi, deployer);
  const relayer = (block?: number): Promise<bigint> => ethers.provider.getBalance(accounts.relayer, block ?? "latest");
  const show = async (when: string, block?: number) => {
    const [free, shop] = await Promise.all([relayer(block), fund(block)]);
    console.log(`${when}  relayer ${formatEther(free)} test ETH, about ${free / FREE_COST} free payments. Fund ${formatEther(shop)}, about ${shop / PAYMENT_COST} shop payments.`);
  };
  const fund = (block?: number): Promise<bigint> => entryPoint.balanceOf(contracts.paymaster.address, block ? { blockTag: block } : {});

  const balance = await ethers.provider.getBalance(deployer.address);
  await show("Now:   ");
  console.log(`The deployer wallet ${deployer.address} has ${formatEther(balance)} test ETH to give.`);
  if (balance < amount + KEEP) throw new Error(`That is too little to add ${text}. Get more free test ETH first, or set a smaller AMOUNT.`);
  if (to === "fund") await paymaster.deposit.estimateGas({ value: amount }); // fails here if the deposit would fail
  if (process.env.PREVIEW === "1") return console.log(`Practice run: would add ${text} test ETH to the ${to}. Nothing was sent.`);

  const sent = await (to === "fund" ? paymaster.deposit({ value: amount }) : deployer.sendTransaction({ to: accounts.relayer, value: amount }));
  const receipt = await sent.wait(2);
  await show("After: ", receipt!.blockNumber);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
