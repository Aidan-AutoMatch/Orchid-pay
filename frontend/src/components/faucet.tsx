"use client";
import { useEffect, useState } from "react";
import { Button, Confirmed, FREE, Problem, SlowHint, type Done } from "./ui";
import { messageOf, useWallet } from "./wallet";

const FAUCET = 1000n * 10n ** 18n;

/**
 * Offers play money to a wallet that holds at least `from` and less than `below`. The server refuses a wallet with 1,000
 * or more. `quiet` is for people who already have some: a plain button, so it does not compete with the next step.
 */
export function Faucet({ from = 0n, below = FAUCET, quiet = false }: { from?: bigint; below?: bigint; quiet?: boolean }) {
  const { live, claimTestMrd } = useWallet();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(null), 6000); // old news once the user starts sending
    return () => clearTimeout(timer);
  }, [done]);
  async function claim() {
    setBusy(true);
    setError("");
    try {
      const result = await claimTestMrd();
      setDone({ ...result, title: "$1,000 in play money added" });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  if (!live) return null;
  const canClaim = live.balance >= from && live.balance < below;
  if (!canClaim && !done) return null;
  return (
    <div className={`space-y-3 ${quiet ? "mt-3" : "mb-6"}`}>
      {canClaim && quiet && <Button kind="quiet" busy={busy} onClick={claim}>{busy ? "Adding play money…" : "Get $1,000 play money"}</Button>}
      {canClaim && !quiet && (
        <div className="rounded-xl border border-line bg-card p-4">
          <h2 className="text-lg font-semibold">{live.balance === 0n ? "Start with free test money" : "Get more test money"}</h2>
          <p className="mt-1 text-soft">It has no real value. It&apos;s only for trying the app.</p>
          <p className="mt-2 text-sm font-medium">Fee: {FREE}</p>
          <Button className="mt-4" busy={busy} onClick={claim}>{busy ? "Adding play money…" : "Get $1,000 play money"}</Button>
        </div>
      )}
      {done && <Confirmed done={done} />}
      {error && <Problem>{error}</Problem>}
      <SlowHint busy={busy} />
    </div>
  );
}
