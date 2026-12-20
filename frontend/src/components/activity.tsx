"use client";
// What came in and went out, in plain words. Tapping a line shows the details.
import { useState } from "react";
import { mrd , usd } from "@/lib/format";
import { LOCAL_CHAIN_ID } from "@/lib/types";
import { PersonSheet, trick, usePeople } from "./people";
import { Button, Problem, Row, Sheet } from "./ui";
import { useWallet, type Activity } from "./wallet";

const BLOCK_SECONDS = 0.2; // on Base
function ago(blocks: number): string {
  const minutes = Math.floor((Math.max(blocks, 0) * BLOCK_SECONDS) / 60);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}
const signed = (amount: bigint) => (amount > 0n ? `+${usd(amount)}` : `−${usd(-amount)}`);

function Details({ item, when, onSend, onClose }: { item: Activity; when: string; onSend(address: string): void; onClose(): void }) {
  const { nameOf, call, known, imitates } = usePeople();
  const [naming, setNaming] = useState(false);
  const { who } = item, name = who && nameOf(who), whose = who && imitates(who);
  if (naming && who) return <PersonSheet known={who} onClose={() => setNaming(false)} />;
  return (
    <Sheet title={item.amount > 0n ? "Money in" : "Money out"} onClose={onClose}>
      <p className={`mt-3 text-4xl font-semibold tabular-nums ${item.amount > 0n ? "text-good" : ""}`}>{signed(item.amount)}</p>
      <dl className="mt-3 divide-y divide-line">
        {who ? <Row label={item.amount > 0n ? "From" : "To"}>{call(who)}</Row> : <Row label="For">{item.label}</Row>}
        {when && <Row label="When">{when}</Row>}
        {who && <Row label="Their code"><span className="text-sm break-all">{who}</span></Row>}
      </dl>
      {whose ? <Problem>{trick(whose)}</Problem> : who && (
        <div className="mt-5 space-y-3">
          {/* Someone who only sent something could be anyone, so paying them back starts with naming them. */}
          {(name || known(who)) && <Button onClick={() => onSend(who)}>Send to {name ?? "them"} again</Button>}
          <Button kind="quiet" onClick={() => setNaming(true)}>{name ? "Change the name" : "Give this person a name"}</Button>
        </div>
      )}
      <Button kind="quiet" className="mt-3" onClick={onClose}>Close</Button>
    </Sheet>
  );
}

export function ActivityList({ limit, onSend, onAll }: { limit?: number; onSend(address: string): void; onAll?(): void }) {
  const { live, config } = useWallet();
  const { call, imitates } = usePeople();
  const [openId, setOpenId] = useState("");
  if (!live) return null;
  const all = live.activity, items = limit ? all.slice(0, limit) : all, open = all.find((item) => item.id === openId);
  const when = (item: Activity) => (config?.chainId === LOCAL_CHAIN_ID ? "" : ago(live.block - item.block));
  if (!all.length) return limit ? null : <p className="text-soft">Nothing yet. Money you send and get shows up here.</p>;
  return (
    <section className={limit ? "mt-8" : ""}>
      {limit && (
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Recent activity</h2>
          {onAll && all.length > limit && <button type="button" onClick={onAll} className="press -mr-1 min-h-11 px-1 font-semibold text-blue-text">See all</button>}
        </div>
      )}
      <ul className="mt-1 divide-y divide-line">
        {items.map((item) => {
          const odd = item.who && imitates(item.who);
          return (
            <li key={item.id}>
              <button type="button" onClick={() => setOpenId(item.id)} className="press flex min-h-15 w-full items-center justify-between gap-4 py-3 text-left">
                <span className="min-w-0">
                  <span className="block truncate font-medium">{item.who ? `${item.amount > 0n ? "From" : "To"} ${call(item.who)}` : item.label}</span>
                  {odd ? <span className="block text-sm font-medium text-bad">Careful: a look-alike code</span>
                    : when(item) && <span className="block text-sm text-soft">{when(item)}</span>}
                </span>
                <span className={`font-medium tabular-nums ${item.amount > 0n ? "text-good" : ""}`}>{signed(item.amount)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {open && <Details item={open} when={when(open)} onClose={() => setOpenId("")} onSend={(address) => { setOpenId(""); onSend(address); }} />}
    </section>
  );
}
