// Says how much a new person would get on top of a link, so the claim page can show it before they make a wallet.
import { isAddress } from "ethers";
import { UserError, connect, post } from "@/lib/server";
import { welcomeGift } from "@/lib/welcome";

export const POST = post<{ sender: string; destination: string }>("welcome", async ({ sender, destination }) => {
  if (typeof sender !== "string" || !isAddress(sender)) throw new UserError("The request is not valid.");
  if (destination && (typeof destination !== "string" || !isAddress(destination))) throw new UserError("The request is not valid.");
  return { amount: String(await welcomeGift(await connect(), sender, destination || undefined)) };
});
