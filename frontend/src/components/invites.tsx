"use client";
// Inviting friends: the link to share, what each friend has earned you, and the page a friend lands on.
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { mrd, short, usd } from "@/lib/format";
import { MIN_CLAIM, forgetInviter, inviteUrl, nextClaim, parseInvite, saveInviter, savedInviter, type FriendRow } from "@/lib/invites";
import { Balance } from "./balance";
import { Frame } from "./frame";
import { InstallCard } from "./install";
import { QrCode } from "./qr";
import { Review } from "./review";
import { Button, Confirmed, CopyButton, Problem, Row, type Done } from "./ui";
import { messageOf, useWallet, type Quote } from "./wallet";
import { Welcome } from "./welcome";

const storage = () => window.localStorage;
const REFRESH_MS = 30_000;
const SHOWN = 100; // friends, newest first

/** What being invited means, with a way out. Shown until the first payment records it. */
export function InvitedNote({ className = "" }: { className?: string }) {
  const { config, contracts, address, live } = useWallet();
  const [inviter, setInviter] = useState<string | null>(null);
  const deployment = config?.deployedAt, block = live?.block;
  useEffect(() => {
    if (!deployment || !contracts) return;
    const { referrals } = contracts;
    const saved = referrals ? savedInviter(storage, deployment) : null;
    if (!referrals || !saved || !address) return setInviter(saved);
    let stopped = false;
    referrals.canJoin(address, saved).then((can: boolean) => { if (!stopped) setInviter(can ? saved : null); }, () => {});
    return () => { stopped = true; };
  }, [deployment, contracts, address, block]);
  if (!inviter) return null;
  return (
    <div className={`rounded-xl border border-line bg-card p-4 text-sm ${className}`}>
      <p className="font-semibold">Invited by {short(inviter)}</p>
      <p className="mt-1 text-soft">
        They get a small share of the fees that sellers pay when you buy from them. Your first payment records this, which
        adds a little to its network fee. Anyone can see it on the chain.
      </p>
      <button type="button" className="press -ml-1 mt-1 min-h-11 px-1 font-semibold text-blue-text"
        onClick={() => { forgetInviter(storage, deployment!); setInviter(null); }}>Remove the invite</button>
    </div>
  );
}

export function Join() {
  const { status, config } = useWallet();
  const [bad, setBad] = useState(false);
  const [ready, setReady] = useState(false);
  const token = config?.contracts.token.address, deployment = config?.deployedAt, invitesOn = !!config?.contracts.referrals;
  useEffect(() => {
    if (!token || !deployment) return;
    const read = () => {
      const inviter = parseInvite(window.location.hash, token);
      setBad(!inviter);
      if (inviter && invitesOn) saveInviter(storage, deployment, inviter);
      setReady(true);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [token, deployment, invitesOn]);
  const home = "press mt-6 flex min-h-13 items-center justify-center rounded-xl bg-blue font-semibold text-white";
  return (
    <Frame top={<Balance />}>
      {!ready ? typeof status !== "object" && <p role="status" className="text-soft">Opening your invite…</p> : bad ? (
        <>
          <h1 className="text-2xl font-semibold">We can&apos;t read this invite</h1>
          <p className="mt-2 text-soft">Part of it may be missing. Ask your friend for a new link.</p>
          <Link href="/" className={home}>Open Orchid</Link>
        </>
      ) : (
        <>
          <h1 className="text-2xl font-semibold">You&apos;re invited to Orchid</h1>
          <p className="mt-2 text-soft">Money you can send like a message, with Face ID instead of a password.</p>
          <InvitedNote className="mt-5" />
          {status === "none" ? (
            <div className="mt-6">
              <InstallCard className="mb-6" invited={invitesOn} />
              <Welcome />
            </div>
          ) : <Link href="/" className={home}>Open your wallet</Link>}
        </>
      )}
    </Frame>
  );
}

export function Invites() {
  const { status, address, config, contracts, live, device, quote, send } = useWallet();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<FriendRow[]>([]);
  const [total, setTotal] = useState(0n);
  const [stuck, setStuck] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ quote: Quote; amount: bigint } | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const readAt = useRef(0);
  const block = live?.block;

  const read = useCallback(async () => {
    if (!contracts?.referrals || !address) return;
    const { referrals, token } = contracts;
    const [count, list, safe, pot] = await Promise.all([
      referrals.friendCount(address), referrals.statement(address, 0, SHOWN), referrals.settingsAreSafe(), token.balanceOf(referrals.target),
    ]);
    const next: FriendRow[] = [...list].map(({ friend, ready, growing, lastEpoch }) => ({ friend, ready, growing, lastEpoch }));
    setTotal(count);
    setRows(next);
    setStuck(!safe ? "Invite rewards are paused, because the seller fee settings changed. They wait for you."
      : pot < nextClaim(next).amount ? "The reward pot is empty right now. Your rewards wait until it is filled again." : "");
  }, [contracts, address]);
  useEffect(() => { readAt.current = 0; setRows([]); setTotal(0n); setDone(null); }, [read]);
  useEffect(() => {
    if (block === undefined || Date.now() - readAt.current < REFRESH_MS) return;
    readAt.current = Date.now();
    read().catch(() => { readAt.current = 0; });
  }, [read, block]);

  const referrals = contracts?.referrals;
  if (status !== "ready" || !config || !referrals) return null;
  const url = inviteUrl(window.location.origin, config.contracts.token.address, address);
  const share = () => navigator.share({ title: "Orchid", text: "Try Orchid with me", url }).catch(() => {});
  const ready = rows.reduce((sum, row) => sum + row.ready, 0n), growing = rows.reduce((sum, row) => sum + row.growing, 0n);
  const blocked = device?.state === "waiting" || device?.state === "unknown";

  async function collect() {
    const { friends, amount } = nextClaim(rows);
    setBusy(true);
    setError("");
    setDone(null);
    try {
      setReview({ amount, quote: await quote([[String(referrals!.target), 0n, referrals!.interface.encodeFunctionData("claim", [address, friends])]]) });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    const { quote: q, amount } = review!;
    const result = await send(q, true);
    setDone({ ...result, title: `${usd(amount)} from your invites` });
    setReview(null);
    await read().catch(() => {});
    return result;
  }

  return (
    <section className="mt-10">
      <h2 className="font-semibold">Invite a friend</h2>
      <p className="mt-1 text-sm text-soft">
        When a new friend buys from sellers, you get 10% of the MRD their purchases burn, for 12 months. It is a small
        thank-you: about 0.15 MRD for every 1,000 they spend. If you share your link publicly, say that you earn from it.
      </p>
      {open ? (
        <div className="appear mt-4 space-y-4">
          <QrCode text={url} label="QR code with your invite link" />
          <div className="flex gap-3">
            <CopyButton text={url} label="Copy link" className="min-h-13 flex-1 rounded-xl bg-blue font-semibold text-white" />
            {typeof navigator.share === "function" && <Button kind="quiet" className="flex-1" onClick={share}>Share</Button>}
          </div>
          <Button kind="quiet" onClick={() => setOpen(false)}>Hide</Button>
        </div>
      ) : <Button kind="quiet" className="mt-4" onClick={() => setOpen(true)}>Show my invite link</Button>}
      {total > 0n && (
        <>
          <dl className="mt-4 divide-y divide-line">
            <Row label="Friends who joined">{String(total)}</Row>
            <Row label="This month, so far">{usd(growing, 4)}</Row>
            <Row label="Ready to collect">{usd(ready, 4)}</Row>
          </dl>
          {stuck && ready > 0n ? <p className="mt-2 text-sm text-soft">{stuck}</p>
            : ready >= MIN_CLAIM ? <Button className="mt-3" busy={busy} disabled={blocked} onClick={collect}>{busy ? "Checking the fee…" : "Collect"}</Button>
              : <p className="mt-2 text-sm text-soft">Each month closes after 30 days. You can collect from {usd(MIN_CLAIM)}, so the network fee doesn&apos;t eat it.</p>}
        </>
      )}
      {error && <Problem>{error}</Problem>}
      {done && <div className="mt-4"><Confirmed done={done} /></div>}
      {review && (
        <Review title="Collect invite rewards" confirm="Collect" quote={review.quote} onConfirm={confirm} onClose={() => setReview(null)}>
          <Row label="You receive">{usd(review.amount, 6)}</Row>
        </Review>
      )}
    </section>
  );
}
