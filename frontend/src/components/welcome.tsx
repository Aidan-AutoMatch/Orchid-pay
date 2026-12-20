"use client";
import { useEffect, useState } from "react";
import { isApplePhone, isInstalled } from "@/lib/install";
import { passkeysWork, type Unclear } from "@/lib/passkey";
import { InstallCard } from "./install";
import { Recover, savedRecovery } from "./recover";
import { Button, Problem } from "./ui";
import { messageOf, useWallet } from "./wallet";

/** On an iPhone, the icon and Safari keep separate wallets, so people who want the icon save a step by adding it first. */
function HomeScreenFirst() {
  const [show, setShow] = useState(false);
  useEffect(() => setShow(isApplePhone(navigator.userAgent, navigator.maxTouchPoints) && !isInstalled()), []);
  if (!show) return null;
  return (
    <details className="mt-1 text-sm">
      <summary className="-ml-1 flex min-h-11 cursor-pointer items-center px-1 font-semibold text-blue-text">Want it on your Home Screen? Do that first</summary>
      <InstallCard className="mt-2" always />
    </details>
  );
}

const STEPS: readonly (readonly [title: string, text: string])[] = [
  ["Create a wallet.", "One tap, and it's ready."],
  ["Choose an amount.", "Say $20. Send the link by text, email or QR code."],
  ["They tap it.", "A free wallet takes a few seconds to set up, then the money is waiting."],
];

/** What the link does, in the order it happens. Shown to people who have no wallet yet. */
function HowItWorks() {
  return (
    <section aria-labelledby="how" className="mt-8 border-t border-line pt-6">
      <h2 id="how" className="text-lg font-semibold">How it works</h2>
      <ol className="mt-3 space-y-4">
        {STEPS.map(([title, text], i) => (
          <li key={title} className="flex gap-3">
            <span aria-hidden className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-blue text-sm font-semibold text-white">{i + 1}</span>
            <p className="text-pretty"><span className="font-semibold">{title}</span> <span className="text-soft">{text}</span></p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Shown until this browser has a wallet. Each tap asks the phone for Face ID or whatever it uses. */
export function Welcome() {
  const { createWallet, openWallet } = useWallet();
  const [busy, setBusy] = useState<"create" | "open" | null>(null);
  const [error, setError] = useState("");
  const [unclear, setUnclear] = useState<Unclear | null>(null);
  const [works, setWorks] = useState(true);
  const [recovering, setRecovering] = useState(false);
  useEffect(() => {
    setWorks(passkeysWork());
    setRecovering(savedRecovery() !== null);
  }, []);

  async function run(what: "create" | "open") {
    setBusy(what);
    setError("");
    try {
      if (what === "create") await createWallet();
      else setUnclear(await openWallet(unclear ?? undefined));
    } catch (e) {
      setError(messageOf(e));
      if (what === "open") setUnclear(null);
    } finally {
      setBusy(null);
    }
  }

  if (!works) {
    return (
      <div className="rounded-xl border border-line bg-card p-4">
        <p className="font-semibold">Open this page in Safari or Chrome</p>
        <p className="mt-1 text-sm text-soft">This browser can&apos;t use Face ID for websites. Copy the address from the menu and open it there.</p>
      </div>
    );
  }
  if (recovering) return <Recover onBack={() => setRecovering(false)} />;
  if (unclear) {
    return (
      <div>
        <h2 className="text-xl font-semibold">Confirm once more</h2>
        <p className="mt-2 text-soft">This wallet is still empty, so we need a second check to find the right one.</p>
        <Button className="mt-5" busy={busy === "open"} onClick={() => run("open")}>{busy ? "Opening…" : "Confirm"}</Button>
        <Button kind="quiet" className="mt-3" disabled={!!busy} onClick={() => setUnclear(null)}>Back</Button>
        {error && <Problem>{error}</Problem>}
      </div>
    );
  }
  return (
    <div>
      <Button busy={busy === "create"} disabled={!!busy} onClick={() => run("create")}>{busy === "create" ? "Creating…" : "Create a wallet"}</Button>
      <Button kind="quiet" className="mt-3" busy={busy === "open"} disabled={!!busy} onClick={() => run("open")}>
        {busy === "open" ? "Opening…" : "I already have a wallet"}
      </Button>
      {error && <Problem>{error}</Problem>}
      <p className="mt-4 text-sm text-soft">
        Your phone asks for Face ID, your fingerprint or your screen lock. No name, email or password.
      </p>
      <p className="mt-2 text-sm text-soft">Opened this from an email or chat app? Open it in Chrome or Safari first, so your wallet stays in one place.</p>
      <button type="button" disabled={!!busy} onClick={() => setRecovering(true)}
        className="press -ml-1 mt-3 min-h-11 px-1 text-sm font-semibold text-blue-text">
        Lost your wallet? Use your recovery words
      </button>
      <HomeScreenFirst />
      <HowItWorks />
    </div>
  );
}
