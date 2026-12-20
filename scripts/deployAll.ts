// Deploys the whole system. Used by both the tests and scripts/deploy.ts.
import { BaseContract, Contract, ContractFactory, ContractTransactionResponse, Signer, ethers } from "ethers";

export interface DeployConfig {
  entryPoint: string;
  riskSigner: string;
  council: string;
  liquidity: string;
  contributors: string;
  investors: string;
  /** Wei of ETH per whole MRD. */
  referencePrice: bigint;
  /** Wei deposited to pay for users' gas. */
  deposit: bigint;
  /** Wei staked in the EntryPoint, which ERC-4337 requires of a paymaster that keeps its own records. */
  stake: bigint;
  /** Blocks to wait after each transaction. Public RPC servers can lag behind each other, so one is not enough there. */
  confirmations?: number;
  /** The deployer's transaction count when an interrupted deployment began. Steps that went through are skipped. */
  firstNonce?: number;
}

// Deployment order. Contracts refer to each other, so every address is worked out in advance.
const ORDER = ["account", "factory", "timelock", "staking", "governor", "veto", "treasury", "paymaster", "gasReserve",
  "router", "rebates", "emission", "distribution", "links", "vCommunity", "vTreasury", "vContributors", "vInvestors", "token"] as const;
type Name = (typeof ORDER)[number];
export type System = Record<Name, Contract>;

export async function deployAll(
  factoryOf: (name: string) => Promise<ContractFactory>,
  deployer: Signer,
  cfg: DeployConfig,
): Promise<System> {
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
  const DAY = 86400n, MONTH = (DAY * 1461n) / 48n, M = (n: number) => ethers.parseEther(String(n * 1e6));
  const addr = Object.fromEntries(
    ORDER.map((k, i) => [k, ethers.getCreateAddress({ from, nonce: first + i })]),
  ) as Record<Name, string>;
  const latest = await deployer.provider!.getBlock("latest");
  const now = BigInt(latest!.timestamp);
  const s = {} as System;
  s.account = await put("PasskeyAccount", cfg.entryPoint, addr.token, addr.paymaster);
  s.factory = await put("PasskeyFactory", addr.account);
  s.timelock = await put("TimelockController", 7n * DAY, [], [ethers.ZeroAddress], from);
  s.staking = await put("StakingVault", addr.token);
  s.governor = await put("MeridianGovernor", addr.staking, addr.timelock);
  s.veto = await put("SunsetVeto", addr.timelock, cfg.council);
  s.treasury = await put("TreasuryVault", addr.token, addr.timelock);
  s.paymaster = await put("SponsorPaymaster", cfg.entryPoint, addr.token, cfg.riskSigner, cfg.council,
    addr.account, addr.factory);
  s.gasReserve = await put("GasReserve", addr.token, cfg.entryPoint, addr.paymaster, cfg.referencePrice);
  s.router = await put("PaymentRouter", addr.token, addr.timelock, addr.gasReserve, addr.staking, addr.paymaster);
  s.rebates = await put("RebatePool", addr.token, addr.router);
  s.emission = await put("EmissionController", addr.token, addr.timelock, addr.staking, addr.rebates, addr.gasReserve);
  s.distribution = await put("CommunityDistribution", addr.token, addr.router, addr.vCommunity);
  s.links = await put("ClaimableLinks", addr.token, addr.timelock, cfg.council, cfg.riskSigner);
  s.vCommunity = await put("CliffVesting", addr.distribution, now, 24n * MONTH, 0);
  s.vTreasury = await put("CliffVesting", addr.treasury, now, 48n * MONTH, 0);
  s.vContributors = await put("CliffVesting", cfg.contributors, now, 48n * MONTH, 12n * MONTH);
  s.vInvestors = await put("CliffVesting", cfg.investors, now, 36n * MONTH, 12n * MONTH);
  s.token = await put("MeridianToken", addr.emission,
    [cfg.liquidity, addr.vCommunity, addr.vTreasury, addr.vContributors, addr.vInvestors],
    [M(80), M(150), M(150), M(120), M(100)]);
  for (const k of ORDER) if ((await s[k].getAddress()) !== addr[k]) throw new Error(`address mismatch: ${k}`);

  await step((nonce) => s.paymaster.wire(addr.gasReserve, addr.router, { nonce }));
  await step((nonce) => s.paymaster.deposit({ value: cfg.deposit, nonce }));
  await step((nonce) => s.paymaster.addStake(86400, { value: cfg.stake, nonce }));
  await step((nonce) => s.paymaster.transferOwnership(addr.timelock, { nonce }));
  await step(async (nonce) => s.timelock.grantRole(await s.timelock.PROPOSER_ROLE(), addr.governor, { nonce }));
  await step(async (nonce) => s.timelock.grantRole(await s.timelock.CANCELLER_ROLE(), addr.governor, { nonce }));
  await step(async (nonce) => s.timelock.grantRole(await s.timelock.CANCELLER_ROLE(), addr.veto, { nonce }));
  await step(async (nonce) => s.timelock.renounceRole(await s.timelock.DEFAULT_ADMIN_ROLE(), from, { nonce }));
  return s;
}
