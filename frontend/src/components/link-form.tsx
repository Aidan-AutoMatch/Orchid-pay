"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Wallet } from "ethers";
import { mrd, readAmount, usd } from "@/lib/format";
import { linkUrl, saveLink, savedLinks, type SavedLink } from "@/lib/links";
import { leftToday } from "@/lib/security";
import { Review } from "./review";
import { Button, Confirmed, CopyButton, Field, Problem, QuickAmounts, Row, SlowHint, type Done } from "./ui";
import { messageOf, useWallet, type Quote } from "./wallet";

const LIFETIMES = [[1, "1 day"], [7, "7 days"], [30, "30 days"]] as const;
const when = (seconds: number) => new Date(seconds * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

type Listed = SavedLink & { relayFee: bigint; state: "Open" | "Expired" | "Claimed" | "Refunded" };

export function LinkForm() {
  const { status, address, config, contracts, live, security, quote, send } = useWallet();
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState<number>(7);
  const [errors, setErrors] = useState<{ amount?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ quote: Quote; link: SavedLink } | null>(null);
  const [refunding, setRefunding] = useState<{ quote: Quote; link: Listed } | null>(null);
  const [done, setDone] = useState<(Done & { link?: SavedLink }) | null>(null);
  const [list, setList] = useState<Listed[]>([]);

  const block = live?.block, deployment = config?.deployedAt;
  const reload = useCallback(async () => {
    if (!contracts || !deployment) return;
    const now = Date.now() / 1000;
    const rows = await Promise.all(savedLinks(deployment).filter((l) => l.sender === address).map(async (link) => {
      const { status, relayFee } = await contracts.links.links(link.sender, link.claimAddress), state = Number(status);
      if (state === 0) return null; // saved, but never confirmed on chain
      return { ...link, relayFee, state: state === 2 ? "Claimed" : state === 3 ? "Refunded" : link.expiresAt <= now ? "Expired" : "Open" } as Listed;
    }));
    setList(rows.filter((row) => row !== null));
  }, [contracts, deployment, address]);
  useEffect(() => { void reload().catch(() => {}); }, [reload, block]);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (!contracts || !live) return;
    setDone(null);
    const value = readAmount(amount);
    if (value === null) return setErrors({ amount: "Enter an amount above zero." });
    const left = security && leftToday(security);
    if (left !== null && value > left) {
      return setErrors({ amount: `Your daily limit leaves ${usd(left)} for links today.` });
    }
    setErrors({});
    setBusy(true);
    try {
      const { links, token } = contracts;
      const key = Wallet.createRandom();
      const expiresAt = Math.floor(Date.now() / 1000) + days * 86_400;
      // No delivery fee is locked, so the friend gets everything and the relayer delivers it for free.
      const q = await quote([
        [String(token.target), 0n, token.interface.encodeFunctionData("approve", [links.target, value])],
        [String(links.target), 0n, links.interface.encodeFunctionData("create", [key.address, value, 0n, expiresAt])],
      ]);
      if (value + q.hold > live.balance) {
        const most = live.balance > q.hold ? live.balance - q.hold : 0n;
        setErrors({ amount: q.hold > 0n ? `Keep ${usd(q.hold)} free for the fee. You can send up to ${mrd(most)}.` : `You have ${usd(live.balance)}.` });
      } else {
        setReview({ quote: q, link: { claimAddress: key.address, key: key.privateKey, sender: address, amount: value.toString(), expiresAt } });
      }
    } catch (error) {
      setErrors({ form: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    const { quote: q, link } = review!;
    saveLink(deployment!, link); // before sending, so the key survives a crash or a closed tab
    const result = await send(q);
    setDone({ ...result, link, title: `${usd(BigInt(link.amount))} is ready to send` });
    setReview(null);
    setAmount("");
    return result;
  }

  async function askRefund(link: Listed) {
    setErrors({});
    try {
      const { links } = contracts!;
      const q = await quote([[String(links.target), 0n, links.interface.encodeFunctionData("refund", [link.sender, link.claimAddress])]]);
      setRefunding({ quote: q, link });
    } catch (error) {
      setErrors({ form: messageOf(error) });
    }
  }

  async function refund() {
    const { quote: q, link } = refunding!;
    const result = await send(q);
    setDone({ ...result, title: `${usd(BigInt(link.amount) + link.relayFee)} is back in your wallet` });
    setRefunding(null);
    return result;
  }

  const url = done?.link ? linkUrl(done.link) : "";
  const share = () => navigator.share({ title: "Orchid", text: `Claim ${usd(BigInt(done!.link!.amount))}`, url }).catch(() => {});

  return (
    <>
      <form onSubmit={start} noValidate hidden={!!done?.link} className="space-y-4">
        <Field id="link-amount" label="Amount in dollars" placeholder="0" inputMode="decimal" value={amount} error={errors.amount}
          hint={live ? `You have ${usd(live.balance)}.` : undefined} onChange={(e) => setAmount(e.target.value)} />
        {live && <QuickAmounts balance={live.balance} value={amount} onPick={(next) => { setAmount(next); setErrors({}); }} />}
        <details className="text-sm">
          <summary className="-ml-1 flex min-h-11 cursor-pointer items-center px-1 text-soft">
            <span>The link works for {LIFETIMES.find(([value]) => value === days)![1]}. <span className="font-semibold text-blue-text">Change</span></span>
          </summary>
          <fieldset>
          <legend className="sr-only">Link works for</legend>
          <div className="grid grid-cols-3 gap-2">
            {LIFETIMES.map(([value, label]) => (
              <label key={value} className="press relative flex min-h-11 cursor-pointer items-center justify-center rounded-xl border border-line bg-card text-sm font-medium has-checked:border-blue-text has-checked:text-blue-text has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-blue-text">
                <input type="radio" name="days" className="sr-only" checked={days === value} onChange={() => setDays(value)} />
                {label}
              </label>
            ))}
          </div>
          </fieldset>
        </details>
        <Button type="submit" busy={busy} disabled={status !== "ready"}>{busy ? "Checking the fee…" : "Continue"}</Button>
        {errors.form && <Problem>{errors.form}</Problem>}
        <SlowHint busy={busy} />
      </form>

      {done && (
        <div className={`space-y-3 ${done.link ? "" : "mt-4"}`}>
          <Confirmed done={done} />
          {done.link && (
            <div className="appear space-y-3">
              <p className="text-soft">Now send this link to your friend. Anyone who opens it can take the money, so treat it like cash.</p>
              <input readOnly aria-label="Your link" value={url} onFocus={(e) => e.target.select()}
                className="min-h-11 w-full truncate rounded-xl border border-line bg-card px-4 text-base text-soft" />
              <div className="flex gap-3">
                <CopyButton text={url} label="Copy link" className="min-h-13 flex-1 rounded-xl bg-blue font-semibold text-white" />
                {typeof navigator.share === "function" && <Button kind="quiet" className="flex-1" onClick={share}>Share</Button>}
              </div>
              <Button kind="quiet" onClick={() => setDone(null)}>Make another link</Button>
            </div>
          )}
        </div>
      )}

      {list.length > 0 && (
        <section className="mt-8">
          <h2 className="font-semibold">Your links</h2>
          <ul className="mt-2 divide-y divide-line">
            {list.map((link) => (
              <li key={link.claimAddress} className="flex items-center justify-between gap-4 py-3">
                <div>
                  <p className="font-medium tabular-nums">{usd(BigInt(link.amount))}</p>
                  <p className="text-sm text-soft">{link.state === "Open" ? `Open until ${when(link.expiresAt)}` : link.state}</p>
                </div>
                {link.state === "Open" && <CopyButton text={linkUrl(link)} label="Copy link" className="min-h-11 px-2 text-sm font-semibold text-blue-text" />}
                {link.state === "Expired" && (
                  <button type="button" onClick={() => askRefund(link)} className="press min-h-11 px-2 text-sm font-semibold text-blue-text">Get it back</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {review && (
        <Review title="Create link" confirm="Create link" quote={review.quote} onConfirm={create} onClose={() => setReview(null)}>
          <Row label="They receive">{usd(BigInt(review.link.amount), 6)}</Row>
          <Row label="Works until">{when(review.link.expiresAt)}<span className="block text-sm font-normal text-soft">you can't take it back before then</span></Row>
        </Review>
      )}
      {refunding && (
        <Review title="Get your money back" confirm="Get it back" quote={refunding.quote} onConfirm={refund} onClose={() => setRefunding(null)}>
          <Row label="You receive">{usd(BigInt(refunding.link.amount) + refunding.link.relayFee, 6)}</Row>
        </Review>
      )}
    </>
  );
}
