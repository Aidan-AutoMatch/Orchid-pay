"use client";
// For someone who lost every passkey. The words start a three-day wait, and then a new passkey takes over the wallet.
import { useCallback, useEffect, useState } from "react";
import { ZeroAddress, type Contract } from "ethers";
import { when } from "@/lib/format";
import { deviceKey } from "@/lib/device";
import { makePasskey, type Passkey, type Saved } from "@/lib/passkey";
import { hashPasskeyProof, recoveryId, recoveryKey, signRecovery } from "@/lib/recovery";
import type { Confirmation, RelayRequest } from "@/lib/types";
import { Button, Problem } from "./ui";
import { api, messageOf, useWallet } from "./wallet";

const SLOT = "meridian-recovery";
/** Public details only: the wallet, and the passkey that is waiting. Never the words. */
interface Waiting { wallet: string; passkey: Saved | null }

export function savedRecovery(): Waiting | null {
  try {
    return JSON.parse(localStorage.getItem(SLOT) ?? "null");
  } catch {
    return null;
  }
}

function save(waiting: Waiting | null): void {
  try {
    if (waiting) localStorage.setItem(SLOT, JSON.stringify(waiting));
    else localStorage.removeItem(SLOT);
  } catch { /* the words find the wallet again */ }
}

export function Recover({ onBack }: { onBack(): void }) {
  const { contracts, config, adopt } = useWallet();
  const [words, setWords] = useState("");
  const [wallet, setWallet] = useState("");
  const [fresh, setFresh] = useState<Passkey | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [readyAt, setReadyAt] = useState<number | null>(null);
  const [now, setNow] = useState(0); // kept in state, so the button appears when the wait ends
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => setWaiting(savedRecovery()), []);

  const accountAt = useCallback((address: string) => contracts!.account.attach(address) as Contract, [contracts]);

  useEffect(() => {
    if (!waiting || !contracts) return;
    let stopped = false;
    const look = () => {
      setNow(Date.now() / 1000);
      accountAt(waiting.wallet).recoveryReadyAt().then((at: bigint) => { if (!stopped) setReadyAt(Number(at)); }, () => {});
    };
    look();
    const timer = setInterval(look, 15_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [waiting, contracts, accountAt]);

  async function run(step: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await step();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const find = () => run(async () => {
    const key = recoveryKey(words);
    if (!key) throw new Error("Check the 12 words. At least one is misspelled, missing or in the wrong place.");
    if (!contracts) throw new Error("The network is not responding.");
    const address: string = await contracts.factory.walletOf(recoveryId(key.address));
    if (address === ZeroAddress || (await accountAt(address).recoveryKey()) !== key.address) {
      throw new Error("No wallet uses these words now.");
    }
    if ((await accountAt(address).recoveryReadyAt()) > 0n) {
      setWords("");
      const before = savedRecovery();
      setWaiting(before?.wallet === address ? before : { wallet: address, passkey: null });
    } else {
      setWallet(address);
    }
  });

  const create = () => run(async () => setFresh(await makePasskey("Orchid recovered")));

  const start = () => run(async () => {
    const key = recoveryKey(words);
    if (!key || !fresh || !config) throw new Error("Start again with your 12 words.");
    const proof = await fresh.sign(hashPasskeyProof(wallet, config.chainId, fresh));
    const device = await deviceKey(wallet); // the new owner's only approved device when the wait ends
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const signature = await signRecovery(key, wallet, config.chainId, fresh, device, await accountAt(wallet).recoveryNonce(), deadline);
    const { x, y, id, synced } = fresh;
    const request: RelayRequest = { type: "recover", recovery: { wallet, x, y, dx: device.x, dy: device.y, proof, deadline, signature } };
    await api<Confirmation>("/api/relay", request);
    const next = { wallet, passkey: { x, y, id, synced } };
    save(next);
    setWords("");
    setWaiting(next);
  });

  const finish = () => run(async () => {
    const request: RelayRequest = { type: "finish", wallet: waiting!.wallet };
    await api<Confirmation>("/api/relay", request);
    save(null);
    if (waiting!.passkey) await adopt(waiting!.passkey);
    else onBack(); // started in another browser, so the new passkey is opened by hand
  });

  function leave() {
    save(null);
    setWords("");
    onBack();
  }

  if (waiting) {
    const ready = readyAt !== null && readyAt > 0 && readyAt <= now;
    return (
      <div>
        <h2 className="text-xl font-semibold">{readyAt === 0 ? "This recovery has ended" : "Your recovery is running"}</h2>
        <p className="mt-2 text-soft">
          {readyAt === null ? "Checking…" : readyAt === 0
            ? "It was stopped from a device that still has a passkey, or it has already finished. If it finished, go back and open your wallet."
            : ready ? "The wait is over. Finish now to open your wallet with your new passkey."
              : `You can finish it after ${when(readyAt)}. Come back to this page, on this same device, then. The wait gives the owner time to stop a thief.`}
        </p>
        {ready && <Button className="mt-5" busy={busy} onClick={finish}>{busy ? "Finishing…" : "Finish recovery"}</Button>}
        {readyAt === 0
          ? <Button kind="quiet" className="mt-3" onClick={leave}>Back</Button>
          : <Button kind="quiet" className="mt-3" disabled={busy} onClick={onBack}>Use a different wallet</Button>}
        {error && <Problem>{error}</Problem>}
      </div>
    );
  }
  if (wallet) {
    return (
      <div>
        <h2 className="text-xl font-semibold">{fresh ? "Confirm the new passkey" : "We found your wallet"}</h2>
        <p className="mt-2 text-soft">
          {fresh ? "Use it once, to prove that it works. Then the three-day wait starts."
            : "Create a new passkey for it. In three days it replaces all the old ones, and this becomes the only approved device."}
        </p>
        <Button className="mt-5" busy={busy} onClick={fresh ? start : create}>
          {busy ? "Waiting for you…" : fresh ? "Confirm and start" : "Create a new passkey"}
        </Button>
        <Button kind="quiet" className="mt-3" disabled={busy} onClick={leave}>Cancel</Button>
        {error && <Problem>{error}</Problem>}
      </div>
    );
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void find(); }}>
      <h2 className="text-xl font-semibold">Recover your wallet</h2>
      <p className="mt-2 text-soft">Type your 12 recovery words, with spaces between them.</p>
      <label htmlFor="words" className="sr-only">Recovery words</label>
      <textarea id="words" rows={4} value={words} onChange={(e) => setWords(e.target.value)} autoComplete="off" autoCorrect="off"
        autoCapitalize="none" spellCheck={false}
        className="mt-4 w-full rounded-xl border border-line bg-card p-4 text-base outline-none focus:border-blue-text" />
      <p className="mt-2 text-sm text-soft">
        This is the only place to type them. They never leave this device. Nobody from Orchid will ever ask you for them.
      </p>
      <Button type="submit" className="mt-5" busy={busy} disabled={!words.trim()}>{busy ? "Looking…" : "Find my wallet"}</Button>
      <Button kind="quiet" className="mt-3" disabled={busy} onClick={leave}>Back</Button>
      {error && <Problem>{error}</Problem>}
    </form>
  );
}
