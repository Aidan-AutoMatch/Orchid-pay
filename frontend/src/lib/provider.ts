// The connection to the network. Public servers allow about 25 requests a second for each internet connection, and they
// refuse single requests inside a batch, which ethers reports as a failure. This waits a moment and asks again.
import { JsonRpcProvider, type JsonRpcError, type JsonRpcPayload, type JsonRpcResult } from "ethers";

const LIMIT_CODES = [-32005, -32007, -32016];
const WAITS_MS = [300, 600, 1_100, 1_500];

type Answer = JsonRpcResult | JsonRpcError;

/** True if the server refused to look at the request because too many arrived. */
export function isLimited(error: unknown): boolean {
  const { code, message, error: inner } = (error ?? {}) as { code?: unknown; message?: unknown; error?: unknown };
  return LIMIT_CODES.includes(Number(code)) || /request limit|rate limit|too many requests/i.test(String(message))
    || (inner !== undefined && inner !== error && isLimited(inner));
}

export class PatientProvider extends JsonRpcProvider {
  /** A refused request was never carried out, so it is safe to repeat, even for a signed transaction. */
  async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const asked = Array.isArray(payload) ? payload : [payload];
    const answers = new Map((await super._send(payload) as Answer[]).map((answer) => [answer.id, answer]));
    for (const wait of WAITS_MS) {
      const refused = asked.filter(({ id }) => {
        const answer = answers.get(id);
        return answer && "error" in answer && isLimited(answer.error);
      });
      if (!refused.length) break;
      await new Promise((resolve) => setTimeout(resolve, wait * (0.75 + Math.random() / 2)));
      for (const answer of await super._send(refused) as Answer[]) answers.set(answer.id, answer);
    }
    return [...answers.values()] as JsonRpcResult[]; // ethers types it this way, and looks for errors itself
  }
}
