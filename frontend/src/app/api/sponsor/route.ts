// The risk service. It approves the gas terms that SponsorPaymaster requires before it pays ETH for an operation.
import { concat, getAddress, getBytes } from "ethers";
import { isFree } from "@/lib/free";
import { checkOperation } from "@/lib/policy";
import { RateLimitError } from "@/lib/rate-limit";
import { connect, freeTurn, post } from "@/lib/server";
import type { SponsorAnswer, UserOp } from "@/lib/types";
import { encodeTerms, paymasterHead } from "@/lib/userop";

const DAY = 86_400;
const VALID_FOR = 10 * 60;

export const POST = post<{ op: UserOp }>("sponsor", async ({ op: request }, ip): Promise<SponsorAnswer> => {
  const { deployment, provider, signer, contract } = await connect();
  const { factory, paymaster } = deployment.contracts;
  checkOperation(request, factory.address);
  const op = request!, { token, links, referrals } = deployment.contracts;
  if (isFree(op.sender, op.callData, { token: token.address, links: links.address, referrals: referrals?.address })) {
    // Only looks whether a turn is left. The relay takes it, once it has checked the signature.
    const giveBack = await freeTurn(getAddress(op.sender), ip).catch((error) => {
      if (error instanceof RateLimitError) return null;
      throw error;
    });
    await giveBack?.();
    if (giveBack) return { free: true };
  }
  const guard = await contract("paymaster", "relayer");
  const minRate: bigint = await guard.minRate();
  const latest = await provider.getBlock("latest");
  const now = Math.max(Math.floor(Date.now() / 1000), latest?.timestamp ?? 0);
  // The paymaster counts spending per day, so a window must stay inside one day.
  const day = Math.floor(now / DAY);
  const after = Math.max(now - 60, day * DAY);
  const until = Math.min(now + VALID_FOR, (day + 1) * DAY - 1);
  const terms = encodeTerms(after, until, day, minRate * 2n); // the minimum is half the reference price
  const head = paymasterHead(paymaster.address);
  const unsigned = { ...op, paymasterAndData: concat([head, terms, `0x${"00".repeat(65)}`]), signature: "0x" };
  const digest: string = await guard.digest(unsigned, terms);
  const signature = await (await signer("riskSigner")).signMessage(getBytes(digest));
  return { paymasterAndData: concat([head, terms, signature]) };
});
