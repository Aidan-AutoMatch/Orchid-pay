"use client";
import { useEffect, useLayoutEffect, useState } from "react";
import { SIZES, saveSize, savedSize, showSize, type Size } from "@/lib/text-size";

const useFirst = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** Applies the saved size on every page. */
export function TextSize() {
  useFirst(() => showSize(savedSize()), []);
  return null;
}

export function TextSizePicker() {
  const [size, setSize] = useState<Size>("normal");
  useEffect(() => setSize(savedSize()), []);
  return (
    <section>
      <h2 className="text-lg font-semibold">Text size</h2>
      <div role="group" aria-label="Text size" className="mt-3 grid grid-cols-3 gap-2">
        {SIZES.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={size === id} onClick={() => { saveSize(id); setSize(id); }}
            className={`press min-h-13 rounded-xl border bg-card px-1 font-semibold ${size === id ? "border-blue-text text-blue-text" : "border-line"}`}>
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
