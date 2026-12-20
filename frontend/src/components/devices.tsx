"use client";
// Adding, approving and removing devices, the daily limit, and payments that wait because they are above it.
import { useState } from "react";
import { mrd, readAmount, when, usd } from "@/lib/format";
import { deviceCode } from "@/lib/recovery";
import { leftToday } from "@/lib/security";
import { usePeople } from "./people";
import { LINK, useChange } from "./security";
import { Button, Field, Problem, Sheet } from "./ui";
import { messageOf, useWallet } from "./wallet";

const later = (at: number) => at > Date.now() / 1000;

function Code({ id }: { id: string }) {
  return <p className="mt-3 text-3xl font-semibold tracking-wide tabular-nums">{deviceCode(id)}</p>;
}

/** Shown on a device that cannot spend yet, with every way to fix that. */
export function DeviceGate() {
  const { live, security, device, requestDevice } = useWallet();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!live || !security || !device || device.state === "approved" || device.state === "first") return null;
  async function ask() {
    setBusy(true);
    setError("");
    try {
      await requestDevice();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  const activeAt = security.devices.find((d) => d.id === device.id)?.activeAt ?? 0;
  return (
    <div className="mb-6 rounded-xl border border-line bg-card p-4">
      {device.state === "unknown" ? (
        <>
          <p className="font-semibold">This device is new to your wallet</p>
          <p className="mt-1 text-sm text-soft">You can see your balance and receive money. To send, ask one of your other devices to approve this one.</p>
          <Button className="mt-4" busy={busy} onClick={ask}>{busy ? "Asking…" : "Ask for approval"}</Button>
        </>
      ) : (
        <>
          <p className="font-semibold">Approve this device</p>
          <p className="mt-1 text-sm text-soft">Open Orchid on a device you already use. Check that it shows this code, then tap Approve.</p>
          <Code id={device.id} />
          <p className="mt-3 text-sm text-soft">No other device left? This one starts working by itself on {when(activeAt)}.</p>
        </>
      )}
      {error && <Problem>{error}</Problem>}
    </div>
  );
}

/** What is waiting for the owner: new devices, a higher limit, and large payments. */
export function Waiting() {
  const { live, security, device, ownCall } = useWallet();
  const { call } = usePeople();
  const { ask, busy, error, sheet } = useChange();
  if (!live || !security || device?.state !== "approved") return null;
  const asking = security.devices.filter((d) => later(d.activeAt));
  // Requests are public, so a thief could keep making keys until one shows the same code as the owner's new device.
  const copied = (id: string) => asking.filter((d) => deviceCode(d.id) === deviceCode(id)).length > 1;
  return (
    <>
      {asking.map((d) => (
        <div key={d.id} role="alert" className="mb-6 rounded-xl border-2 border-bad p-4">
          <p className="font-semibold">A new device wants to spend from this wallet</p>
          <p className="mt-1 text-sm text-soft">Approve it only if you are holding it and it shows this exact code.</p>
          <Code id={d.id} />
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Button kind="quiet" busy={busy} onClick={() => ask("Block this device",
              "If you did not ask for it, someone else can use your passkey. Change the password of your Apple, Google or password manager account.",
              "Block it", () => ownCall("removeDevice", [d.id]))}>Block</Button>
            <Button busy={busy} disabled={copied(d.id)} onClick={() => ask("Approve this device", `Its code is ${deviceCode(d.id)}. It can spend as soon as you approve it.`,
              "Approve", () => ownCall("approveDevice", [d.x, d.y]))}>Approve</Button>
          </div>
          {copied(d.id) && <Problem>Two devices show this code, so one is pretending to be the other. Block both, clear the new device&apos;s browser data, then ask again.</Problem>}
          <p className="mt-3 text-sm text-soft">If you do nothing, it starts working on {when(d.activeAt)}.</p>
        </div>
      ))}
      {security.nextLimitAt > 0 && (
        <div role="alert" className="mb-6 rounded-xl border border-bad p-4">
          <p className="font-semibold">
            Your daily limit {security.nextLimit ? `rises to ${usd(security.nextLimit)}` : "turns off"} on {when(security.nextLimitAt)}
          </p>
          <p className="mt-1 text-sm text-soft">If you did not ask for this, keep the limit you have now.</p>
          <Button kind="quiet" className="mt-4" busy={busy} onClick={() => ask("Keep your current limit",
            `It stays at ${usd(security.limit)} a day.`, "Keep it", () => ownCall("setDailyLimit", [security.limit]))}>Keep my current limit</Button>
        </div>
      )}
      {security.payments.map((p) => (
        <div key={String(p.id)} className="mb-6 rounded-xl border border-line bg-card p-4">
          <p className="font-semibold">{usd(p.amount)} to {call(p.to)}</p>
          <p className="mt-1 text-sm text-soft">
            {later(p.readyAt) ? `Above your daily limit. You can send it after ${when(p.readyAt)}.` : "The wait is over. You can send it now."}
          </p>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Button kind="quiet" busy={busy} onClick={() => ask("Cancel this payment", `${usd(p.amount)} stays in your wallet.`,
              "Cancel it", () => ownCall("cancelPayment", [p.id]))}>Cancel it</Button>
            <Button busy={busy} disabled={later(p.readyAt)} onClick={() => ask("Send this payment", `${usd(p.amount, 6)} goes to ${p.to}.`,
              "Send", () => ownCall("sendQueued", [p.id]))}>Send now</Button>
          </div>
        </div>
      ))}
      {error && <div className="mb-6"><Problem>{error}</Problem></div>}
      {sheet}
    </>
  );
}

function AddDeviceSheet({ onClose }: { onClose(): void }) {
  return (
    <Sheet title="Add a device" onClose={onClose}>
      <ol className="mt-4 list-decimal space-y-3 pl-5 text-soft">
        <li>On the other device, open <span className="font-medium text-ink">{window.location.host}</span>.</li>
        <li>Tap <span className="font-medium text-ink">I already have a wallet</span>. If that device does not have your passkey, choose to use another
          phone, and scan the code it shows with this one.</li>
        <li>Tap <span className="font-medium text-ink">Ask for approval</span>.</li>
        <li>Come back here. When both screens show the same code, tap <span className="font-medium text-ink">Approve</span>.</li>
      </ol>
      <p className="mt-4 text-sm text-soft">
        Your browser and the Home Screen app count as two devices. Clearing a browser&apos;s data makes it a new device again, and
        Safari can clear it after a week without a visit. Keep at least two approved.
      </p>
      <Button className="mt-6" onClick={onClose}>Got it</Button>
    </Sheet>
  );
}

export function Devices() {
  const { security, device, ownCall } = useWallet();
  const { ask, error, sheet } = useChange();
  const [adding, setAdding] = useState(false);
  if (!security || !device) return null;
  const blocked = device.state === "waiting" || device.state === "unknown";
  return (
    <>
      <h3 className="mt-6 font-semibold">Devices that can spend</h3>
      {device.state === "first" && <p className="mt-2 text-sm text-soft">Your first payment approves this device. After that, any new device needs your approval.</p>}
      <ul className="mt-2 divide-y divide-line">
        {security.devices.filter((d) => !later(d.activeAt)).map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-4 py-3">
            <p className="font-medium">{d.id === device.id ? "This device" : `Device ${deviceCode(d.id)}`}</p>
            {d.id !== device.id && (
              <button type="button" className={LINK} disabled={blocked} onClick={() => ask("Remove this device",
                "It can no longer spend from this wallet.", "Remove it", () => ownCall("removeDevice", [d.id]))}>Remove</button>
            )}
          </li>
        ))}
      </ul>
      <button type="button" className={LINK} onClick={() => setAdding(true)}>Add a device</button>
      {error && <Problem>{error}</Problem>}
      {adding && <AddDeviceSheet onClose={() => setAdding(false)} />}
      {sheet}
    </>
  );
}

function LimitSheet({ onClose }: { onClose(): void }) {
  const { security, ownCall } = useWallet();
  const { ask, busy, error, sheet } = useChange(onClose);
  const [amount, setAmount] = useState("");
  const [problem, setProblem] = useState("");
  const now = security?.limit ?? 0n;
  function set() {
    const value = readAmount(amount);
    setProblem(value === null ? "Enter an amount above zero." : "");
    if (value === null) return;
    const waits = now > 0n && value > now;
    void ask("Set your daily limit", waits
      ? `It rises to ${usd(value)} in one day. Until then it stays at ${usd(now)}.`
      : `At most ${usd(value)} can leave this wallet in a day. It starts now.`,
    "Set it", () => ownCall("setDailyLimit", [value]));
  }
  return (
    <>
      <Sheet title="Daily limit" locked={busy} onClose={onClose}>
        <p className="mt-2 text-soft">
          If someone gets your unlocked phone, they can take no more than this in a day. Larger payments still work, but they wait one
          day and you can cancel them.
        </p>
        <form className="mt-5" noValidate onSubmit={(e) => { e.preventDefault(); set(); }}>
          <Field id="daily-limit" label="Dollars a day" placeholder={now ? mrd(now) : "500"} inputMode="decimal" value={amount} error={problem || undefined}
            hint="Lowering it works at once. Raising it or turning it off takes a day." onChange={(e) => setAmount(e.target.value)} />
          <Button type="submit" className="mt-5" busy={busy}>{busy ? "Checking the fee…" : "Continue"}</Button>
          {now > 0n && <Button kind="quiet" className="mt-3" disabled={busy} onClick={() => ask("Turn off the daily limit",
            "It turns off in one day. Then everything in this wallet can be sent at once.", "Turn it off", () => ownCall("setDailyLimit", [0n]))}>Turn it off</Button>}
        </form>
        {error && <Problem>{error}</Problem>}
      </Sheet>
      {sheet}
    </>
  );
}

export function LimitRow() {
  const { live, security, device } = useWallet();
  const [open, setOpen] = useState(false);
  if (!live || !security) return null;
  const left = leftToday(security), blocked = device?.state === "waiting" || device?.state === "unknown";
  return (
    <div className="flex items-center justify-between gap-4 border-t border-line py-3">
      <div>
        <p className="font-medium">Daily limit</p>
        <p className="text-sm text-soft">
          {left === null ? "Off. Turn it on if you keep more here than you would carry in cash."
            : `${usd(security.limit)} a day, ${mrd(left)} left${security.spent && security.resetsAt ? ` until ${when(security.resetsAt)}` : ""}`}
        </p>
      </div>
      <button type="button" className={LINK} disabled={blocked || live.balance === 0n} onClick={() => setOpen(true)}>{left === null ? "Turn on" : "Change"}</button>
      {open && <LimitSheet onClose={() => setOpen(false)} />}
    </div>
  );
}
