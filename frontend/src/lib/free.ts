// Decides which payments the relayer sends for free: money between people. Such an operation has a gas price of zero and
// no paymaster, so the EntryPoint charges nobody and the relayer pays the network itself. It repays nothing, so there is
// no ETH for a self-made bundler to collect. The limits in policy.ts cap what it can cost.
import { AbiCoder, Interface, getAddress } from "ethers";
import { BATCH_MODE } from "./userop";

const coder = AbiCoder.defaultAbiCoder();
const BATCH = ["tuple(address,uint256,bytes)[]"];
const wallet = new Interface([
  "function execute(bytes32 mode, bytes data)", "function approveDevice(bytes32 x, bytes32 y)",
  "function queuePayment(address to, uint128 amount)", "function sendQueued(uint256 id)",
]);
const token = new Interface(["function transfer(address to, uint256 amount)", "function approve(address spender, uint256 amount)"]);
const links = new Interface([
  "function create(address claimAddress, uint96 amount, uint96 relayFee, uint56 expiresAt)",
  "function refund(address sender, address claimAddress)",
]);
const referrals = new Interface(["function join(address inviter)"]);

export interface FreeTargets { token: string; links: string; referrals?: string }

/**
 * True only for exactly one payment to a person, one new link or one returned link, and nothing else in the batch except
 * approving the first device and recording an inviter. Anything unexpected is not free.
 */
export function isFree(sender: string, callData: string, targets: FreeTargets): boolean {
  try {
    const [mode, data] = wallet.decodeFunctionData("execute", callData);
    const calls = [...coder.decode(BATCH, data)[0]].map(([to, value, body]: [string, bigint, string]) => ({ to, value, body }));
    // An unusual encoding could mean something else to the contract than it does here.
    if (mode !== BATCH_MODE || coder.encode(BATCH, [calls.map((c) => [c.to, c.value, c.body])]) !== data
      || wallet.encodeFunctionData("execute", [mode, data]) !== callData.toLowerCase()) return false;
    const self = getAddress(sender);
    let payments = 0, devices = 0, joins = 0, approved: bigint | null = null;
    for (const { to, value, body } of calls) {
      if (value !== 0n) return false;
      if (to === self) {
        const call = wallet.parseTransaction({ data: body });
        if (call?.name === "approveDevice") devices++;
        else if (call?.name === "queuePayment" || call?.name === "sendQueued") payments++;
        else return false;
      } else if (to === targets.token) {
        const call = token.parseTransaction({ data: body });
        if (call?.name === "transfer" && call.args.amount > 0n) payments++;
        else if (call?.name === "approve" && call.args.spender === targets.links && approved === null) approved = call.args.amount;
        else return false;
      } else if (to === targets.links) {
        const call = links.parseTransaction({ data: body });
        if (call?.name === "create" && call.args.relayFee === 0n && call.args.amount === approved) approved = -1n;
        else if (!(call?.name === "refund" && call.args.sender === self)) return false;
        payments++;
      } else if (targets.referrals && to === targets.referrals && referrals.parseTransaction({ data: body })?.name === "join") joins++;
      else return false;
    }
    return payments === 1 && devices <= 1 && joins <= 1 && (approved === null || approved === -1n);
  } catch {
    return false;
  }
}
