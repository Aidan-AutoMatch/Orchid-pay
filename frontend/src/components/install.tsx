"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { install, installPrompt, isApplePhone, isInstalled, onInstallChange } from "@/lib/install";
import { Button } from "./ui";
import { useWallet } from "./wallet";

const SLOT = "meridian-install-later";
const ASK_AGAIN = 14 * 86_400_000;

/** Registers the worker that shows a clear page when the phone is offline. */
export function OfflinePage() {
  useEffect(() => {
    // Not in development, where it would only get in the way of changes to the code.
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch((error) => console.warn("The offline page is not available", error));
  }, []);
  return null;
}

function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" className="inline size-5 align-text-bottom" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 15V3M8 6.5L12 3l4 3.5M7 10H5.5v10.5h13V10H17" />
    </svg>
  );
}

/** Offers to put the app on the Home Screen. Hidden inside the installed app and where it cannot be installed. */
export function InstallCard({ className = "", invited = false, always = false }: { className?: string; invited?: boolean; always?: boolean }) {
  const { status } = useWallet();
  const prompt = useSyncExternalStore(onInstallChange, installPrompt, () => null);
  const [apple, setApple] = useState(false);
  const [hidden, setHidden] = useState(true);
  useEffect(() => {
    setApple(isApplePhone(navigator.userAgent, navigator.maxTouchPoints));
    let later = 0;
    try {
      later = Number(localStorage.getItem(SLOT) ?? 0);
    } catch { /* storage is blocked, so it asks on every visit */ }
    setHidden(isInstalled() || (!always && Date.now() - later < ASK_AGAIN));
  }, [always]);
  if (hidden || (!prompt && !apple)) return null;

  const hide = () => {
    try { localStorage.setItem(SLOT, String(Date.now())); } catch { /* it asks again next time */ }
    setHidden(true);
  };
  return (
    <section className={`rounded-xl border border-line bg-card p-4 ${className}`}>
      <h2 className="font-semibold">{apple ? "Put Orchid on your Home Screen" : "Install Orchid"}</h2>
      {apple ? (
        <>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm">
            <li>Tap Share <ShareIcon />. If you don&apos;t see it, tap the ••• button first.</li>
            <li>Tap Add to Home Screen, then Add.</li>
            <li>Open Orchid from its new icon.</li>
          </ol>
          {/* On an iPhone the icon has its own storage, so it counts as another device. */}
          <p className="mt-2 text-sm text-soft">
            {status === "none"
              ? invited ? "Do this first. Then open your invite link again with Scan to pay, or your friend gets no credit."
                : "Do this before you create a wallet. Then everything is in one place."
              : "The icon counts as a new device. Open your wallet there, then approve it here. Until then, don't remove an older Orchid icon."}
          </p>
        </>
      ) : (
        <>
          <p className="mt-1 text-sm text-soft">It opens from its own icon and fills the whole screen.</p>
          <Button className="mt-4" onClick={() => void install()}>Install</Button>
        </>
      )}
      {!always && <Button kind="quiet" className="mt-3" onClick={hide}>Not now</Button>}
    </section>
  );
}
