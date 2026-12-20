// Deploys the whole system to a local Hardhat node and writes every address and ABI for the web app.
//   npx hardhat node
//   npx hardhat run scripts/deploy-local.ts --network localhost
import { join, relative } from "node:path";
import hre, { ethers } from "hardhat";
import { formatEther, parseEther } from "ethers";
import { deployAll } from "./deployAll";
import { addReferrals } from "./referrals";
import { describeContracts, writeFileSafely } from "./output";

const OUTPUT = join(hre.config.paths.root, "frontend", "src", "contracts", "contracts.json");
const PAYMASTER_DEPOSIT = parseEther("10");
const PAYMASTER_STAKE = parseEther("1");
// Both come out of the 80M MRD liquidity share minted at launch, so no new tokens are created.
const FAUCET_MRD = parseEther("1000000");
const RELAYER_MRD = parseEther("100000");
const GENESIS_SUPPLY = parseEther("600000000");
const LIQUIDITY_SHARE = parseEther("80000000");
const REFERENCE_PRICE = 10n ** 13n; // wei per MRD, so 1 ETH = 100,000 MRD

async function main(): Promise<void> {
  if (hre.network.name !== "localhost") throw new Error("run this with --network localhost");
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 31337n) throw new Error(`chain ${chainId} is not a local Hardhat node`);

  const [deployer, riskSigner, council, contributors, investors, faucet, relayer] = await ethers.getSigners();
  const startBlock = (await ethers.provider.getBlockNumber()) + 1;

  // A local chain has no ERC-4337 EntryPoint, so deploy the official one.
  const entryPoint = await (await ethers.getContractFactory("EntryPoint", deployer)).deploy();
  await entryPoint.waitForDeployment();

  // deployAll asks for one factory per contract, in the order of the object it returns.
  const names: string[] = [];
  const system = await deployAll(
    async (name) => {
      names.push(name);
      return ethers.getContractFactory(name, deployer);
    },
    deployer,
    {
      entryPoint: await entryPoint.getAddress(),
      riskSigner: riskSigner.address,
      council: council.address,
      // Only the emission contract can mint. The first account gets its test MRD from the launch mint.
      liquidity: deployer.address,
      contributors: contributors.address,
      investors: investors.address,
      referencePrice: REFERENCE_PRICE,
      deposit: PAYMASTER_DEPOSIT,
      stake: PAYMASTER_STAKE,
    },
  );

  for (const [wallet, amount] of [[faucet, FAUCET_MRD], [relayer, RELAYER_MRD]] as const) {
    await (await system.token.transfer(wallet.address, amount)).wait();
  }

  const contracts = await describeContracts(await entryPoint.getAddress(), system, names);

  const balance = (address: string): Promise<bigint> => system.token.balanceOf(address);
  const holdings = [
    ["First account", deployer.address, LIQUIDITY_SHARE - FAUCET_MRD - RELAYER_MRD],
    ["Faucet", faucet.address, FAUCET_MRD],
    ["Relayer", relayer.address, RELAYER_MRD],
  ] as const;
  for (const [label, address, expected] of holdings) {
    if ((await balance(address)) !== expected) throw new Error(`${label} holds the wrong amount of MRD`);
  }
  if ((await system.token.totalSupply()) !== GENESIS_SUPPLY) throw new Error("total supply is not the 600M launch mint");
  const minter = await system.token.MINTER_ROLE();
  if (!(await system.token.hasRole(minter, contracts.emission.address))) throw new Error("emission cannot mint");
  for (const [label, address] of holdings) {
    if (await system.token.hasRole(minter, address)) throw new Error(`${label} can mint`);
  }
  const gasMoney: bigint = await entryPoint.balanceOf(contracts.paymaster.address);
  if (gasMoney !== PAYMASTER_DEPOSIT) throw new Error("the paymaster deposit is wrong");

  // Off by default, like the live network. INVITES=on switches on invites and welcome gifts.
  if (process.env.INVITES === "on") contracts.referrals = await addReferrals(contracts, deployer);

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
      contributors: contributors.address,
      investors: investors.address,
      faucet: faucet.address,
      relayer: relayer.address,
    },
    contracts,
  };
  writeFileSafely(OUTPUT, `${JSON.stringify(output, null, 2)}\n`);

  for (const [key, { address }] of Object.entries(contracts)) console.log(key.padEnd(14), address);
  console.log();
  for (const [label, address, amount] of holdings) console.log(label.padEnd(14), address, formatEther(amount), "MRD");
  console.log(`Paymaster      ${formatEther(gasMoney)} ETH deposited for gas`);
  console.log(`Saved          ${relative(hre.config.paths.root, OUTPUT)}`);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
