"use client";
import { parts } from "@/lib/format";
import { useWallet } from "./wallet";

/** The balance, or what Orchid is for someone without a wallet. `brief` is for pages that have their own message. */
export function Balance({ brief = false }: { brief?: boolean }) {
  const { status, live } = useWallet();
  const [whole, decimals] = parts(live?.balance ?? 0n);
  if (status === "none" && brief) {
    return <p className="pt-6 text-white/90">Orchid is a test payment app. The money in it is play money.</p>;
  }
  if (status === "none") {
    return (
      <div className="pt-8">
        <h1 className="text-4xl font-semibold text-balance">Send money to anyone with a link</h1>
        <p className="mt-3 text-white/90 text-pretty">
          They tap it and the money is theirs. No app to install, no email, no password. Sending to a friend is free, up to 10 payments a day.
        </p>
        <p className="mt-2 text-sm text-white/85">This is a test version. The money is play money, so try anything.</p>
      </div>
    );
  }
  return (
    <div className="pt-8">
      <p className="text-sm text-white/80">Your balance</p>
      <p className={`mt-1 flex flex-wrap items-baseline font-semibold tabular-nums ${whole.length > 9 ? "text-4xl" : whole.length > 6 ? "text-5xl" : "text-6xl"}`} aria-live="polite">
        {live ? <><span className="mr-1 text-[0.6em]">$</span>{whole}<span className="text-[0.5em]">.{decimals}</span></> : <span aria-label="Loading">–</span>}
      </p>
      <p className="mt-2 text-sm text-white/80">{live || typeof status === "object" ? "Play money, for testing" : "Opening your wallet…"}</p>
    </div>
  );
}
