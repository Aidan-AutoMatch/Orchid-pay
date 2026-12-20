"use client";
// Reads QR codes inside the app. A phone's own camera opens links in the browser, which does not share its wallet
// with the Home Screen app, so people who use the icon need this.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { readCode } from "@/lib/requests";
import { Button, Field, Problem, Sheet } from "./ui";
import { useWallet } from "./wallet";

const EVERY_MS = 150;
const WIDTH = 640; // enough to read a code, and quick on an old phone

const cameraProblem = (error: unknown) => {
  const name = (error as Error | undefined)?.name;
  if (name === "NotAllowedError") return "The camera is blocked. Allow it for this site in your settings, or paste the link below.";
  if (name === "NotFoundError") return "No camera was found. Paste the link below.";
  return "The camera did not start. Paste the link below.";
};

export function Scanner({ onAddress, onClose }: { onAddress(address: string): void; onClose(): void }) {
  const { contracts } = useWallet();
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState("");
  const [wrong, setWrong] = useState("");
  const [text, setText] = useState("");
  const use = useRef((_text: string): boolean => false);
  use.current = (found) => {
    const code = readCode(found, window.location.origin, String(contracts?.token.target));
    if (!code) {
      setWrong("That is not a Orchid payment code.");
      return false;
    }
    if ("address" in code) {
      onAddress(code.address);
      onClose();
    } else {
      window.location.assign(code.open);
    }
    return true;
  };

  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    let stream: MediaStream | undefined;
    async function run() {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera support");
      const [{ default: jsQR }, opened] = await Promise.all([
        import("jsqr"),
        navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "environment", width: { ideal: 1280 } } })
          .then((media) => (stream = media)),
      ]);
      const view = video.current;
      if (stopped || !view) return opened.getTracks().forEach((track) => track.stop());
      view.srcObject = opened;
      await view.play();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const look = () => {
        if (stopped) return;
        if (view.videoWidth) {
          canvas.width = WIDTH;
          canvas.height = Math.round((WIDTH * view.videoHeight) / view.videoWidth);
          context.drawImage(view, 0, 0, canvas.width, canvas.height);
          const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
          const found = jsQR(data, width, height, { inversionAttempts: "dontInvert" });
          if (found?.data && use.current(found.data)) return;
        }
        timer = setTimeout(look, EVERY_MS);
      };
      look();
    }
    run().catch((error) => {
      stream?.getTracks().forEach((track) => track.stop());
      if (!stopped) setProblem(cameraProblem(error));
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  function paste(event: FormEvent) {
    event.preventDefault();
    use.current(text);
  }

  return (
    <Sheet title="Scan a code" onClose={onClose}>
      {problem
        ? <Problem>{problem}</Problem>
        : <video ref={video} muted playsInline aria-label="Camera view" className="mt-4 aspect-square w-full rounded-xl bg-black object-cover" />}
      <form onSubmit={paste} noValidate className="mt-4 space-y-3">
        <Field id="scan-text" label="Or paste a payment link" placeholder="https://…" value={text} error={wrong || undefined}
          onChange={(e) => { setText(e.target.value); setWrong(""); }} />
        <div className="grid grid-cols-2 gap-3">
          <Button kind="quiet" onClick={onClose}>Close</Button>
          <Button type="submit" disabled={!text.trim()}>Open</Button>
        </div>
      </form>
    </Sheet>
  );
}

export function ScanButton({ label, onAddress }: { label: string; onAddress(address: string): void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button kind="quiet" onClick={() => setOpen(true)}>
        <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
          <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 12h8" />
        </svg>
        {label}
      </Button>
      {open && <Scanner onAddress={onAddress} onClose={() => setOpen(false)} />}
    </>
  );
}
