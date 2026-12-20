"use client";
// Warnings about changes to the wallet's keys, and the place to manage them.
import { useEffect, useState, type ReactNode } from "react";
import { when } from "@/lib/format";
import { savedPasskey, type Passkey } from "@/lib/passkey";
import { keyId, wordsFrom } from "@/lib/recovery";
import { Devices, LimitRow } from "./devices";
import { Review } from "./review";
import { Button, Problem, Sheet } from "./ui";
import { messageOf, useWallet, type Call, type Quote } from "./wallet";

interface Plan { title: string; note: string; confirm: string; quote: Quote }

const ASK_AGAIN = 3 * 24 * 60 * 60 * 1000;
const QUIZ = 3;

/** Prices a change to the wallet's own keys, then asks the person to approve it. */
export function useChange(onDone?: () => void) {
  const { quote, send } = useWallet();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function ask(title: string, note: string, confirm: string, call: () => Call | Promise<Call>) {
    setBusy(true);
    setError("");
    try {
      setPlan({ title, note, confirm, quote: await quote([await call()]) });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  const sheet = plan && (
    <Review title={plan.title} confirm={plan.confirm} quote={plan.quote} onClose={() => setPlan(null)}
      onConfirm={async () => {
        const result = await send(plan.quote, true);
        setPlan(null);
        onDone?.();
        return result;
      }}>
      <p className="py-2.5 text-soft">{plan.note}</p>
    </Review>
  );
  return { ask, busy, error, sheet };
}

/** Shown above everything else while someone could be taking over the wallet. */
export function SecurityAlerts() {
  const { live, security, device, ownCall } = useWallet();
  const { ask, busy, error, sheet } = useChange();
  // Only an approved device can act on these.
  if (!live || !security || device?.state === "waiting" || device?.state === "unknown") return null;
  const { recoveryAt, wordsChangeAt, keys } = security;
  const added = keys.filter((key) => key.activeAt > Date.now() / 1000);
  const remove = (id: string) =>
    ask("Remove this passkey", "It stops working for this wallet at once.", "Remove it", () => ownCall("removeKey", [id]));
  return (
    <>
      {recoveryAt > 0 && (
        <div role="alert" className="mb-6 rounded-xl border-2 border-bad p-4">
          <p className="font-semibold">Someone is taking over this wallet</p>
          <p className="mt-1 text-sm text-soft">
            They used your recovery words. On {when(recoveryAt)} they can replace every passkey. If this is not you, stop it now.
          </p>
          <Button className="mt-4" busy={busy} onClick={() => ask("Stop the takeover",
            "This also cancels your recovery words, because someone else has them. Set up new ones afterwards.",
            "Stop it", () => ownCall("cancelRecovery", []))}>Stop it</Button>
        </div>
      )}
      {wordsChangeAt > 0 && (
        <div role="alert" className="mb-6 rounded-xl border border-bad p-4">
          <p className="font-semibold">Your recovery words change on {when(wordsChangeAt)}</p>
          <p className="mt-1 text-sm text-soft">If you did not ask for this, keep the words you have now.</p>
          <Button kind="quiet" className="mt-4" busy={busy} onClick={() => ask("Keep your current words",
            "The new words will not take over.", "Keep them", () => ownCall("cancelRecoveryKeyChange", []))}>Keep my current words</Button>
        </div>
      )}
      {added.map((key) => (
        <div key={key.id} role="alert" className="mb-6 rounded-xl border border-bad p-4">
          <p className="font-semibold">A new passkey starts working on {when(key.activeAt)}</p>
          <p className="mt-1 text-sm text-soft">It will be able to spend your money. If you did not add it, remove it now.</p>
          <Button kind="quiet" className="mt-4" busy={busy} onClick={() => remove(key.id)}>Remove it</Button>
        </div>
      ))}
      {error && <div className="mb-6"><Problem>{error}</Problem></div>}
      {sheet}
    </>
  );
}

/** Asks people who hold money to set up recovery words, or shows `otherwise` when there is nothing to ask. */
export function ProtectCard({ otherwise = null }: { otherwise?: ReactNode }) {
  const { address, live, security, device } = useWallet();
  const [later, setLater] = useState(true);
  const [setup, setSetup] = useState(false);
  const slot = `meridian-ask:${address}`;
  useEffect(() => {
    try {
      setLater(Date.now() - Number(localStorage.getItem(slot) ?? 0) < ASK_AGAIN);
    } catch {
      setLater(false);
    }
  }, [slot]);
  if (!live || !security || device?.state === "waiting" || device?.state === "unknown") return null;
  if (security.hasWords || security.recoveryAt || live.balance === 0n || later) return otherwise;
  return (
    <>
      <div className="mb-6 rounded-xl border border-line bg-card p-4">
        <p className="font-semibold">Protect this wallet</p>
        <p className="mt-1 text-sm text-soft">If you lose the sign-in for this wallet, your money is gone. Twelve recovery words, written on paper, can bring it back.</p>
        <Button className="mt-4" onClick={() => setSetup(true)}>Set up recovery words</Button>
        <Button kind="quiet" className="mt-3" onClick={() => {
          try { localStorage.setItem(slot, String(Date.now())); } catch { /* it asks again next time */ }
          setLater(true);
        }}>Later</Button>
      </div>
      {setup && <WordsSheet onClose={() => setSetup(false)} />}
    </>
  );
}

/** Shows the words once, checks that they were written down, then puts their public address on chain. */
function WordsSheet({ onClose }: { onClose(): void }) {
  const { security, useWords: callFor } = useWallet();
  const { ask, busy, error, sheet } = useChange(onClose);
  const [words] = useState(() => wordsFrom(crypto.getRandomValues(new Uint8Array(16))).split(" "));
  const [asked] = useState(() => {
    const places = words.map((_, i) => i), picked: number[] = [];
    const random = crypto.getRandomValues(new Uint32Array(QUIZ));
    for (const value of random) picked.push(places.splice(value % places.length, 1)[0]);
    return picked.sort((a, b) => a - b);
  });
  const [step, setStep] = useState<"why" | "show" | "check">("why");
  const [covered, setCovered] = useState(false);
  const [typed, setTyped] = useState<string[]>(asked.map(() => ""));
  const [wrong, setWrong] = useState(false);
  useEffect(() => { // keeps the words out of the app switcher
    const cover = () => { if (document.hidden) setCovered(true); };
    document.addEventListener("visibilitychange", cover);
    return () => document.removeEventListener("visibilitychange", cover);
  }, []);

  function check() {
    const right = asked.every((place, i) => typed[i].trim().toLowerCase() === words[place]);
    setWrong(!right);
    if (right) {
      void ask("Turn on recovery words", security?.hasWords
        ? "The new words take over in three days. Until then, the old ones still work."
        : "From now on, these words can replace a lost passkey after a three-day wait.",
      "Approve", () => callFor(words.join(" ")));
    }
  }

  return (
    <>
      <Sheet title={{ why: "Recovery words", show: "Write these down", check: "Check your copy" }[step]} locked={busy} onClose={onClose}>
        {step === "why" && (
          <>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-soft">
              <li>You get 12 words. Write them on paper and keep them somewhere safe.</li>
              <li>They can&apos;t spend your money. They can only replace a lost passkey, after three days.</li>
              <li>Anyone who finds them can start that. You can stop it from this wallet during the wait.</li>
              <li>Nobody from Orchid will ever ask for them. Anyone who does is a thief.</li>
            </ul>
            <Button className="mt-6" onClick={() => setStep("show")}>Show my words</Button>
          </>
        )}
        {step === "show" && (
          <>
            <p className="mt-2 text-soft">Use paper. Don&apos;t take a screenshot, and don&apos;t save them in notes or email.</p>
            {covered ? <Button kind="quiet" className="mt-4" onClick={() => setCovered(false)}>Show them again</Button> : (
              <ol className="mt-4 grid grid-cols-2 gap-x-6 rounded-xl border border-line p-4 font-medium select-none">
                {words.map((word, i) => <li key={i} className="py-1"><span className="mr-2 inline-block w-6 text-right text-soft tabular-nums">{i + 1}</span>{word}</li>)}
              </ol>
            )}
            <Button className="mt-5" onClick={() => setStep("check")}>I wrote them down</Button>
          </>
        )}
        {step === "check" && (
          <form onSubmit={(e) => { e.preventDefault(); check(); }}>
            <p className="mt-2 text-soft">Type these three words from your paper.</p>
            {asked.map((place, i) => (
              <label key={place} className="mt-4 block text-sm font-medium">
                Word {place + 1}
                <input value={typed[i]} onChange={(e) => setTyped(typed.map((t, at) => (at === i ? e.target.value : t)))}
                  autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
                  className="mt-1.5 min-h-13 w-full rounded-xl border border-line bg-card px-4 text-base outline-none focus:border-blue-text" />
              </label>
            ))}
            {wrong && <Problem>That does not match. Check your paper, or go back and look again.</Problem>}
            {error && <Problem>{error}</Problem>}
            <Button type="submit" className="mt-5" busy={busy}>{busy ? "Checking the fee…" : "Continue"}</Button>
            <Button kind="quiet" className="mt-3" disabled={busy} onClick={() => setStep("show")}>Show the words again</Button>
          </form>
        )}
      </Sheet>
      {sheet}
    </>
  );
}

function BackupSheet({ onClose }: { onClose(): void }) {
  const { makeBackup, addBackup } = useWallet();
  const { ask, busy, error, sheet } = useChange(onClose);
  const [backup, setBackup] = useState<Passkey | null>(null);
  const [making, setMaking] = useState(false);
  const [problem, setProblem] = useState("");
  async function make() {
    setMaking(true);
    setProblem("");
    try {
      setBackup(await makeBackup());
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setMaking(false);
    }
  }
  return (
    <>
      <Sheet title={backup ? "Check the new passkey" : "Add a backup passkey"} locked={busy || making} onClose={onClose}>
        <p className="mt-2 text-soft">
          {backup ? "Use the new passkey once, to prove that it works."
            : "Pick another phone, a security key or a different password manager when your browser asks. A backup in the same place would be lost with the first one."}
        </p>
        {!backup && <p className="mt-3 text-soft">For safety, it starts to work after one day. It can then spend everything in this wallet.</p>}
        {backup
          ? <Button className="mt-5" busy={busy} onClick={() => ask("Add the backup passkey",
            "It starts to work in one day. You can remove it at any time.", "Approve", () => addBackup(backup))}>
            {busy ? "Waiting for you…" : "Use it now"}</Button>
          : <Button className="mt-5" busy={making} onClick={make}>{making ? "Waiting for you…" : "Create it"}</Button>}
        {(error || problem) && <Problem>{error || problem}</Problem>}
      </Sheet>
      {sheet}
    </>
  );
}

export const LINK = "press -ml-1 min-h-11 px-1 text-sm font-semibold text-blue-text disabled:text-soft";

export function Security() {
  const { live, security, synced, device, leaveWallet, ownCall } = useWallet();
  const { ask, error, sheet } = useChange();
  const [open, setOpen] = useState<"words" | "backup" | null>(null);
  if (!live || !security) return null;
  const blocked = device?.state === "waiting" || device?.state === "unknown";
  const empty = live.balance === 0n; // changes are paid for in dollars
  const mine = savedPasskey(), own = mine && keyId(mine);
  const removed = security.onChain && !security.keys.some((key) => key.id === own);
  const others = security.keys.filter((key) => key.id !== own);
  return (
    <section className="mt-10">
      <h2 className="font-semibold">Security</h2>
      {removed && <Problem>This passkey no longer controls this wallet. It was removed or replaced.</Problem>}
      <ul className="mt-2 divide-y divide-line">
        <li className="py-3">
          <p className="font-medium">This passkey</p>
          <p className="text-sm text-soft">{synced ? "Kept by your phone or password manager" : "Kept on this device only"}</p>
        </li>
        {others.map((key) => (
          <li key={key.id} className="flex items-center justify-between gap-4 py-3">
            <div>
              <p className="font-medium">Passkey {key.id.slice(2, 6)}</p>
              <p className="text-sm text-soft">{key.activeAt > Date.now() / 1000 ? `Starts working ${when(key.activeAt)}` : "Can spend from this wallet"}</p>
            </div>
            <button type="button" className={LINK} disabled={blocked} onClick={() => ask("Remove this passkey",
              "It stops working for this wallet at once.", "Remove it", () => ownCall("removeKey", [key.id]))}>Remove</button>
          </li>
        ))}
        <li className="py-3">
          <p className="font-medium">Recovery words</p>
          <p className="text-sm text-soft">{security.hasWords ? "On. They can replace a lost passkey." : "Off. If you lose your passkeys, your money is lost."}</p>
        </li>
      </ul>
      <LimitRow />
      <Devices />
      <div className="mt-2 flex flex-col items-start">
        <button type="button" className={LINK} disabled={empty || blocked} onClick={() => setOpen("words")}>{security.hasWords ? "Replace recovery words" : "Set up recovery words"}</button>
        {security.keys.length < 5 && <button type="button" className={LINK} disabled={empty || blocked} onClick={() => setOpen("backup")}>Add a backup passkey</button>}
        <button type="button" className={LINK} onClick={() => void leaveWallet()}>Use a different wallet</button>
      </div>
      {empty && <p className="mt-1 text-sm text-soft">You need a little money first, to pay the network fee.</p>}
      <p className="mt-2 text-sm text-soft">Face ID can&apos;t see you? Choose your passcode when your phone offers it. The payment still works.</p>
      {error && <Problem>{error}</Problem>}
      {open === "words" && <WordsSheet onClose={() => setOpen(null)} />}
      {open === "backup" && <BackupSheet onClose={() => setOpen(null)} />}
      {sheet}
    </section>
  );
}
