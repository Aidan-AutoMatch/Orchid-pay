"use client";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { percent, type SaleSplit } from "@/lib/fees";
import { mrd, usd } from "@/lib/format";
import type { Confirmation } from "@/lib/types";

export function Button({ kind = "main", busy, children, className = "", disabled, ...rest }:
  ComponentProps<"button"> & { kind?: "main" | "quiet"; busy?: boolean }) {
  const look = kind === "main"
    ? "bg-blue text-white disabled:bg-line disabled:text-soft"
    : "border border-line bg-card text-ink disabled:text-soft";
  return (
    <button type="button" {...rest} disabled={disabled || busy} aria-busy={busy}
      className={`press flex min-h-13 w-full items-center justify-center gap-2 rounded-xl px-5 font-semibold ${look} ${className}`}>
      {children}
    </button>
  );
}

export function Field({ label, hint, error, action, ...input }:
  ComponentProps<"input"> & { label: string; hint?: string; error?: string; action?: ReactNode }) {
  const note = error ?? hint;
  return (
    <div>
      <label htmlFor={input.id} className="mb-1.5 block text-sm font-medium">{label}</label>
      <div className={`flex items-center rounded-xl border bg-card focus-within:border-blue-text ${error ? "border-bad" : "border-line"}`}>
        <input {...input} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
          aria-invalid={!!error} aria-describedby={note ? `${input.id}-note` : undefined}
          className="min-h-13 w-full min-w-0 bg-transparent px-4 text-base outline-none placeholder:text-soft" />
        {action}
      </div>
      {note && <p id={`${input.id}-note`} className={`mt-1.5 text-sm ${error ? "text-bad" : "text-soft"}`}>{note}</p>}
    </div>
  );
}

/** Two or more ways to do something, as large buttons. */
export function Choice<T extends string>({ label, options, value, onPick }:
  { label: string; options: readonly (readonly [id: T, label: string])[]; value: T; onPick(id: T): void }) {
  return (
    <div role="group" aria-label={label} className="mb-6 grid grid-cols-2 gap-2">
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onPick(id)}
          className={`press min-h-13 rounded-xl border bg-card px-1 font-semibold ${value === id ? "border-blue-text text-blue-text" : "border-line text-soft"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

const QUICK = [5n, 10n, 20n, 50n];

/** Common amounts, so most payments need no typing. Only amounts that the balance covers. */
export function QuickAmounts({ balance, value, onPick }: { balance: bigint; value: string; onPick(amount: string): void }) {
  const fits = QUICK.filter((amount) => amount * 10n ** 18n < balance);
  if (fits.length < 2) return null;
  return (
    <div role="group" aria-label="Common amounts" className="grid grid-cols-4 gap-2">
      {fits.map(String).map((amount) => (
        <button key={amount} type="button" aria-pressed={value === amount} aria-label={`${amount} dollars`} onClick={() => onPick(amount)}
          className={`press min-h-13 rounded-xl border bg-card text-lg font-semibold tabular-nums ${value === amount ? "border-blue-text text-blue-text" : "border-line"}`}>
          {amount}
        </button>
      ))}
    </div>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-2.5">
      <dt className="text-soft">{label}</dt>
      <dd className="min-w-0 text-right font-medium break-words tabular-nums">{children}</dd>
    </div>
  );
}

/** How a price is shared out. The seller pays both fees, and the buyer pays only the price. */
export function SaleFees({ feeAmount, platformBps, coinFee, coinBps, netAmount }: SaleSplit & { platformBps: number; coinBps: bigint }) {
  return (
    <>
      <Row label={`Platform Fee (${percent(platformBps)})`}>{usd(feeAmount, 6)}</Row>
      {coinFee > 0n && <Row label={`Service Fee (${percent(coinBps)})`}>{usd(coinFee, 6)}</Row>}
      <Row label="Net Amount Received">{usd(netAmount, 6)}<span className="block text-sm font-normal text-soft">by the seller, who pays the fees above</span></Row>
    </>
  );
}

export const FREE = "Free ($0.00)";

/** Bottom sheet on phones, centred window on larger screens. It cannot be closed while `locked`. */
export function Sheet({ title, locked = false, onClose, children }:
  { title: string; locked?: boolean; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog ref={ref} className="sheet" aria-labelledby="sheet-title"
      onCancel={(e) => { e.preventDefault(); if (!locked) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget && !locked) onClose(); }}>
      <h2 id="sheet-title" className="text-xl font-semibold">{title}</h2>
      {children}
    </dialog>
  );
}

export function CopyButton({ text, label, className = "" }: { text: string; label: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1800);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = () => navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("failed"));
  return (
    <button type="button" onClick={copy} className={`press ${className}`}>
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </button>
  );
}

export interface Done extends Confirmation {
  title: string;
  ms: number;
}

export function Confirmed({ done }: { done: Done }) {
  return (
    <div role="status" className="appear flex items-start gap-3 rounded-xl border border-line bg-card p-4">
      <svg viewBox="0 0 24 24" className="mt-0.5 size-5 shrink-0 text-good" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden>
        <path d="M4.5 12.5l5 5 10-11" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div className="min-w-0">
        <p className="font-semibold">{done.title}</p>
        <p className="text-sm text-soft tabular-nums">
          Done in {(done.ms / 1000).toFixed(1)} seconds. Fee: {BigInt(done.fee) > 0n ? `${usd(BigInt(done.fee))}` : FREE}
        </p>
      </div>
    </div>
  );
}

const SLOW_MS = 12_000;

/** Says what to do when something takes far longer than usual, as it can in a browser inside an email or chat app. */
export function SlowHint({ busy }: { busy: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [busy]);
  if (!busy || !slow) return null;
  return (
    <div role="alert" className="appear mt-4 rounded-xl border border-line bg-card p-4 text-sm">
      <p className="font-semibold">This is taking longer than usual.</p>
      <p className="mt-1 text-soft">
        Reload the page. If you opened Orchid from an email or chat app, open orchidpay.app in Chrome or Safari instead.
        Check your balance before you send again, so you don&apos;t pay twice.
      </p>
      <Button kind="quiet" className="mt-3" onClick={() => window.location.reload()}>Reload</Button>
    </div>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return <p role="alert" className="appear mt-4 text-sm font-medium text-bad">{children}</p>;
}
