"use client";
// Asks for an amount with a QR code and a link, then waits for the payment and shows the receipt.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { mrd, readAmount, short, usd } from "@/lib/format";
import { OVERLAP, incoming, scan } from "@/lib/payments";
import {
  matchPayments, newRequestId, requestUrl, walletUrl, savedRequests, updateRequests, type Kind, type SavedRequest,
} from "@/lib/requests";
import { usePeople } from "./people";
import { QrCode } from "./qr";
import { Button, Choice, CopyButton, Field, Row } from "./ui";
import { useWallet } from "./wallet";

const KINDS = [["friend", "A friend"], ["shop", "A customer"]] as const;
const HINTS: Record<Kind, string> = {
  shop: "For shops and sales. The buyer pays this price, and about 1.3% of it goes to fees.",
  friend: "Fee: Free ($0.00)",
};
/** How far back to look for payments that arrived while the app was closed, in blocks. A little over an hour. */
const LOOK_BACK = 20_000;
const storage = () => window.localStorage;

function Received({ request }: { request: SavedRequest }) {
  const { call } = usePeople();
  const { tx, payer, fee, platform = "0" } = request.receipt!;
  const amount = BigInt(request.amount);
  return (
    <div role="status" className="appear rounded-xl border border-line bg-card p-4">
      <p className="text-xl font-semibold text-good">Paid {usd(amount)}</p>
      <dl className="mt-2 divide-y divide-line">
        <Row label="From">{call(payer)}</Row>
        {request.kind === "shop" && <>
          {BigInt(platform) > 0n && <Row label="Platform fee">{usd(BigInt(platform), 6)}</Row>}
          <Row label="Service fee">{usd(BigInt(fee), 6)}</Row>
        </>}
        <Row label="You received">{usd(amount - BigInt(platform) - BigInt(fee), 6)}</Row>
        <Row label="Receipt">{short(tx)}</Row>
      </dl>
    </div>
  );
}

/** This wallet's own code. Whoever scans it picks the amount, so most people need nothing else. */
function MyCode() {
  const { address, contracts } = useWallet();
  if (!contracts || !address) return null;
  const url = walletUrl(window.location.origin, String(contracts.token.target), address);
  const share = () => navigator.share({ title: "Orchid", text: "Send me money with this link", url }).catch(() => {});
  return (
    <div className="space-y-4">
      <p className="text-center text-lg font-medium text-balance">Let the other person scan this to send you money</p>
      <QrCode text={url} label="QR code of your wallet" />
      <p className="text-center text-soft">Not together? Send them your link.</p>
      <div className="flex gap-3">
        <CopyButton text={url} label="Copy my link" className="min-h-13 flex-1 rounded-xl bg-blue font-semibold text-white" />
        {typeof navigator.share === "function" && <Button kind="quiet" className="flex-1" onClick={share}>Share</Button>}
      </div>
      <p className="text-center text-sm text-soft">This code is safe to share. It can only be used to pay you.</p>
    </div>
  );
}

export function GetPaid() {
  const [exact, setExact] = useState(false);
  return (
    <>
      <Choice label="What to ask for" value={exact ? "exact" : "any"} onPick={(id) => setExact(id === "exact")}
        options={[["any", "My code"], ["exact", "Exact amount"]]} />
      <div hidden={exact}><MyCode /></div>
      {/* Stays mounted, because it keeps looking for payments. */}
      <div hidden={!exact}><RequestForm /></div>
    </>
  );
}

function RequestForm() {
  const { status, address, config, contracts, live } = useWallet();
  const { call } = usePeople();
  const [kind, setKind] = useState<Kind>("friend");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [items, setItems] = useState<SavedRequest[]>([]);
  const [openId, setOpenId] = useState("");
  const scanning = useRef(false);
  const block = live?.block, deployment = config?.deployedAt;

  useEffect(() => {
    if (deployment && address) setItems(savedRequests(storage, deployment, address).items);
    setOpenId("");
  }, [deployment, address]);

  useEffect(() => {
    if (!contracts || !config || !deployment || !address || block === undefined || scanning.current) return;
    const oldest = (list: SavedRequest[]) => Math.min(...list.filter((r) => !r.receipt).map((r) => r.block + 1));
    async function look(newest: number) {
      const list = savedRequests(storage, deployment!, address);
      const from = Math.max(list.next - OVERLAP, oldest(list.items), newest - LOOK_BACK);
      // Does nothing when no request is open, because the oldest is then infinite.
      await scan(from, newest, (start, end) => incoming(contracts!, config!, address, start, end), (found, to) => {
        setItems(updateRequests(storage, deployment!, address, (now) =>
          ({ next: Math.max(now.next, to + 1), items: matchPayments(now.items, found) })).items);
      });
    }
    scanning.current = true;
    // A failed search keeps its place, and the next block continues from there.
    look(block).catch((e) => console.warn("Could not look for payments", e)).finally(() => { scanning.current = false; });
  }, [contracts, config, deployment, address, block]);

  function start(event: FormEvent) {
    event.preventDefault();
    if (!deployment || block === undefined) return;
    const value = readAmount(amount);
    if (value === null) return setError("Enter an amount above zero.");
    const request: SavedRequest = { kind, to: address, amount: value.toString(), id: newRequestId(), block };
    setItems(updateRequests(storage, deployment, address, (list) => ({ ...list, items: [request, ...list.items] })).items);
    setOpenId(request.id);
    setError("");
    setAmount("");
  }

  function remove(id: string) {
    setItems(updateRequests(storage, deployment!, address, (list) => ({ ...list, items: list.items.filter((r) => r.id !== id) })).items);
    if (openId === id) setOpenId("");
  }

  const shown = items.find((item) => item.id === openId);
  if (shown) {
    const total = mrd(BigInt(shown.amount), 6);
    const url = requestUrl(window.location.origin, String(contracts!.token.target), { ...shown, amount: BigInt(shown.amount) });
    const share = () => navigator.share({ title: "Orchid", text: `Pay $${total}`, url }).catch(() => {});
    return (
      <div className="space-y-4">
        {shown.receipt ? <Received request={shown} /> : (
          <>
            <div className="text-center">
              <h2 className="text-2xl font-semibold tabular-nums">${total}</h2>
              <p role="status" className="mt-1 text-soft">Waiting for payment. Keep this open.</p>
            </div>
            <QrCode text={url} label={`QR code to pay $${total}`} />
            <div className="flex gap-3">
              <CopyButton text={url} label="Copy link" className="min-h-13 flex-1 rounded-xl bg-blue font-semibold text-white" />
              {typeof navigator.share === "function" && <Button kind="quiet" className="flex-1" onClick={share}>Share</Button>}
            </div>
          </>
        )}
        <Button kind="quiet" onClick={() => setOpenId("")}>New request</Button>
      </div>
    );
  }

  return (
    <>
      <form onSubmit={start} noValidate className="space-y-4">
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">Who is paying?</legend>
          <div className="grid grid-cols-2 gap-2">
            {KINDS.map(([value, label]) => (
              <label key={value} className="press relative flex min-h-11 cursor-pointer items-center justify-center rounded-xl border border-line bg-card text-sm font-medium has-checked:border-blue-text has-checked:text-blue-text has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-blue-text">
                <input type="radio" name="kind" className="sr-only" checked={kind === value} onChange={() => setKind(value)} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <Field id="request-amount" label="Amount in dollars" placeholder="0" inputMode="decimal" value={amount} error={error || undefined}
          hint={HINTS[kind]} onChange={(e) => setAmount(e.target.value)} />
        <Button type="submit" disabled={status !== "ready"}>Show QR code</Button>
      </form>
      {items.length > 0 && (
        <section className="mt-8">
          <h2 className="font-semibold">Your requests</h2>
          <ul className="mt-2 divide-y divide-line">
            {items.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-4 py-3">
                <div>
                  <p className="font-medium tabular-nums">{usd(BigInt(item.amount))}</p>
                  <p className="text-sm text-soft">{item.receipt ? `Paid by ${call(item.receipt.payer)}` : "Not paid yet"}</p>
                </div>
                <div className="flex gap-2">
                  {!item.receipt && <button type="button" onClick={() => remove(item.id)} className="press min-h-11 px-2 text-sm font-semibold text-soft">Remove</button>}
                  <button type="button" onClick={() => setOpenId(item.id)} className="press min-h-11 px-2 text-sm font-semibold text-blue-text">
                    {item.receipt ? "Receipt" : "Show code"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
