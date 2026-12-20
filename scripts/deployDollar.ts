// Deploys the dollar version: a test dollar, passkey wallets, gas sponsorship, claimable links and shop checkout.
// The coin system (staking, governance, emission, MRD) is left out. Used by the tests and the deploy scripts.
import { BaseContract, Contract, ContractFactory, ContractTransactionResponse, Signer, ethers } from "ethers";

export interface DollarConfig {
  entryPoint: string;
  riskSigner: string;
  /** Holds every governance role and receives shop fees. A single key on the test network. */
  council: string;
  /** Receives the whole test-dollar supply. */
  holder: string;
  /** Wei of ETH per whole test dollar. */
  referencePrice: bigint;
  /** Wei deposited to pay for users' gas. */
  deposit: bigint;
  /** Wei staked in the EntryPoint, which ERC-4337 requires of a paymaster that keeps its own records. */
  stake: bigint;
  /** Whole test dollars to create. */
  supply: bigint;
  confirmations?: number;
  firstNonce?: number;
}

const ORDER = ["account", "factory", "paymaster", "gasReserve", "router", "links", "token"] as const;
type Name = (typeof ORDER)[number];
export type DollarSystem = Record<Name, Contract>;
export const DOLLAR_CONTRACTS: Record<Name, string> = {
  account: "PasskeyAccount", factory: "PasskeyFactory", paymaster: "SponsorPaymaster", gasReserve: "GasReserve",
  router: "DollarRouter", links: "ClaimableLinks", token: "TestDollar",
};

export async function deployDollar(
  factoryOf: (name: string) => Promise<ContractFactory>,
  deployer: Signer,
  cfg: DollarConfig,
): Promise<DollarSystem> {
  const from = await deployer.getAddress();
  const first = cfg.firstNonce ?? await deployer.getNonce();
  let next = first;
  /** Each step has a fixed nonce, so a retry after a dropped connection can never run it twice. */
  const step = async (send: (nonce: number) => Promise<ContractTransactionResponse>): Promise<void> => {
    const nonce = next++;
    for (let attempt = 1; ; attempt++) {
      try {
        if ((await deployer.getNonce("latest")) > nonce) return;
        await (await send(nonce)).wait(cfg.confirmations ?? 1);
        return;
      } catch (error) {
        const dropped = /closed|socket|fetch|timeout|ECONN|network|already known|nonce too low|nonce has already/i.test(String((error as Error).message));
        if (attempt === 6 || !dropped) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
      }
    }
  };
  const put = async (name: string, ...args: unknown[]): Promise<Contract> => {
    const factory = (await factoryOf(name)).connect(deployer) as ContractFactory;
    const address = ethers.getCreateAddress({ from, nonce: next });
    await step(async (nonce) => {
      const deployed: BaseContract = await factory.deploy(...args, { nonce });
      return deployed.deploymentTransaction()!;
    });
    return factory.attach(address) as Contract;
  };
  const addr = Object.fromEntries(
    ORDER.map((k, i) => [k, ethers.getCreateAddress({ from, nonce: first + i })]),
  ) as Record<Name, string>;
  const s = {} as DollarSystem;
  s.account = await put("PasskeyAccount", cfg.entryPoint, addr.token, addr.paymaster);
  s.factory = await put("PasskeyFactory", addr.account);
  s.paymaster = await put("SponsorPaymaster", cfg.entryPoint, addr.token, cfg.riskSigner, cfg.council,
    addr.account, addr.factory);
  s.gasReserve = await put("GasReserve", addr.token, cfg.entryPoint, addr.paymaster, cfg.referencePrice);
  s.router = await put("DollarRouter", addr.token, cfg.council, addr.gasReserve, cfg.council, addr.paymaster);
  s.links = await put("ClaimableLinks", addr.token, cfg.council, cfg.council, cfg.riskSigner);
  s.token = await put("TestDollar", cfg.holder, ethers.parseEther(String(cfg.supply)));
  for (const k of ORDER) if ((await s[k].getAddress()) !== addr[k]) throw new Error(`address mismatch: ${k}`);

  await step((nonce) => s.paymaster.wire(addr.gasReserve, addr.router, { nonce }));
  await step((nonce) => s.paymaster.deposit({ value: cfg.deposit, nonce }));
  await step((nonce) => s.paymaster.addStake(86400, { value: cfg.stake, nonce }));
  await step((nonce) => s.paymaster.transferOwnership(cfg.council, { nonce }));
  return s;
}
