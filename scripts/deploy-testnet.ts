// Deploys the whole system to Base Sepolia and sets up the web app for it. Fill in .env first (see .env.example).
//   npm run deploy:testnet
// It writes two files and leaves the local deployment alone:
//   frontend/src/contracts/contracts.base-sepolia.json   addresses and ABIs, all public
//   frontend/.env.local                                  keys for the relayer, faucet and risk signer, all secret
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseEnv } from "node:util";
import hre, { ethers } from "hardhat";
import { NonceManager, Wallet, formatEther, getAddress, isAddress, parseEther, parseUnits } from "ethers";
import { deployAll } from "./deployAll";
import { describeContracts, writeFileSafely } from "./output";

const CHAIN_ID = 84532n;
const PUBLIC_RPC = "https://sepolia.base.org";
const ENTRY_POINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108"; // the official ERC-4337 v0.8 EntryPoint
const OUTPUT = join(hre.config.paths.root, "frontend", "src", "contracts", "contracts.base-sepolia.json");
const KEY_FILE = join(hre.config.paths.root, "frontend", ".env.local");
const KEY_NAMES = { relayer: "RELAYER_PRIVATE_KEY", faucet: "FAUCET_PRIVATE_KEY", riskSigner: "RISK_SIGNER_PRIVATE_KEY" } as const;
const CONFIRMATIONS = 2;
const FAUCET_MRD = parseEther("1000000"); // out of the 80M MRD liquidity share, so no new tokens are created
const STEPS = 27; // 19 contracts and 8 settings
const DEPLOY_GAS = 25_000_000n; // a little above the measured 22M, to check the balance before starting

function ether(name: string, fallback: string): bigint {
  const text = process.env[name] || fallback;
  if (!/^\d+(\.\d{1,18})?$/.test(text)) throw new Error(`${name} must be an amount of ETH, such as ${fallback}`);
  return parseEther(text);
}

function role(name: string, fallback: string): string {
  const value = process.env[name] || fallback;
  if (!isAddress(value)) throw new Error(`${name} is not an address`);
  return getAddress(value);
}

/** Loads the web app's server keys, and makes any that are missing. Saved before use, so funded keys are never lost. */
function serviceWallets(): Record<keyof typeof KEY_NAMES, Wallet> {
  let text = existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8") : "";
  const saved = parseEnv(text);
  const set = (name: string, value: string) => {
    const line = `${name}=${value}`, pattern = new RegExp(`^${name}=.*$`, "m");
    text = pattern.test(text) ? text.replace(pattern, () => line) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
  };
  const wallets = {} as Record<keyof typeof KEY_NAMES, Wallet>;
  for (const [who, name] of Object.entries(KEY_NAMES) as [keyof typeof KEY_NAMES, string][]) {
    try {
      wallets[who] = new Wallet(saved[name] || Wallet.createRandom().privateKey);
    } catch {
      throw new Error(`${name} in frontend/.env.local is not a valid key`);
    }
    set(name, wallets[who].privateKey);
  }
  if (process.env.BASE_SEPOLIA_RPC_URL) set("BASE_SEPOLIA_RPC_URL", JSON.stringify(process.env.BASE_SEPOLIA_RPC_URL));
  if (!saved.TRUSTED_PROXY_COUNT) set("TRUSTED_PROXY_COUNT", "0");
  writeFileSafely(KEY_FILE, text, 0o600);
  return wallets;
}

async function main(): Promise<void> {
  if (hre.network.name !== "baseSepolia") throw new Error("run this with --network baseSepolia");
  const { provider } = ethers;
  const { chainId } = await provider.getNetwork();
  if (chainId !== CHAIN_ID) throw new Error(`the RPC address is for chain ${chainId}, not Base Sepolia (${CHAIN_ID})`);
  const [account] = await ethers.getSigners();
  if (!account) throw new Error("DEPLOYER_PRIVATE_KEY in .env is missing or is not a 64-digit private key");
  if ((await provider.getCode(ENTRY_POINT)) === "0x") throw new Error(`no EntryPoint at ${ENTRY_POINT}`);

  const deposit = ether("PAYMASTER_DEPOSIT_ETH", "0.01"), stake = ether("PAYMASTER_STAKE_ETH", "0.001");
  const targets = { relayer: ether("RELAYER_ETH", "0.01"), faucet: ether("FAUCET_ETH", "0.002") };
  const price = process.env.REFERENCE_PRICE_WEI || "10000000000000";
  if (!/^[1-9]\d*$/.test(price)) throw new Error("REFERENCE_PRICE_WEI must be a whole number above zero");
  const council = role("COUNCIL", account.address);
  const contributors = role("CONTRIBUTORS", account.address), investors = role("INVESTORS", account.address);
  if (stake === 0n) throw new Error("PAYMASTER_STAKE_ETH must be above zero");

  // Stop before spending anything if the deployer cannot pay for all of it.
  // Three times the current base fee, plus a tip several times larger than Base usually needs.
  const baseFee = (await provider.getBlock("latest"))?.baseFeePerGas ?? 0n;
  // Set DEPLOY_FIRST_NONCE to the number this script prints, to continue after a lost connection.
  const resume = process.env.DEPLOY_FIRST_NONCE;
  if (resume && !/^\d+$/.test(resume)) throw new Error("DEPLOY_FIRST_NONCE must be a whole number");
  const nonce = await provider.getTransactionCount(account.address, "latest");
  const firstNonce = resume ? Number(resume) : nonce;
  const left = BigInt(Math.max(STEPS - (nonce - firstNonce), 1));
  const gasCost = ((DEPLOY_GAS * left) / BigInt(STEPS)) * (baseFee * 3n + parseUnits("0.01", "gwei"));
  const needed = gasCost + deposit + stake + targets.relayer + targets.faucet;
  const balance = await provider.getBalance(account.address);
  console.log(`Deployer       ${account.address} has ${formatEther(balance)} ETH`);
  if (balance < needed) {
    throw new Error(`The deployer needs about ${formatEther(needed)} test ETH. Get some from a Base Sepolia faucet, ` +
      "or lower the amounts in .env.");
  }

  const wallets = serviceWallets();
  const startBlock = (await provider.getBlockNumber()) + 1;
  // Counts nonces itself, because a public RPC server may not have seen the last transaction yet.
  const deployer = new NonceManager(account);
  const names: string[] = [];
  console.log(`Deploying 19 contracts. This takes a few minutes. If it stops, run it again with DEPLOY_FIRST_NONCE=${firstNonce}`);
  const system = await deployAll(
    async (name) => {
      names.push(name);
      console.log(`  ${name}`);
      return ethers.getContractFactory(name, account);
    },
    account, // each step sets its own nonce
    {
      entryPoint: ENTRY_POINT, riskSigner: wallets.riskSigner.address, council, liquidity: account.address, contributors, investors,
      referencePrice: BigInt(price), deposit, stake, confirmations: CONFIRMATIONS, firstNonce,
    },
  );

  for (const who of ["relayer", "faucet"] as const) {
    const missing = targets[who] - (await provider.getBalance(wallets[who].address));
    if (missing > 0n) await (await deployer.sendTransaction({ to: wallets[who].address, value: missing })).wait(CONFIRMATIONS);
  }
  await (await system.token.transfer(wallets.faucet.address, FAUCET_MRD)).wait(CONFIRMATIONS);

  const contracts = await describeContracts(ENTRY_POINT, system, names);
  if ((await system.token.balanceOf(wallets.faucet.address)) !== FAUCET_MRD) throw new Error("the faucet holds the wrong amount of MRD");
  if ((await system.paymaster.owner()) !== contracts.timelock.address) throw new Error("the timelock does not own the paymaster");
  if (await system.timelock.hasRole(await system.timelock.DEFAULT_ADMIN_ROLE(), account.address)) {
    throw new Error("the deployer still controls the timelock");
  }

  const output = {
    network: "baseSepolia",
    chainId: Number(chainId),
    // Browsers read this address. The private one from .env stays on the server.
    rpcUrl: PUBLIC_RPC,
    startBlock,
    deployedAt: new Date().toISOString(),
    accounts: {
      deployer: account.address, riskSigner: wallets.riskSigner.address, council, contributors, investors,
      faucet: wallets.faucet.address, relayer: wallets.relayer.address,
    },
    contracts,
  };
  writeFileSafely(OUTPUT, `${JSON.stringify(output, null, 2)}\n`);

  console.log();
  for (const [key, { address }] of Object.entries(contracts)) console.log(key.padEnd(14), address);
  console.log();
  for (const who of ["relayer", "faucet"] as const) {
    console.log(who.padEnd(14), wallets[who].address, formatEther(await provider.getBalance(wallets[who].address)), "ETH");
  }
  console.log(`Spent          ${formatEther(balance - (await provider.getBalance(account.address)))} ETH in total`);
  console.log(`Saved          ${relative(hre.config.paths.root, OUTPUT)}`);
  console.log(`Saved          ${relative(hre.config.paths.root, KEY_FILE)} (secret, ignored by git)`);
  console.log("Start the app  cd frontend && npm run dev:testnet");
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
