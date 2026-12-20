"use client";
// Opens from a payment request's QR code or link. Shows who gets paid and how much, pays, and keeps the receipt.
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { platformFee, splitSale } from "@/lib/fees";
import { mrd, short, usd } from "@/lib/format";
import { RECENT_BLOCKS, findPayment } from "@/lib/payments";
import { invoiceOf, parseRequest, receiptOf, savePayment, savedPayment, type PayRequest, type Receipt } from "@/lib/requests";
import { leftToday } from "@/lib/security";
import { Balance } from "./balance";
import { DeviceGate } from "./devices";
import { Faucet } from "./faucet";
import { trick, usePeople } from "./people";
import { Frame } from "./frame";
import { Review } from "./review";
import { Button, Problem, Row, SaleFees } from "./ui";
import { messageOf, useWallet, type Call, type Quote } from "./wallet";
import { Welcome } from "./welcome";

const storage = () => window.localStorage;

/** A sale's fees as the buyer approves them. The receipt uses the same numbers. */
type Sale = ReturnType<typeof splitSale> & { platformBps: number; coinBps: bigint };
/**
 * How many blocks to search before someone can pay, twelve minutes. A signed payment is refused after ten minutes, so
 * one that this browser sent can only be in the blocks right after it.
 */
const SPAN = 3_600;

const BROKEN = {
  bad: ["We can't read this request", "Part of it may be missing or changed. Ask for a new QR code or link."],
  old: ["This request is too old", "It was made for an earlier test version. Ask for a new QR code or link."],
} as const;

const home = "press flex min-h-13 items-center justify-center rounded-xl font-semibold";

function Paid({ request, receipt, address, burned }: { request: PayRequest; receipt: Receipt; address: string; burned: bigint }) {
  const { call } = usePeople();
  const mine = receipt.payer === address;
  return (
    <div className="space-y-4">
      <div role="status" className="appear rounded-xl border border-line bg-card p-4">
        <h1 className="text-xl font-semibold text-good">{mine ? `You paid ${usd(request.amount)}` : "Already paid"}</h1>
        {!mine && <p className="mt-1 text-sm text-soft">Another wallet paid this request. Nothing was taken from yours.</p>}
        <dl className="mt-2 divide-y divide-line">
          <Row label="To">{call(request.to)}</Row>
          <Row label="Amount">{usd(request.amount, 6)}</Row>
          {receipt.platform && <Row label="Platform fee">{usd(BigInt(receipt.platform), 6)}<span className="block text-sm font-normal text-soft">paid by the seller, out of the price</span></Row>}
          <Row label="Receipt">{short(receipt.tx)}</Row>
        </dl>
      </div>
      <Link href="/" className={`${home} bg-blue text-white`}>Open your wallet</Link>
    </div>
  );
}

export function Pay() {
  const { status, address, config, contracts, live, security, device, quote, send } = useWallet();
  const { call, imitates } = usePeople();
  const [hash, setHash] = useState<string | null>(null);
  const [request, setRequest] = useState<ReturnType<typeof parseRequest> | undefined>();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [checked, setChecked] = useState(false);
  const [terms, setTerms] = useState<{ fee: bigint; burn: bigint } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<(Quote & { sale?: Sale }) | null>(null);

  useEffect(() => {
    const read = () => setHash(window.location.hash); // also runs when another link is pasted into this tab
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  const token = config?.contracts.token.address, deployment = config?.deployedAt;
  useEffect(() => {
    if (hash === null || !token || !deployment) return;
    const next = parseRequest(hash, token);
    setRequest(next);
    setReceipt(next && next !== "old" ? savedPayment(storage, deployment, next.id)?.receipt ?? null : null);
    setChecked(false);
    setReview(null);
    setError("");
  }, [hash, token, deployment]);

  const wanted = request && request !== "old" ? request : null;

  /** Asks the chain whether this is paid, so a slow answer or a reopened link never leads to a second payment. */
  const check = useCallback(async (): Promise<boolean> => {
    if (!wanted || !contracts || !config) return false;
    const before = savedPayment(storage, config.deployedAt, wanted.id);
    if (before?.receipt) {
      setReceipt(before.receipt);
      return true;
    }
    // A transfer to a friend names no request, so it counts only after this browser tried to pay this one.
    if (wanted.kind === "shop" || before) {
      const newest = await contracts.token.runner!.provider!.getBlockNumber();
      const since = before ? await findPayment(contracts, wanted, address, before.block + 1, Math.min(before.block + SPAN, newest)) : undefined;
      const found = since ?? (wanted.kind === "shop"
        ? await findPayment(contracts, wanted, address, Math.max(config.startBlock, newest - SPAN + 1), newest)
        : undefined);
      if (found) {
        const next = receiptOf(found, wanted.amount);
        savePayment(storage, config.deployedAt, wanted.id, { block: before?.block ?? found.block, receipt: next });
        setReceipt(next);
        setReview(null);
        return true;
      }
    }
    return false;
  }, [wanted, contracts, config, address]);

  useEffect(() => {
    if (!wanted || receipt || checked) return;
    let timer: ReturnType<typeof setTimeout>, stopped = false;
    const look = () => void check().then(() => { if (!stopped) setChecked(true); }, () => { if (!stopped) timer = setTimeout(look, 2_000); });
    look();
    return () => { stopped = true; clearTimeout(timer); };
  }, [check, wanted, receipt, checked]);

  // Older blocks take longer, so they are searched while the person reads the page.
  useEffect(() => {
    if (wanted?.kind !== "shop" || !contracts || !config || !checked || receipt) return;
    let stopped = false;
    void (async () => {
      const newest = await contracts.token.runner!.provider!.getBlockNumber() - SPAN;
      const found = await findPayment(contracts, wanted, address, Math.max(config.startBlock, newest + SPAN - RECENT_BLOCKS), newest);
      if (!found || stopped) return;
      const next = receiptOf(found, wanted.amount);
      savePayment(storage, config.deployedAt, wanted.id, { block: found.block, receipt: next });
      setReceipt(next);
      setReview(null);
    })().catch(() => {}); // the newest blocks were checked already
    return () => { stopped = true; };
  }, [wanted, contracts, config, address, checked, receipt]);

  useEffect(() => {
    if (wanted?.kind !== "shop" || !contracts || terms) return;
    let timer: ReturnType<typeof setTimeout>, stopped = false;
    const look = () => void Promise.all([contracts.router.feeBps(), contracts.router.burnBps()])
      .then(([fee, burn]: bigint[]) => { if (!stopped) setTerms({ fee, burn }); }, () => { if (!stopped) timer = setTimeout(look, 2_000); });
    look();
    return () => { stopped = true; clearTimeout(timer); };
  }, [wanted, contracts, terms]);

  // Worked out in the same order as the contract, so the rounding is the same.
  const burned = receipt && terms ? (BigInt(receipt.fee) * terms.burn) / 10_000n : 0n;

  async function start() {
    if (!wanted || !contracts || !live) return;
    setError("");
    const { amount, to, id, kind } = wanted, whose = imitates(to);
    if (whose) return setError(trick(whose));
    if (amount > live.balance) return setError(`You have ${usd(live.balance)}. This costs ${mrd(amount)}.`);
    const left = security && leftToday(security);
    if (left !== null && amount > left) {
      return setError(`Your daily limit leaves ${usd(left)} for today. You can change the limit in your wallet.`);
    }
    setBusy(true);
    try {
      if (await check()) return;
      const { token, router } = contracts;
      const transfer = (who: string, value: bigint): Call => [String(token.target), 0n, token.interface.encodeFunctionData("transfer", [who, value])];
      let calls: Call[] = [transfer(to, amount)], sale: Sale | undefined;
      if (kind === "shop") {
        const { treasury, bps } = platformFee(), coinBps: bigint = await contracts.router.feeBps();
        sale = { ...splitSale(amount, bps, coinBps), platformBps: bps, coinBps };
        // One batch, so either the seller and the platform are both paid or nothing happens. The approval is for the
        // exact amount and the purchase uses all of it. The wallet refuses to leave one open.
        calls = [
          ...(sale.feeAmount > 0n ? [transfer(treasury, sale.feeAmount)] : []),
          [String(token.target), 0n, token.interface.encodeFunctionData("approve", [router.target, sale.routed])],
          [String(router.target), 0n, router.interface.encodeFunctionData("pay", [to, sale.routed, invoiceOf(id)])],
        ];
      }
      const q = await quote(calls);
      if (amount + q.hold > live.balance) setError(`You need ${usd(amount + q.hold)} free, to cover the price and the network fee. You have ${mrd(live.balance)}.`);
      else setReview({ ...q, sale });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    const { id } = wanted!, { sale } = review!;
    const earlier = savedPayment(storage, deployment!, id)?.block;
    const block = earlier !== undefined && live!.block - earlier < SPAN ? earlier : live!.block; // an earlier try may still arrive
    savePayment(storage, deployment!, id, { block }); // before sending, so a lost answer can be looked up later
    try {
      const result = await send(review!);
      const next: Receipt = { tx: result.hash, block: result.block, payer: address, fee: String(sale?.coinFee ?? 0n), ...(sale && { platform: String(sale.feeAmount) }) };
      savePayment(storage, deployment!, id, { block, receipt: next });
      setReceipt(next);
      setReview(null);
      return result;
    } catch (e) {
      await check().catch(() => false); // it may have gone through anyway
      throw e;
    }
  }

  let body;
  if (request === null || request === "old") {
    const [title, text] = BROKEN[request ?? "bad"];
    body = (
      <>
        <h1 className="text-2xl font-semibold">{title}</h1>
        <p className="mt-2 text-soft">{text}</p>
        <Link href="/" className={`${home} mt-6 border border-line bg-card`}>Open your wallet</Link>
      </>
    );
  } else if (wanted && receipt) {
    body = <Paid request={wanted} receipt={receipt} address={address} burned={burned} />;
  } else if (wanted) {
    const own = wanted.to === address, blocked = device?.state === "waiting" || device?.state === "unknown";
    body = (
      <>
        <h1 className="text-2xl font-semibold">Pay {usd(wanted.amount, 6)}</h1>
        <dl className="mb-6 mt-3 divide-y divide-line">
          <Row label="To">{call(wanted.to)}</Row>
          <Row label="For">{wanted.kind === "shop" ? "A purchase" : "A friend"}</Row>
        </dl>
        {status === "none" ? (
          <>
            <p className="mb-4 text-soft">Create a free wallet to pay. It takes a few seconds.</p>
            <Welcome />
          </>
        ) : own ? (
          <p className="font-medium">This is your own request. Show the code to the person who pays.</p>
        ) : (
          <>
            <DeviceGate />
            {blocked
              ? <p className="text-sm text-soft">Is your wallet on your Home Screen? Open it there and tap Scan to pay.</p>
              : <>
                {live && live.balance < wanted.amount && <Faucet />}
                <Button kind={live && live.balance < wanted.amount ? "quiet" : "main"} busy={busy} disabled={status !== "ready" || !checked || (wanted.kind === "shop" && !terms)} onClick={start}>
                  {busy ? "Checking the fee…" : "Continue"}
                </Button>
              </>}
          </>
        )}
        {error && <Problem>{error}</Problem>}
        <p className="mt-4 text-sm text-soft">Check the amount with the person you are paying. A payment cannot be undone.</p>
      </>
    );
  } else if (typeof status !== "object") {
    body = <p role="status" className="text-soft">Opening the request…</p>;
  }
  return (
    <Frame top={<Balance brief />}>
      {body}
      {review && wanted && (
        <Review title={wanted.kind === "shop" ? "Pay for your purchase" : "Pay your friend"} confirm="Pay" quote={review} onConfirm={confirm} onClose={() => setReview(null)}>
          <Row label="Amount">{usd(wanted.amount, 6)}</Row>
          {review.sale && <SaleFees {...review.sale} />}
          <Row label="To"><span className="text-sm break-all">{wanted.to}</span></Row>
        </Review>
      )}
    </Frame>
  );
}
