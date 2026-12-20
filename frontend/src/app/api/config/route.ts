import { explain, readDeployment } from "@/lib/server";
import type { ChainConfig } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const { chainId, rpcUrl, startBlock, deployedAt, accounts, contracts } = await readDeployment();
    const { faucet, relayer } = accounts;
    const config: ChainConfig = { chainId, rpcUrl, startBlock, deployedAt, accounts: { faucet, relayer }, contracts };
    return Response.json(config, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const { message, status } = explain(error);
    return Response.json({ error: message }, { status });
  }
}
