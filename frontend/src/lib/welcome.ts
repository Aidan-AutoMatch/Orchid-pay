// The welcome gift: extra MRD for a new person who claims a link from a trusted sender. ClaimableLinks holds the money
// and its own limits. This adds the part that it cannot check: who the links came from, and whether the wallet is new.
import "server-only";
import { getAddress } from "ethers";
import { limits, type Connection } from "./server";
import { BONUS_TYPES, claimDomain } from "./userop";

const VALID_FOR = 10 * 60;
const DAY = 86_400;

/** MRD wei that this claim can get, or zero. Without a destination, it answers for somebody with a new wallet. */
export async function welcomeGift(connection: Connection, sender: string, destination?: string): Promise<bigint> {
  const { deployment, provider, contract } = connection;
  if (!deployment.contracts.referrals) return 0n;
  const { welcomeSenders } = limits();
  if (welcomeSenders !== "any" && !welcomeSenders.includes(getAddress(sender))) return 0n;
  const links = await contract("links", "relayer");
  const day = Math.floor(Date.now() / 1000 / DAY);
  const [signer, amount, pool, spent, perDay, used, perSender, welcomed, code]: [string, bigint, bigint, bigint, bigint, bigint, bigint, boolean, string] =
    await Promise.all([
      links.bonusSigner(), links.bonusAmount(), links.bonusPool(), links.bonusSpent(day), links.bonusPerDay(),
      links.senderBonuses(sender, day), links.bonusesPerSenderPerDay(),
      destination ? links.welcomed(destination) : false, destination ? provider.getCode(destination) : "0x",
    ]);
  const open = signer === deployment.accounts.riskSigner && pool >= amount && spent + amount <= perDay && used < perSender;
  return open && !welcomed && code === "0x" ? amount : 0n; // a wallet that has paid before is on chain, so it has code
}

/** The approval that ClaimableLinks needs. It names one link and one wallet, so it cannot be used for another. */
export async function approveGift(connection: Connection, sender: string, claimAddress: string, destination: string) {
  const { deployment, provider, signer } = connection;
  const latest = await provider.getBlock("latest");
  const deadline = Math.max(Math.floor(Date.now() / 1000), latest?.timestamp ?? 0) + VALID_FOR;
  const domain = claimDomain(deployment.contracts.links.address, deployment.chainId);
  const signature = await (await signer("riskSigner")).signTypedData(domain, BONUS_TYPES, { sender, claimAddress, destination, deadline });
  return { deadline, signature };
}
