"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { mrd } from "@/lib/format";
import { parseWallet } from "@/lib/requests";
import { LOCAL_CHAIN_ID } from "@/lib/types";
import { ActivityList } from "./activity";
import { Balance } from "./balance";
import { DeviceGate, Waiting } from "./devices";
import { Faucet } from "./faucet";
import { Frame } from "./frame";
import { Help } from "./help";
import { InstallCard } from "./install";
import { InvitedNote, Invites } from "./invites";
import { LinkForm } from "./link-form";
import { PeopleRow, PeopleScreen } from "./people";
import { GetPaid } from "./request-form";
import { Scanner } from "./scan";
import { ProtectCard, Security, SecurityAlerts } from "./security";
import { SendForm } from "./send-form";
import { TextSizePicker } from "./text-size";
import { Button, Choice, CopyButton, Problem } from "./ui";
import { useWallet } from "./wallet";
import { Welcome } from "./welcome";

const TITLES = { send: "Send", paid: "Get paid", people: "People", activity: "Activity", help: "Help", settings: "Settings" } as const;
type View = "home" | keyof typeof TITLES;
type Way = "link" | "person";

const viewNow = (): View => {
  const name = window.location.hash.slice(1);
  return Object.hasOwn(TITLES, name) ? name as View : "home";
};

/** Each screen has its own place in the browser's history, so a phone's back button returns to the home screen. */
function useView(): [view: View, go: (next: View) => void, code: string, clearCode: () => void] {
  const [view, setView] = useState<View>("home");
  const [code, setCode] = useState(""); // what a wallet's own link carries
  const pushed = useRef(false);
  useEffect(() => {
    const read = () => {
      const next = viewNow(), { hash } = window.location;
      setCode(hash.startsWith("#to=") ? hash : "");
      if (next === "home") pushed.current = false;
      setView(next);
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  function go(next: View) {
    if (next === view) return;
    if (next !== "home") {
      window.history.pushState(null, "", `#${next}`);
      pushed.current = true;
    } else if (pushed.current) {
      return window.history.back(); // the listener above shows the home screen
    } else {
      window.history.replaceState(null, "", window.location.pathname);
    }
    setView(next);
    window.scrollTo(0, 0);
  }
  return [view, go, code, () => {
    setCode("");
    window.history.replaceState(null, "", window.location.pathname);
  }];
}

function Heading({ title, onBack }: { title: string; onBack(): void }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, [title]);
  return (
    <div className="pt-4">
      <button type="button" onClick={onBack} className="press -ml-2 flex min-h-11 items-center gap-1 px-2 font-medium text-white/90">
        <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M15 5l-7 7 7 7" />
        </svg>
        Back
      </button>
      <h1 ref={ref} tabIndex={-1} className="mt-1 text-4xl font-semibold">{title}</h1>
    </div>
  );
}

const ICONS = {
  send: "M12 19V5M6 11l6-6 6 6",
  paid: "M12 5v14M6 13l6 6 6-6",
  scan: "M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M8 12h8",
} as const;

function Tile({ icon, label, onClick }: { icon: keyof typeof ICONS; label: string; onClick(): void }) {
  return (
    <button type="button" onClick={onClick}
      className="press flex min-h-24 flex-col items-center justify-center gap-2 rounded-xl border border-line bg-card px-1 font-semibold">
      <svg viewBox="0 0 24 24" className="size-7 text-blue-text" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={ICONS[icon]} />
      </svg>
      {label}
    </button>
  );
}

const LOW = 10n * 10n ** 18n; // below this, play money is the next step. Above it, there is only a plain button.

/** The one thing to do next. Each card goes away once it is done. */
function NextStep({ onSend }: { onSend(): void }) {
  const { live, device } = useWallet();
  // The first payment approves this device, so "first" means that nothing has been sent yet.
  if (!live || !device || live.balance < LOW) return null; // the card with play money comes first
  if (device.state === "first") {
    return (
      <div className="appear mb-6 rounded-xl border border-line bg-card p-4">
        <h2 className="text-lg font-semibold">Now send some to a friend</h2>
        <p className="mt-1 text-soft">You get a link to text or email them. They tap it to collect the money.</p>
        <Button className="mt-4" onClick={onSend}>Send via link</Button>
      </div>
    );
  }
  return <ProtectCard otherwise={<InstallCard className="mb-6" />} />;
}

function SendScreen({ way, setWay, to, setTo }: { way: Way; setWay(way: Way): void; to: string; setTo(to: string): void }) {
  return (
    <>
      <Choice label="How to send" value={way} onPick={setWay} options={[["link", "Send via link"], ["person", "To a person"]]} />
      <Faucet below={LOW} />
      {/* Both stay mounted, so switching never loses what was typed or a link that was just made. */}
      <div hidden={way !== "link"}><LinkForm /></div>
      <div hidden={way !== "person"}><SendForm to={to} setTo={setTo} /></div>
    </>
  );
}

function Settings() {
  const { address, live, config } = useWallet();
  return (
    <>
      <TextSizePicker />
      <section className="mt-8">
        <h2 className="font-semibold">Your code</h2>
        <p className="mt-1 text-sm text-soft">Also called a wallet address. Safe to share: people can only use it to send you money and to see this wallet&apos;s payments.</p>
        <p className="mt-2 text-sm break-all">{address}</p>
        {address && <CopyButton text={address} label="Copy my code" className="-ml-1 min-h-11 px-1 text-sm font-semibold text-blue-text" />}
      </section>
      <section className="mt-8">
        <h2 className="font-semibold">Free test money</h2>
        <p className="mt-1 text-sm text-soft">You can get $1,000 in play money once a day, whenever you have less than $1,000.</p>
        <Faucet quiet />
      </section>
      <InstallCard className="mt-8" always />
      <Invites />
      <Security />
      {live && (
        <section className="mt-10">
          <h2 className="font-semibold">About this test version</h2>
          <p className="mt-1 text-sm text-soft">
            The money here is play money, made for testing, and it is worth nothing.
            It runs{config?.chainId === LOCAL_CHAIN_ID ? " on a local network" : " on Base Sepolia, a public test network"}.
          </p>
          <dl className="mt-2 divide-y divide-line tabular-nums">
            <div className="flex justify-between py-3"><dt className="text-soft">Latest block</dt><dd className="font-medium">{live.block}</dd></div>
          </dl>
        </section>
      )}
    </>
  );
}

function Menu({ go }: { go(view: View): void }) {
  return (
    <div className="-mr-2 flex">
      {(["help", "settings"] as const).map((view) => (
        <button key={view} type="button" onClick={() => go(view)} className="press flex min-h-11 items-center px-2.5 font-semibold text-white">{TITLES[view]}</button>
      ))}
    </div>
  );
}

export function Home() {
  const { status, device, contracts } = useWallet();
  const [wanted, go, code, clearCode] = useView();
  const [way, setWay] = useState<Way>("link");
  const [to, setTo] = useState("");
  const [scanning, setScanning] = useState(false);
  const blocked = device?.state === "waiting" || device?.state === "unknown";
  useEffect(() => { if (status === "none" && wanted !== "home") go("home"); });
  // Someone opened a wallet's own link. A new person makes a wallet first, and the link is still there afterwards.
  const token = contracts && String(contracts.token.target), found = code && token && status === "ready" ? parseWallet(code, token) : "";
  const badCode = found === null || found === "old";
  useEffect(() => {
    if (!found || found === "old") return;
    setTo(found);
    setWay("person");
    clearCode();
    go("send");
  });
  const pay = (address: string) => { setTo(address); setWay("person"); go("send"); };
  if (status === "none") return <Frame top={<Balance />}><Welcome /><InvitedNote className="mt-6" /></Frame>;

  const view = blocked && wanted === "send" ? "home" : wanted;
  const screen = (name: View, children: ReactNode) => <div hidden={view !== name}>{children}</div>;
  return (
    <Frame top={view === "home" ? <Balance /> : <Heading title={TITLES[view]} onBack={() => go("home")} />}
      action={view === "home" && <Menu go={go} />}>
      <SecurityAlerts />
      {screen("home", <>
        {badCode && <div className="mb-6"><Problem>We can&apos;t read that link. Ask the person to send it again.</Problem></div>}
        <DeviceGate />
        <Waiting />
        <InvitedNote className="mb-6" />
        <Faucet below={LOW} />
        <div className={`grid gap-3 ${blocked ? "" : "grid-cols-3"}`}>
          {!blocked && <Tile icon="send" label="Send" onClick={() => go("send")} />}
          <Tile icon="paid" label="Get paid" onClick={() => go("paid")} />
          {!blocked && <Tile icon="scan" label="Scan to pay" onClick={() => setScanning(true)} />}
        </div>
        <Faucet from={LOW} quiet />
        {/* Below the main buttons, so they stay in the same place. */}
        <div className="mt-6 empty:hidden">
          <NextStep onSend={() => { setWay("link"); go("send"); }} />
        </div>
        {!blocked && <PeopleRow onPick={pay} onAll={() => go("people")} />}
        <ActivityList limit={5} onSend={pay} onAll={() => go("activity")} />
      </>)}
      {/* The forms stay mounted, so going back never loses what was typed or a link that was just made. */}
      {screen("send", <SendScreen way={way} setWay={setWay} to={to} setTo={setTo} />)}
      {screen("paid", <GetPaid />)}
      {screen("people", <PeopleScreen onPick={pay} />)}
      {screen("activity", <ActivityList onSend={pay} />)}
      {screen("help", <Help />)}
      {screen("settings", <Settings />)}
      {scanning && <Scanner onClose={() => setScanning(false)}
        onAddress={pay} />}
    </Frame>
  );
}
