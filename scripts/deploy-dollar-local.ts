// Deploys the dollar version to a local Hardhat node and writes every address and ABI for the web app.
//   npx hardhat node
//   npx hardhat run scripts/deploy-local.ts --network localhost
import { join, relative } from "node:path";
import hre, { ethers } from "hardhat";
import { formatEther, parseEther } from "ethers";
import { DOLLAR_CONTRACTS, deployDollar } from "./deployDollar";
import { describeContracts, writeFileSafely } from "./output";

const OUTPUT = join(hre.config.paths.root, "frontend", "src", "contracts", "contracts.json");
const PAYMASTER_DEPOSIT = parseEther("10");
const PAYMASTER_STAKE = parseEther("1");
const SUPPLY = 100_000_000n; // test dollars, all made at once and held by the first account
const FAUCET_USD = parseEther("10000000");
const RELAYER_USD = parseEther("100000");
const REFERENCE_PRICE = 333_333_333_333_333n; // wei per test dollar, so 1 ETH = 3,000 dollars

async function main(): Promise<void> {
  if (hre.network.name !== "localhost") throw new Error("run this with --network localhost");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 31337n) throw new Error(`chain ${chainId} is not a local Hardhat node`);

  const [deployer, riskSigner, council, , , faucet, relayer] = await ethers.getSigners();
  const startBlock = (await ethers.provider.getBlockNumber()) + 1;

  // A local chain has no ERC-4337 EntryPoint, so deploy the official one.
  const entryPoint = await (await ethers.getContractFactory("EntryPoint", deployer)).deploy();
  await entryPoint.waitForDeployment();

  const system = await deployDollar(
    async (name) => ethers.getContractFactory(name, deployer),
    deployer,
    {
      entryPoint: await entryPoint.getAddress(), riskSigner: riskSigner.address, council: council.address,
      holder: deployer.address, supply: SUPPLY, referencePrice: REFERENCE_PRICE,
      deposit: PAYMASTER_DEPOSIT, stake: PAYMASTER_STAKE,
    },
  );

  for (const [wallet, amount] of [[faucet, FAUCET_USD], [relayer, RELAYER_USD]] as const) {
    await (await system.token.transfer(wallet.address, amount)).wait();
  }

  const contracts = await describeContracts(await entryPoint.getAddress(), system,
    Object.keys(system).map((k) => DOLLAR_CONTRACTS[k as keyof typeof DOLLAR_CONTRACTS]));

  const holdings = [
    ["First account", deployer.address, parseEther(String(SUPPLY)) - FAUCET_USD - RELAYER_USD],
    ["Faucet", faucet.address, FAUCET_USD],
    ["Relayer", relayer.address, RELAYER_USD],
  ] as const;
  for (const [label, address, expected] of holdings) {
    if ((await system.token.balanceOf(address)) !== expected) throw new Error(`${label} holds the wrong amount of test dollars`);
  }
  const gasMoney: bigint = await entryPoint.balanceOf(contracts.paymaster.address);
  if (gasMoney !== PAYMASTER_DEPOSIT) throw new Error("the paymaster deposit is wrong");

  const output = {
    network: "localhost",
    chainId: Number(chainId),
    rpcUrl: "http://127.0.0.1:8545",
    startBlock,
    deployedAt: new Date().toISOString(),
    accounts: {
      deployer: deployer.address,
      riskSigner: riskSigner.address,
      council: council.address,
      faucet: faucet.address,
      relayer: relayer.address,
    },
    contracts,
  };
  writeFileSafely(OUTPUT, `${JSON.stringify(output, null, 2)}\n`);

  for (const [key, { address }] of Object.entries(contracts)) console.log(key.padEnd(14), address);
  console.log();
  for (const [label, address, amount] of holdings) console.log(label.padEnd(14), address, formatEther(amount), "tUSD");
  console.log(`Paymaster      ${formatEther(gasMoney)} ETH deposited for gas`);
  console.log(`Saved          ${relative(hre.config.paths.root, OUTPUT)}`);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
