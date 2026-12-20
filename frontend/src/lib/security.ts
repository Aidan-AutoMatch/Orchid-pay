// Reads who controls a wallet, its daily limit, and anything that is waiting to happen to it.
import { ZeroAddress, type Contract, type JsonRpcProvider } from "ethers";
import type { PublicPoint } from "./passkey-data";

interface Key { id: string; activeAt: number }

export interface Security {
  /** Passkeys by on-chain id, with the Unix time each starts to work. Empty before the wallet's first payment. */
  keys: Key[];
  devices: (Key & PublicPoint)[];
  hasWords: boolean;
  /** When new recovery words take over, or 0. */
  wordsChangeAt: number;
  /** When a running recovery can finish, or 0. */
  recoveryAt: number;
  /** MRD wei a day, or 0 for no limit. */
  limit: bigint;
  /** A higher limit that is waiting (0 turns it off), and when it starts. The time is 0 if there is none. */
  nextLimit: bigint;
  nextLimitAt: number;
  spent: bigint;
  resetsAt: number;
  payments: { id: bigint; to: string; amount: bigint; readyAt: number }[];
  onChain: boolean;
}

const EMPTY: Security = {
  keys: [], devices: [], hasWords: false, wordsChangeAt: 0, recoveryAt: 0, limit: 0n, nextLimit: 0n, nextLimitAt: 0,
  spent: 0n, resetsAt: 0, payments: [], onChain: false,
};

export async function readSecurity(provider: JsonRpcProvider, template: Contract, address: string): Promise<Security> {
  if ((await provider.getCode(address)) === "0x") return EMPTY;
  const account = template.attach(address) as Contract;
  const [keyIds, deviceIds, words, [, changeAt], recoveryAt, limit, [nextLimit, nextLimitAt], [spent, resetsAt], payments] =
    await Promise.all([
      account.keyIds(), account.deviceIds(), account.recoveryKey(), account.nextRecoveryKey(), account.recoveryReadyAt(),
      account.dailyLimit(), account.nextDailyLimit(), account.spentToday(), account.payments(),
    ]);
  const [keys, devices] = await Promise.all([
    Promise.all([...keyIds].map(async (id: string) => ({ id, activeAt: Number((await account.keyOf(id)).activeAt) }))),
    Promise.all([...deviceIds].map(async (id: string) => {
      const [x, y, activeAt] = await account.deviceOf(id);
      return { id, x, y, activeAt: Number(activeAt) };
    })),
  ]);
  return {
    keys, devices, hasWords: words !== ZeroAddress, wordsChangeAt: Number(changeAt), recoveryAt: Number(recoveryAt),
    limit, nextLimit, nextLimitAt: Number(nextLimitAt), spent, resetsAt: Number(resetsAt), onChain: true,
    payments: [...payments].map((p) => ({ id: p.id, to: p.to, amount: p.amount, readyAt: Number(p.readyAt) })),
  };
}

/** "first" means the next payment approves this device by itself. */
export type DeviceState = "first" | "approved" | "waiting" | "unknown";

export function deviceState(security: Security, id: string): DeviceState {
  if (security.devices.length === 0) return "first";
  const device = security.devices.find((d) => d.id === id);
  return !device ? "unknown" : device.activeAt > Date.now() / 1000 ? "waiting" : "approved";
}

/** MRD that can still be sent today, or null without a limit. */
export function leftToday({ limit, spent, resetsAt }: Security): bigint | null {
  if (limit === 0n) return null;
  const used = resetsAt > Date.now() / 1000 ? spent : 0n;
  return limit > used ? limit - used : 0n;
}
