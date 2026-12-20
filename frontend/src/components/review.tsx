"use client";
import { useState, type ReactNode } from "react";
import { mrd, short, usd } from "@/lib/format";
import type { Confirmation } from "@/lib/types";
import { Button, FREE, Problem, Row, Sheet, SlowHint } from "./ui";
import { messageOf, type Quote } from "./wallet";

/** Last look before signing. It always shows the fee: free between people, or the network fee that the user pays in MRD. */
export function Review({ title, confirm, quote, children, onConfirm, onClose }: {
  title: string; confirm: string; quote: Quote; children: ReactNode;
  onConfirm(): Promise<Confirmation>; onClose(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    setBusy(true);
    setError("");
    try {
      await onConfirm();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }
  return (
    <Sheet title={title} locked={busy} onClose={onClose}>
      <dl className="mt-3 divide-y divide-line">
        {children}
        {quote.free ? <Row label="Fee">{FREE}</Row> : (
          <Row label="Network fee">
            about {usd(quote.estimate)}
            <span className="block text-sm font-normal text-soft">you pay this, never more than {usd(quote.hold)}</span>
          </Row>
        )}
        {quote.invitedBy && <Row label="Invited by">{short(quote.invitedBy)}<span className="block text-sm font-normal text-soft">recorded with this payment</span></Row>}
      </dl>
      {error && <Problem>{error}</Problem>}
      <SlowHint busy={busy} />
      <div className="mt-5 grid grid-cols-2 gap-3">
        <Button kind="quiet" onClick={onClose} disabled={busy}>Back</Button>
        <Button onClick={run} busy={busy}>{busy ? "Confirming…" : confirm}</Button>
      </div>
    </Sheet>
  );
}
