import { expect } from "chai";
import { ZeroHash, id, parseEther } from "ethers";
import { E18, bal, ep, factoryOf, fund, go, s, w } from "./helpers";

describe("Access control", () => {
  const roleOf = (name: string) => id(name);

  it("gives each role to one fixed contract and leaves no admin to change it", async () => {
    const holders = [
      [s.token, "MINTER_ROLE", s.emission.target],
      [s.emission, "GOVERNANCE_ROLE", s.timelock.target],
      [s.router, "GOVERNANCE_ROLE", s.timelock.target],
      [s.treasury, "GOVERNANCE_ROLE", s.timelock.target],
      [s.veto, "COUNCIL_ROLE", w.council.address],
      [s.links, "GOVERNANCE_ROLE", s.timelock.target],
      [s.links, "COUNCIL_ROLE", w.council.address],
    ] as const;
    for (const [contract, role, holder] of holders) {
      expect(await contract.hasRole(roleOf(role), holder)).to.equal(true);
      expect(await contract.hasRole(roleOf(role), w.deployer.address)).to.equal(false);
      expect(await contract.getRoleAdmin(roleOf(role))).to.equal(ZeroHash);
      for (const account of [w.deployer.address, w.council.address, s.timelock.target, s.emission.target]) {
        expect(await contract.hasRole(ZeroHash, account)).to.equal(false);
      }
      await expect(contract.connect(w.deployer).grantRole(roleOf(role), w.mallory.address))
        .to.be.revertedWithCustomError(contract as any, "AccessControlUnauthorizedAccount")
        .withArgs(w.deployer.address, ZeroHash);
      await expect(contract.connect(w.deployer).revokeRole(roleOf(role), holder))
        .to.be.revertedWithCustomError(contract as any, "AccessControlUnauthorizedAccount");
    }
  });
});

describe("Attack: reentrancy", () => {
  it("blocks a buyer that re-enters the gas auction during its ETH refund", async () => {
    await fund(s.gasReserve.target, 300_000n * E18); // enough for a second lot
    await go(s.gasReserve.kick());
    const factory = await factoryOf("ReentrantBuyer");
    const attacker = (await factory.deploy(s.gasReserve.target)) as any;
    await attacker.waitForDeployment();
    const deposit: bigint = await ep.balanceOf(s.paymaster.target);

    await go(attacker.connect(w.mallory).attack({ value: parseEther("9") }));

    expect(await attacker.reentryBlocked()).to.equal(true);
    expect(await attacker.reason()).to.equal(id("ReentrancyGuardReentrantCall()").slice(0, 10));
    expect(await bal(await attacker.getAddress())).to.equal(250_000n * E18);
    expect(await bal(s.gasReserve.target)).to.equal(50_000n * E18);
    expect((await ep.balanceOf(s.paymaster.target)) - deposit).to.be.greaterThan(parseEther("4.9"));
  });
});
