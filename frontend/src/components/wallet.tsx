"use client";
// The wallet's state, shared by every screen: the key, the chain connection, live numbers and gasless operations.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AbiCoder, Contract, Interface, ZeroAddress, type JsonRpcProvider, concat, type EventLog } from "ethers";
import { joinPurchases, mergeTransfers, saveTransfers, savedTransfers, type Transfer } from "@/lib/activity";
import {
  confirmPasskey, forgetPasskey, keepPasskey, makePasskey, openPasskey, savedPasskey, type Passkey, type Saved, type Unclear,
} from "@/lib/passkey";
import { deviceKey, type DeviceKey } from "@/lib/device";
import { hashDeviceRequest, hashPasskeyProof, keyId, recoveryKey, signKeyProof } from "@/lib/recovery";
import { deviceState, readSecurity, type DeviceState, type Security } from "@/lib/security";
import { forgetInviter, savedInviter } from "@/lib/invites";
import { LOG_RANGE, OVERLAP, RECENT_BLOCKS, scan } from "@/lib/payments";
import { PatientProvider } from "@/lib/provider";
import { LOCAL_CHAIN_ID, type ChainConfig, type Confirmation, type ContractKey, type FaucetRequest, type RelayRequest, type SponsorAnswer, type UserOp } from "@/lib/types";
import {
  BATCH_MODE, CALL_GAS, JOIN_CALL_GAS, MAX_FEE_LIMIT, NO_GAS_FEES, PAID_MODE, PRE_VERIFICATION_GAS, PRIORITY_FEE,
  decodePaymaster, hashFaucetRequest, hashUserOp, maxCharge, packPair,
} from "@/lib/userop";

export type Call = [target: string, value: bigint, data: string];

/** `referrals` is missing where invites are switched off. */
type Contracts = Record<ContractKey, Contract> & { referrals?: Contract };

export interface Quote {
  op: UserOp;
  /** The relayer pays the network, so this costs the sender nothing. */
  free: boolean;
  /** Likely network fee, in MRD wei. */
  estimate: bigint;
  /** MRD held while the operation runs. The fee can never be more than this. */
  hold: bigint;
  /** Set when this payment also records who invited the wallet. */
  invitedBy: string | null;
}

export interface Activity {
  id: string;
  label: string;
  /** The other person's address. Null for fees, links and test money. */
  who: string | null;
  amount: bigint;
  block: number;
}

interface Live {
  block: number;
  balance: bigint;
  supply: bigint;
  burned: bigint;
  activity: Activity[];
}

interface WalletState {
  /** "loading" until the first read, "none" without a wallet, "ready", or a sentence that says what is wrong. */
  status: "loading" | "none" | "ready" | { problem: string };
  address: string;
  /** False when the passkey stays on this one device. */
  synced: boolean;
  config: ChainConfig | null;
  contracts: Contracts | null;
  live: Live | null;
  refresh(): Promise<void>;
  quote(calls: Call[]): Promise<Quote>;
  /**
   * Signs and sends. `ms` is the time from the signature to the confirmed payment. The new balance follows a moment
   * later, unless `wait` is set.
   */
  send(quote: Quote, wait?: boolean): Promise<Confirmation & { ms: number }>;
  /** Asks the faucet for test MRD, signed with the wallet key. */
  claimTestMrd(): Promise<Confirmation & { ms: number }>;
  createWallet(): Promise<void>;
  /** Returns a question to pass back in when the person has to confirm once more. */
  openWallet(unclear?: Unclear): Promise<Unclear | null>;
  /** Forgets the wallet in this browser. The passkey stays on the device. */
  leaveWallet(): Promise<void>;
  /** The wallet's keys and recovery state. Null until the first read. */
  security: Security | null;
  /** This device's public key, and whether it may spend. Null until both are known. */
  device: { id: string; state: DeviceState } | null;
  /** Asks the wallet's other devices to approve this one. */
  requestDevice(): Promise<void>;
  /** A call from the wallet to itself, such as removing a passkey. */
  ownCall(name: string, args: unknown[]): Call;
  /** Makes a passkey on another device. It has no power over the wallet yet. */
  makeBackup(): Promise<Passkey>;
  /** Asks the new passkey to sign, and returns the call that adds it. */
  addBackup(backup: Passkey): Promise<Call>;
  /** The call that makes these words the wallet's recovery words. */
  useWords(words: string): Promise<Call>;
  /** Opens the wallet that this passkey now controls. */
  adopt(saved: Saved): Promise<void>;
}

const WalletContext = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const state = useContext(WalletContext);
  if (!state) throw new Error("useWallet needs WalletProvider");
  return state;
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response, data;
  // A stalled connection must end in a message, not in a button that spins for ever. Sending and the faucet wait for
  // the network, so they get longer than the server's own limit.
  const moves = path === "/api/relay" || path === "/api/faucet";
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), moves ? 130_000 : 30_000);
  try {
    response = await fetch(path, body === undefined ? { cache: "no-store", signal: stop.signal } : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: stop.signal,
    });
    data = await response.json().catch(() => ({}));
  } catch {
    // The request may have arrived, so never say that a payment failed.
    throw new Error(moves ? "No answer from the server. Check your balance before you try again." : "The wallet server is not responding.");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error(data.error ?? "Something went wrong. Try again.");
  return data as T;
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");

const NO_DEVICE = "This browser can't keep a key for this device. Leave private browsing, then try again.";
const NO_WALLET = "Create or open a wallet first.";
const storage = () => window.localStorage;

// Public servers allow about 25 requests a second for everyone on the same Wi-Fi. A look at the balance is two.
const POLL_MS = 1_000;
const SECURITY_MS = 15_000;
// Typical gas, used only for the estimate on the review screen.
const TYPICAL_GAS = { first: 560_000n, later: 260_000n };

/** `at` and `balance` belong to the last search. It runs again when the balance changes, or after a while. */
interface History { next: number; seen: Transfer[]; at: number; balance: bigint; running: boolean; older: boolean }
const newHistory = (seen: Transfer[]): History => ({ next: 0, seen, at: 0, balance: -1n, running: false, older: false });

interface Session {
  config: ChainConfig;
  provider: JsonRpcProvider;
  contracts: Contracts;
  /** Null until the person creates or opens a wallet. The address is then empty. */
  key: Passkey | null;
  address: string;
  /** This device's key for the wallet. Null if the browser refuses to keep one. */
  device: DeviceKey | null;
}

/** A backup or recovered passkey is listed under the wallet it joined. Any other passkey has its own wallet. */
async function addressFor(contracts: Session["contracts"], key: { x: string; y: string }): Promise<string> {
  const listed: string = await contracts.factory.walletOf(keyId(key));
  return listed === ZeroAddress ? contracts.factory.addressOf(key.x, key.y, 0) : listed;
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [security, setSecurity] = useState<Security | null>(null);
  const checkedAt = useRef(0);
  const sessionRef = useRef<Session | null>(null);
  const running = useRef<Promise<void> | null>(null);
  const lastBlock = useRef(-1);
  const history = useRef<History>(newHistory([]));
  const totals = useRef({ at: 0, supply: 0n });

  const open = useCallback(async (): Promise<Session> => {
    const config = await api<ChainConfig>("/api/config");
    const current = sessionRef.current;
    if (current && current.config.deployedAt === config.deployedAt) return current;
    const provider = new PatientProvider(config.rpcUrl, config.chainId, { staticNetwork: true, cacheTimeout: -1 });
    if ((await provider.getCode(config.contracts.token.address)) === "0x") {
      throw new Error("The contracts are not on this chain. Run the deploy script again.");
    }
    const contracts = Object.fromEntries(Object.entries(config.contracts)
      .map(([name, { address, abi }]) => [name, new Contract(address, abi, provider)])) as Session["contracts"];
    const key = savedPasskey();
    const address = key && (await addressFor(contracts, key));
    const device = address ? await deviceKey(address).catch(() => null) : null;
    if (savedPasskey()?.id !== key?.id) return open(); // the person changed wallets meanwhile
    const next: Session = { config, provider, contracts, key, address: address ?? "", device };
    sessionRef.current = next;
    lastBlock.current = -1;
    const saved = config.chainId === LOCAL_CHAIN_ID || !address ? [] : savedTransfers(storage, config.deployedAt, address);
    history.current = newHistory(saved);
    totals.current.at = 0;
    checkedAt.current = 0;
    setSecurity(null);
    setLive(null);
    setSession(next);
    return next;
  }, []);

  const refresh = useCallback((): Promise<void> => {
    running.current ??= (async () => {
      try {
        const { provider, contracts, address, config } = sessionRef.current ?? (await open());
        const { token } = contracts;
        if (!address) { // no wallet yet, so there is nothing more to read
          lastBlock.current = await provider.getBlockNumber();
          setProblem(null);
          return;
        }
        const count = Date.now() - totals.current.at > SECURITY_MS;
        const [block, balance, supply]: [number, bigint, bigint] = await Promise.all([
          provider.getBlockNumber(), token.balanceOf(address),
          count ? token.totalSupply() : totals.current.supply,
        ]);
        if (count) totals.current = { at: Date.now(), supply };
        if (block !== lastBlock.current) {
          // The history takes several searches, so show the balance now and add the history when it arrives.
          const numbers = { block, balance, supply, burned: 0n };
          const known = describe(history.current.seen, address, config);
          setLive((before) => ({ ...numbers, activity: before?.activity ?? known }));
          setProblem(null);
          if (Date.now() - checkedAt.current > SECURITY_MS) {
            setSecurity(await readSecurity(provider, contracts.account, address));
            checkedAt.current = Date.now();
          }
          lastBlock.current = block;
          const past = history.current;
          const show = (list: Transfer[]) => {
            if (history.current === past) setLive((now) => now && { ...now, activity: describe(list, address, config) });
          };
          if (!past.running && (past.balance !== balance || Date.now() - past.at > SECURITY_MS)) {
            Object.assign(past, { running: true, at: Date.now(), balance });
            // Not awaited: a first search takes a few seconds, and the balance must stay live meanwhile.
            void (config.chainId === LOCAL_CHAIN_ID
              ? transfers(token, address, config.startBlock, block)
              : recentTransfers(token, address, config, block, past, show))
              .then(show, () => { past.at = 0; })
              .finally(() => { past.running = false; });
          }
        }
        setProblem(null);
      } catch (error) {
        sessionRef.current = null; // start again: the chain may have been restarted or redeployed
        const offline = /could not|fetch|network|timeout/i.test(String((error as Error).message)) && !/deploy/i.test(String((error as Error).message));
        setProblem(offline ? "The network is not responding." : messageOf(error));
      } finally {
        running.current = null;
      }
    })();
    return running.current;
  }, [open]);

  useEffect(() => {
    void refresh();
    const tick = setInterval(() => { if (!document.hidden) void refresh(); }, POLL_MS);
    // A redeployment on the same node leaves the old contracts working, so check for a newer address file too.
    const recheck = setInterval(() => { if (!document.hidden && sessionRef.current) void open().catch(() => {}); }, 15_000);
    const onShow = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(tick);
      clearInterval(recheck);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [refresh, open]);

  const quote = useCallback(async (calls: Call[]): Promise<Quote> => {
    const s = sessionRef.current ?? (await open());
    const { provider, contracts, config, key, address } = s;
    if (!key) throw new Error(NO_WALLET);
    if (!s.device) throw new Error(NO_DEVICE);
    const devices = (contracts.account.attach(address) as Contract).deviceIds() as Promise<string[]>;
    devices.catch(() => {}); // expected before the first payment, when there is no account to ask
    const [code, nonce, latest] = await Promise.all([
      provider.getCode(address), contracts.entryPoint.getNonce(address, 0), provider.getBlock("latest"),
    ]);
    const first = code === "0x"; // the first operation also creates the account
    const base = latest?.baseFeePerGas ?? 0n;
    let maxFee = base * 2n + PRIORITY_FEE;
    if (maxFee < 10_000_000n) maxFee = 10_000_000n;
    if (maxFee > MAX_FEE_LIMIT) maxFee = MAX_FEE_LIMIT;
    const account = contracts.account.interface as Interface;
    const known = first ? [] : await devices;
    // The first payment also approves this device. From then on, the passkey alone is not enough.
    const approve: Call[] = known.length ? []
      : [[address, 0n, account.encodeFunctionData("approveDevice", [s.device.x, s.device.y])]];
    const inviter = savedInviter(storage, config.deployedAt);
    const { referrals } = contracts;
    const invitedBy = referrals && inviter && await referrals.canJoin(address, inviter).catch(() => false) ? inviter : null;
    const join: Call[] = referrals && invitedBy
      ? [[String(referrals.target), 0n, referrals.interface.encodeFunctionData("join", [invitedBy])]] : [];
    const batch = AbiCoder.defaultAbiCoder().encode(["tuple(address,uint256,bytes)[]"], [[...approve, ...join, ...calls]]);
    const op: UserOp = {
      sender: address,
      nonce: nonce.toString(),
      initCode: first
        ? concat([config.contracts.factory.address,
          contracts.factory.interface.encodeFunctionData("create", [key.x, key.y, 0])])
        : "0x",
      callData: account.encodeFunctionData("execute", [BATCH_MODE, batch]),
      accountGasLimits: packPair(first ? 900_000n : 500_000n, invitedBy ? JOIN_CALL_GAS : CALL_GAS),
      preVerificationGas: PRE_VERIFICATION_GAS.toString(),
      gasFees: packPair(PRIORITY_FEE, maxFee),
      paymasterAndData: "0x",
      signature: "0x",
    };
    const answer = await api<SponsorAnswer>("/api/sponsor", { op });
    if (answer.free) return { op: { ...op, gasFees: NO_GAS_FEES }, free: true, estimate: 0n, hold: 0n, invitedBy };
    op.paymasterAndData = answer.paymasterAndData;
    const terms = decodePaymaster(op.paymasterAndData);
    if (terms.paymaster !== config.contracts.paymaster.address || terms.mode !== PAID_MODE) {
      throw new Error("The fee terms do not match this app. Nothing was signed.");
    }
    const price = base + PRIORITY_FEE < maxFee ? base + PRIORITY_FEE : maxFee;
    const estimate = ((first ? TYPICAL_GAS.first : TYPICAL_GAS.later) * price * terms.rate) / 10n ** 18n;
    return { op, free: false, estimate, hold: maxCharge(op), invitedBy };
  }, [open]);

  /** Reads again until the wallet shows block `seen`, because public servers can be a moment behind. */
  const settle = useCallback(async (seen = 0) => {
    for (let left = 8; left > 0; left--) {
      await running.current;
      checkedAt.current = 0; // the operation may have changed the keys
      lastBlock.current = -1;
      await refresh();
      if (lastBlock.current >= seen) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }, [refresh]);

  const send = useCallback(async ({ op, invitedBy }: Quote, wait = false): Promise<Confirmation & { ms: number }> => {
    const s = sessionRef.current;
    if (!s?.key || !s.device || op.sender !== s.address) throw new Error("The wallet is not ready yet.");
    const hash = hashUserOp(op, s.config.contracts.entryPoint.address, s.config.chainId);
    const request: RelayRequest = { type: "operation", op: { ...op, signature: concat([keyId(s.key), await s.device.sign(hash), await s.key.sign(hash)]) } };
    const started = performance.now();
    try {
      const result = await api<Confirmation>("/api/relay", request), ms = performance.now() - started;
      if (invitedBy) forgetInviter(storage, s.config.deployedAt); // it is on chain now
      const settled = settle(result.block);
      if (wait) await settled;
      return { ...result, ms };
    } catch (error) {
      void settle();
      throw error;
    }
  }, [settle]);

  const claimTestMrd = useCallback(async (): Promise<Confirmation & { ms: number }> => {
    const s = sessionRef.current ?? (await open());
    const { address, key, config } = s;
    if (!key) throw new Error(NO_WALLET);
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = await key.sign(hashFaucetRequest(address, issuedAt, config.contracts.token.address, config.chainId));
    const request: FaucetRequest = { address, x: key.x, y: key.y, issuedAt, signature };
    const started = performance.now();
    const result = await api<Confirmation>("/api/faucet", request), ms = performance.now() - started;
    void settle(result.block);
    return { ...result, ms };
  }, [open, settle]);

  /** Starts again with whichever wallet is saved now. */
  const restart = useCallback(async () => {
    await running.current;
    sessionRef.current = null;
    setLive(null);
    await refresh();
  }, [refresh]);

  const createWallet = useCallback(async () => {
    keepPasskey(await makePasskey());
    await restart();
  }, [restart]);

  const openWallet = useCallback(async (unclear?: Unclear): Promise<Unclear | null> => {
    if (unclear) {
      await confirmPasskey(unclear);
    } else {
      const answer = await openPasskey(async (keys) => {
        const { contracts, provider } = sessionRef.current ?? (await open());
        const used = await Promise.all(keys.map(async (key) => {
          const address = await addressFor(contracts, key);
          const [code, balance] = await Promise.all([provider.getCode(address), contracts.token.balanceOf(address)]);
          return code !== "0x" || balance > 0n;
        }));
        return keys.filter((_, i) => used[i]);
      });
      if (!("sign" in answer)) return answer;
    }
    await restart();
    return null;
  }, [open, restart]);

  const leaveWallet = useCallback(async () => {
    forgetPasskey();
    await restart();
  }, [restart]);

  const adopt = useCallback(async (saved: Saved) => {
    keepPasskey(saved);
    await restart();
  }, [restart]);

  const ownCall = useCallback((name: string, args: unknown[]): Call => {
    const s = sessionRef.current;
    if (!s?.key) throw new Error(NO_WALLET);
    return [s.address, 0n, s.contracts.account.interface.encodeFunctionData(name, args)];
  }, []);

  const requestDevice = useCallback(async () => {
    const s = sessionRef.current;
    if (!s?.key) throw new Error(NO_WALLET);
    if (!s.device) throw new Error(NO_DEVICE);
    const { x: dx, y: dy } = s.device, wallet = s.address;
    const nonce: bigint = await (s.contracts.account.attach(wallet) as Contract).deviceNonce();
    const signature = await s.key.sign(hashDeviceRequest(wallet, s.config.chainId, s.device, nonce));
    const request: RelayRequest = { type: "device", device: { wallet, dx, dy, id: keyId(s.key), signature } };
    await api<Confirmation>("/api/relay", request);
    await settle();
  }, [settle]);

  const makeBackup = useCallback(() => makePasskey("Orchid backup", sessionRef.current?.key?.id), []);

  const addBackup = useCallback(async (backup: Passkey) => {
    const s = sessionRef.current;
    if (!s?.key) throw new Error(NO_WALLET);
    const proof = await backup.sign(hashPasskeyProof(s.address, s.config.chainId, backup));
    return ownCall("addKey", [backup.x, backup.y, proof]);
  }, [ownCall]);

  const useWords = useCallback(async (words: string) => {
    const s = sessionRef.current, key = recoveryKey(words);
    if (!s?.key || !key) throw new Error(NO_WALLET);
    return ownCall("setRecoveryKey", [key.address, await signKeyProof(key, s.address, s.config.chainId)]);
  }, [ownCall]);

  const value = useMemo<WalletState>(() => ({
    status: problem ? { problem } : session && !session.key ? "none" : live && session ? "ready" : "loading",
    address: session?.address ?? "",
    synced: session?.key?.synced ?? true,
    config: session?.config ?? null,
    contracts: session?.contracts ?? null,
    live, refresh, quote, send, claimTestMrd, createWallet, openWallet, leaveWallet, security, requestDevice, ownCall,
    device: security && session?.device ? { id: session.device.id, state: deviceState(security, session.device.id) } : null,
    makeBackup, addBackup, useWords, adopt,
  }), [problem, live, session, refresh, quote, send, claimTestMrd, createWallet, openWallet, leaveWallet, security,
    requestDevice, ownCall, makeBackup, addBackup, useWords, adopt]);

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

async function transfers(token: Contract, address: string, from: number, to: number): Promise<Transfer[]> {
  const found = await Promise.all([
    token.queryFilter(token.filters.Transfer(null, address), from, to),
    token.queryFilter(token.filters.Transfer(address, null), from, to),
  ]);
  return (found.flat() as EventLog[]).map((log) => ({
    tx: log.transactionHash, index: log.index, block: log.blockNumber,
    from: log.args.from, to: log.args.to, value: String(log.args.value),
  }));
}

/**
 * Adds the blocks since the last call. A failed search keeps what was found, and the next call continues. The first call
 * reads the last few minutes at once, and then looks further back in the background.
 */
async function recentTransfers(
  token: Contract, address: string, config: ChainConfig, block: number, history: History, show: (list: Transfer[]) => void,
): Promise<Transfer[]> {
  const add = (found: Transfer[]) => {
    if (!found.length) return;
    history.seen = mergeTransfers(history.seen, found);
    saveTransfers(storage, config.deployedAt, address, found);
  };
  const search = (start: number, end: number) => transfers(token, address, start, end);
  const latest = Math.max(config.startBlock, block - LOG_RANGE * 5 + 1);
  if (!history.older) {
    history.older = true;
    void scan(Math.max(config.startBlock, block - RECENT_BLOCKS + 1), latest - 1, search, (found) => {
      add(found);
      if (found.length) show(history.seen);
    }).catch(() => { history.older = false; });
  }
  try {
    const from = history.next ? Math.max(history.next - OVERLAP, block - RECENT_BLOCKS + 1) : latest;
    await scan(from, block, search, (found, to) => {
      add(found);
      history.next = Math.max(history.next, to + 1);
    }, 5);
  } catch (error) {
    console.warn("Could not read recent activity", error); // balances still work without it
    history.balance = -1n; // so the next look tries again
  }
  return history.seen;
}

/** Turns token transfers into readable lines, and groups each transaction's fee hold and refund into one. */
function describe(list: Transfer[], address: string, config: ChainConfig): Activity[] {
  const names: Record<string, [incoming: string, outgoing: string]> = {
    [config.accounts.faucet]: ["Free test money", "Returned test money"],
    [config.contracts.links.address]: ["From a link", "Sent via link"],
    [config.contracts.paymaster.address]: ["", "Network fee"],
    ...(config.contracts.referrals && { [config.contracts.referrals.address]: ["Invite rewards", "To invite rewards"] }),
  };
  const lines = new Map<string, Activity>();
  for (const { tx, block, from, to, value } of joinPurchases(mergeTransfers(list), address, config.contracts.paymaster.address)) {
    const out = from === address, other = out ? to : from;
    const label = names[other]?.[out ? 1 : 0] || (names[other] ? "Network fee" : `${out ? "To" : "From"} ${other.slice(0, 6)}…${other.slice(-4)}`);
    const id = `${tx}:${other}`;
    const line = lines.get(id) ?? { id, label, who: names[other] ? null : other, amount: 0n, block };
    line.amount += out ? -BigInt(value) : BigInt(value);
    lines.set(id, line);
  }
  return [...lines.values()].filter((l) => l.amount !== 0n).sort((a, b) => b.block - a.block);
}
