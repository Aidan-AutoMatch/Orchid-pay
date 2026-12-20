// Testnet deployment: npx hardhat run scripts/deploy.ts  (the chain is chosen by RPC_URL)
// Set every variable below to an address you control. Mainnet is refused until you have audits.
import hre from "hardhat";
import { ContractFactory, JsonRpcProvider, Wallet, isAddress, parseEther } from "ethers";
import { deployAll } from "./deployAll";

const TESTNETS = [84532n /* Base Sepolia */, 11155420n /* OP Sepolia */, 31337n /* local */];

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

function address(name: string): string {
  const value = need(name);
  if (!isAddress(value)) throw new Error(`${name} is not an address`);
  return value;
}

async function main(): Promise<void> {
  const provider = new JsonRpcProvider(need("RPC_URL"), undefined, { cacheTimeout: -1 });
  const { chainId } = await provider.getNetwork();
  if (!TESTNETS.includes(chainId)) throw new Error(`chain ${chainId} is not an allowed testnet`);
  const deployer = new Wallet(need("DEPLOYER_KEY"), provider);
  const factoryOf = async (name: string) => {
    const artifact = await hre.artifacts.readArtifact(name);
    return new ContractFactory(artifact.abi, artifact.bytecode, deployer);
  };
  const system = await deployAll(factoryOf, deployer, {
    entryPoint: process.env.ENTRY_POINT ?? "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108", // v0.8
    riskSigner: address("RISK_SIGNER"),
    council: address("COUNCIL"),
    liquidity: address("LIQUIDITY"),
    contributors: address("CONTRIBUTORS"),
    investors: address("INVESTORS"),
    referencePrice: BigInt(need("REFERENCE_PRICE_WEI")),
    deposit: parseEther("0.05"),
    stake: parseEther("0.1"),
  });
  for (const [name, contract] of Object.entries(system)) console.log(name.padEnd(14), await contract.getAddress());
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
