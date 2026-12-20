"use client";
import { useState, type FormEvent } from "react";
import { mrd, readAmount, usd } from "@/lib/format";
import { leftToday } from "@/lib/security";
import { Face, PersonSheet, trick, usePeople, useReadAddress } from "./people";
import { Review } from "./review";
import { ScanButton } from "./scan";
import { Button, Confirmed, Field, Problem, QuickAmounts, Row, SlowHint, type Done } from "./ui";
import { messageOf, useWallet, type Quote } from "./wallet";

/** `to` belongs to the home screen, because a tapped name or a scanned code fills it in. */
export function SendForm({ to, setTo }: { to: string; setTo(to: string): void }) {
  const { status, address, contracts, live, security, ownCall, quote, send } = useWallet();
  const { people, nameOf, call, known, imitates } = usePeople();
  const readAddress = useReadAddress();
  const [amount, setAmount] = useState("");
  const [errors, setErrors] = useState<{ to?: string; amount?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ quote: Quote; to: string; value: bigint; later: boolean } | null>(null);
  const [done, setDone] = useState<(Done & { to: string }) | null>(null);
  const [naming, setNaming] = useState("");
  const picked = nameOf(to);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (!contracts || !live) return;
    setDone(null);
    const value = readAmount(amount), target = readAddress(to), whose = target && imitates(target);
    const found: typeof errors = {};
    if (!target) found.to = to.trim() ? "That is not a whole code. Ask them to send it again, or scan it." : "Choose a person, or scan or paste their code.";
    else if (target === address) found.to = "That is your own wallet.";
    else if (whose) found.to = trick(whose);
    else if (target === contracts.token.target) found.to = "That is the dollar contract itself. Money sent there is lost.";
    if (value === null) found.amount = "Enter an amount above zero.";
    else if (value > live.balance) found.amount = `You have ${usd(live.balance)}.`;
    setErrors(found);
    if (found.to || found.amount || value === null || !target) return;
    const left = security && leftToday(security), later = left !== null && value > left;
    setBusy(true);
    try {
      const q = await quote([later
        ? ownCall("queuePayment", [target, value])
        : [String(contracts.token.target), 0n, contracts.token.interface.encodeFunctionData("transfer", [target, value])]]);
      if (value + q.hold > live.balance) {
        const most = live.balance > q.hold ? live.balance - q.hold : 0n;
        setErrors({ amount: q.hold > 0n ? `Keep ${usd(q.hold)} free for the fee. You can send up to ${mrd(most)}.` : `You have ${usd(live.balance)}.` });
      } else setReview({ quote: q, to: target, value, later });
    } catch (error) {
      setErrors({ form: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    const { quote: q, to: target, value, later } = review!;
    const result = await send(q);
    setDone({ ...result, to: target, title: later ? `${usd(value)} can go to ${call(target)} tomorrow` : `Sent ${usd(value)} to ${call(target)}` });
    setReview(null);
    setTo("");
    setAmount("");
    return result;
  }

  return (
    <>
      {/* Gone once the next payment starts, or it would look like that one was sent already. */}
      {done && !to && !amount && (
        <div className="mb-6 space-y-3">
          <Confirmed done={done} />
          {!nameOf(done.to) && <Button kind="quiet" onClick={() => setNaming(done.to)}>Save this person for next time</Button>}
        </div>
      )}
      {naming && <PersonSheet known={naming} onClose={() => setNaming("")} />}
      <form onSubmit={start} noValidate className="space-y-4">
        {picked ? (
          <div className="flex items-center gap-3 rounded-xl border border-line bg-card p-3">
            <Face name={picked} />
            <p className="min-w-0 flex-1 truncate text-lg font-semibold"><span className="block text-sm font-normal text-soft">Sending to</span>{picked}</p>
            <button type="button" onClick={() => setTo("")} className="press min-h-11 px-2 font-semibold text-blue-text">Change</button>
          </div>
        ) : (
          <>
            {people.length > 0 && (
              <fieldset>
                <legend className="mb-1.5 text-sm font-medium">Who gets it?</legend>
                <div className="grid grid-cols-2 gap-2">
                  {people.map((person) => (
                    <button key={person.address} type="button" onClick={() => { setTo(person.address); setErrors({}); }}
                      className="press flex min-h-15 items-center gap-2.5 rounded-xl border border-line bg-card px-3 text-left font-semibold">
                      <Face name={person.name} className="size-9! text-base!" /><span className="truncate">{person.name}</span>
                    </button>
                  ))}
                </div>
              </fieldset>
            )}
            <ScanButton label={people.length ? "Scan someone else's code" : "Scan their code"} onAddress={(found) => { setTo(found); setErrors({}); }} />
            <Field id="send-to" label="Or paste their code" placeholder="0x…" hint="They find it under Get paid." value={to} error={errors.to} onChange={(e) => setTo(e.target.value)} />
          </>
        )}
        <Field id="send-amount" label="Amount in dollars" placeholder="0" hint={live ? `You have ${usd(live.balance)}.` : undefined} inputMode="decimal" enterKeyHint="next" value={amount}
          error={errors.amount} onChange={(e) => setAmount(e.target.value)} />
        {live && <QuickAmounts balance={live.balance} value={amount} onPick={(next) => { setAmount(next); setErrors((now) => ({ ...now, amount: undefined })); }} />}
        {picked && errors.to && <Problem>{errors.to}</Problem>}
        <Button type="submit" busy={busy} disabled={status !== "ready"}>{busy ? "Checking the fee…" : "Continue"}</Button>
        {errors.form && <Problem>{errors.form}</Problem>}
        <SlowHint busy={busy} />
      </form>
      {review && (
        <Review title={review.later ? "Above your daily limit" : `Send ${usd(review.value, 6)}?`} confirm={review.later ? "Schedule" : "Send"} quote={review.quote} onConfirm={confirm} onClose={() => setReview(null)}>
          {review.later && <Row label="Amount">{usd(review.value, 6)}</Row>}
          {review.later && <Row label="When">In one day<span className="block text-sm font-normal text-soft">come back to send it, or cancel it before then</span></Row>}
          <Row label="To">{nameOf(review.to) && <span className="block text-lg font-semibold">{nameOf(review.to)}</span>}<span className="text-sm font-normal break-all text-soft">{review.to}</span></Row>
          {!known(review.to) && (
            <div className="py-3">
              <p className="font-semibold">This is your first payment to {nameOf(review.to) ?? "this person"}</p>
              <p className="mt-1 text-sm text-soft">
                You can&apos;t take it back. Did someone you only know online ask for it, or is someone rushing you? Then stop, and call a person you trust.
              </p>
            </div>
          )}
        </Review>
      )}
    </>
  );
}
