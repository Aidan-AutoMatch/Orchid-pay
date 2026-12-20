"use client";
import Link from "next/link";
import type { ReactNode } from "react";
import { LOCAL_CHAIN_ID } from "@/lib/types";
import { useWallet } from "./wallet";

/** A faint eclipse behind the header: a white ring in front of a red crescent. */
function Eclipse() {
  return (
    <svg viewBox="0 0 100 100" aria-hidden className="pointer-events-none absolute -right-24 -top-24 size-100">
      <defs>
        <mask id="eclipse-cut"><rect width="100" height="100" fill="#fff" /><circle cx="57" cy="45" r="34" fill="#000" /></mask>
      </defs>
      <circle cx="50" cy="50" r="36" fill="#e21c3a" fillOpacity="0.55" mask="url(#eclipse-cut)" />
      <circle cx="50" cy="50" r="30" fill="none" stroke="#fff" strokeOpacity="0.22" strokeWidth="1.2" />
    </svg>
  );
}

/** `action` takes the place of the note at the top right. */
export function Frame({ top, action, children }: { top: ReactNode; action?: ReactNode; children: ReactNode }) {
  const { status, config } = useWallet();
  const isPublic = config !== null && config.chainId !== LOCAL_CHAIN_ID;
  const problem = typeof status === "object" ? status.problem : null;
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col sm:py-8">
      <header className="on-blue relative overflow-hidden bg-[#0b0b0c] px-5 pb-7 pt-[calc(1rem+env(safe-area-inset-top,0px))] text-white sm:rounded-t-3xl">
        <Eclipse />
        <div className="relative">
          <div className="flex min-h-11 items-center justify-between">
            <Link href="/" aria-label="Orchid" className="flex items-baseline gap-1.5"><span className="text-xl font-semibold tracking-[0.16em]">ORCHID</span><span className="text-xs font-medium text-white/75">pay</span></Link>
            {action || <span className="text-sm text-white/80">Test version</span>}
          </div>
          {top}
        </div>
      </header>
      <main className="flex-1 bg-paper px-5 pb-[calc(2rem+env(safe-area-inset-bottom,0px))] pt-5">
        {problem && (
          <div role="alert" className="mb-5 rounded-xl border border-bad p-4">
            <p className="font-semibold">{problem}</p>
            {isPublic ? <p className="mt-1 text-sm text-soft">This page reconnects by itself.</p> : (
              <>
                <p className="mt-1 text-sm text-soft">In the project folder, run these in two terminals. This page reconnects by itself.</p>
                <pre className="mt-3 overflow-x-auto text-xs leading-6">{"npm run node\nnpm run deploy:local"}</pre>
              </>
            )}
          </div>
        )}
        {children}
      </main>
    </div>
  );
}
