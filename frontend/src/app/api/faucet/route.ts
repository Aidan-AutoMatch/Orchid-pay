// Gives play money to a wallet from this app. The wallet signs the request, so nobody can use up another wallet's turn.
import { getAddress, isAddress, isHexString, parseEther } from "ethers";
import { FAUCET_GAS, gasPrice } from "@/lib/policy";
import { UserError, baseFee, connect, gasPriceCap, limits, post, sendPaid, store, walletKey } from "@/lib/server";
import type { Confirmation, FaucetRequest } from "@/lib/types";
import { hashFaucetRequest } from "@/lib/userop";
import { keyId } from "@/lib/recovery";
import { verifyWebAuthn } from "@/lib/webauthn";

const AMOUNT = parseEther("1000");
const MAX_AGE = 5 * 60;

export const maxDuration = 120; // seconds. Waiting for the network can take more than a minute.

export const POST = post<FaucetRequest>("faucet", async ({ address, x, y, issuedAt, signature }, ip): Promise<Confirmation> => {
  if (typeof address !== "string" || !isAddress(address)) throw new UserError("That is not a wallet address.");
  if (!isHexString(x, 32) || !isHexString(y, 32) || !isHexString(signature) || !Number.isSafeInteger(issuedAt)) {
    throw new UserError("The request is not valid.");
  }
  if (Math.abs(Date.now() / 1000 - issuedAt!) > MAX_AGE) {
    throw new UserError("This request is too old. Check that your device's clock is right, then try again.");
  }
  const wallet = getAddress(address);
  const connection = await connect();
  const { deployment, provider, contract } = connection;
  const hash = hashFaucetRequest(wallet, issuedAt!, deployment.contracts.token.address, deployment.chainId);
  if (!verifyWebAuthn(hash, signature, x, y)) throw new UserError("The wallet signature was rejected.", 401);
  const owner = await walletKey(connection, wallet, keyId({ x, y }), { x, y, index: 0n });
  if (owner?.x !== x || owner.y !== y) throw new UserError("The wallet signature was rejected.", 401);

  const token = await contract("token", "faucet");
  if ((await token.balanceOf(wallet)) >= AMOUNT) {
    throw new UserError("You already have $1,000 or more. Spend some first.", 429);
  }
  const price = gasPrice(await baseFee(provider), gasPriceCap());
  await token.transfer.staticCall(wallet, AMOUNT);

  const { faucetPerIp, faucetPerWallet, faucetTotal } = limits();
  const here = `faucet:${deployment.deployedAt}`; // a new token starts new counts. The ETH budget is shared by all.
  const giveBack = await store().take(
    { key: `${here}:wallet:${wallet}`, ...faucetPerWallet },
    { key: `${here}:ip:${ip}`, ...faucetPerIp },
    { key: `${here}:total`, ...faucetTotal },
  );
  try {
    const receipt = await sendPaid(connection, "faucet", FAUCET_GAS, price, (gas) => token.transfer(wallet, AMOUNT, gas));
    return { hash: receipt.hash, block: receipt.blockNumber, fee: "0" };
  } catch (error) {
    // A timeout may still go through, so it keeps the turn used.
    if ((error as { code?: string }).code !== "TIMEOUT") await giveBack();
    throw error;
  }
});
