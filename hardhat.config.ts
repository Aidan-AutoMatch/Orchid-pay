import { existsSync } from "node:fs";
import { join } from "node:path";
import { HardhatUserConfig, subtask } from "hardhat/config";
import {
  TASK_COMPILE_SOLIDITY_CHECK_ERRORS,
  TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD,
  TASK_COMPILE_SOLIDITY_LOG_COMPILATION_ERRORS,
} from "hardhat/builtin-tasks/task-names";
import "@nomicfoundation/hardhat-toolbox";

// Use the pinned npm compiler so builds need no separate download.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async () => ({
  compilerPath: require.resolve("solc/soljson.js"),
  isSolcJs: true,
  version: "0.8.28",
  longVersion: require("solc").version(),
}));

// Solc prints warning 2394 once for any use of transient storage. The only use here is OpenZeppelin's
// reentrancy guard, which clears its slot after every call. Every other warning still shows.
interface SolcMessage {
  errorCode?: string;
  sourceLocation?: { file: string };
}
const isKnown = (e: SolcMessage) =>
  e.errorCode === "2394" && e.sourceLocation?.file === "@openzeppelin/contracts/utils/TransientSlot.sol";
for (const name of [TASK_COMPILE_SOLIDITY_CHECK_ERRORS, TASK_COMPILE_SOLIDITY_LOG_COMPILATION_ERRORS]) {
  subtask(name, async (args: { output: { errors?: SolcMessage[] }; quiet: boolean }, _hre, runSuper) =>
    runSuper({ ...args, output: { ...args.output, errors: args.output.errors?.filter((e) => !isKnown(e)) } }),
  );
}

const ENV_FILE = join(__dirname, ".env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE); // variables that are already set win

// A missing or mistyped key must not stop local work, so it is left out here. scripts/deploy-testnet.ts reports it.
const deployerKey = (process.env.DEPLOYER_PRIVATE_KEY ?? "").trim().replace(/^(0x)?/, "0x");

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun", viaIR: true },
  },
  networks: {
    // FORK=prague turns off the P-256 precompile that passkeys use when it is available.
    hardhat: { hardfork: process.env.FORK ?? "osaka", initialBaseFeePerGas: 0 },
    // The stress test puts its own slow network on the usual port, so the node moves to another one.
    localhost: { url: process.env.LOCAL_NODE_URL || "http://127.0.0.1:8545" },
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
      chainId: 84532,
      accounts: /^0x[0-9a-fA-F]{64}$/.test(deployerKey) ? [deployerKey] : [],
    },
  },
  gasReporter: { enabled: process.env.REPORT_GAS === "true", offline: true },
  mocha: { timeout: 300_000 },
};

export default config;
