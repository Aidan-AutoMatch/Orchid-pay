"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Wallet } from "ethers";
import { mrd, usd } from "@/lib/format";
import { saveInviter } from "@/lib/invites";
import { parseLink } from "@/lib/links";
import type { Confirmation, LinkClaim } from "@/lib/types";
import { CLAIM_TYPES, claimDomain } from "@/lib/userop";
import { InvitedNote } from "./invites";
import { Balance } from "./balance";
import { Frame } from "./frame";
import { Button, Confirmed, FREE, Problem, type Done } from "./ui";
import { api, messageOf, useWallet } from "./wallet";
import { Welcome } from "./welcome";

type Info = { state: "missing" | "open" | "claimed" | "refunded" | "expired"; amount: bigint; expiresAt: number };

const CLOSED = {
  missing: ["We can't find this link", "Part of it may be missing, or it may be from an older test. Ask the sender for a new one."],
  claimed: ["Already claimed", "The money in this link has been collected. Each link works once."],
  refunded: ["Sent back", "Nobody claimed this link in time, so the money went back to the sender."],
  expired: ["This link has expired", "The money can only go back to the sender now. Ask them for a new link."],
} as const;

export function Claim() {
  const { status, address, config, contracts, live, refresh } = useWallet();
  const [link, setLink] = useState<{ sender: string; key: Wallet } | null | undefined>();
  const [info, setInfo] = useState<Info | null>(null);
  const [gift, setGift] = useState(0n);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);

  useEffect(() => {
    const read = () => { // also runs when another link is pasted into this tab
      setLink(parseLink(window.location.hash));
      setInfo(null);
      setDone(null);
      setError("");
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  const check = useCallback(async () => {
    if (!link || !contracts) return;
    const row = await contracts.links.links(link.sender, link.key.address);
    const states = ["missing", "open", "claimed", "refunded"] as const;
    const expiresAt = Number(row.expiresAt);
    const state = states[Number(row.status)];
    setInfo({ state: state === "open" && expiresAt <= Date.now() / 1000 ? "expired" : state, amount: row.amount, expiresAt });
  }, [link, contracts]);
  const block = live?.block;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    // Without a wallet there are no new blocks to trigger another look, so a failed read tries again by itself.
    const look = () => void check().catch(() => { timer = setTimeout(look, 2_000); });
    look();
    return () => clearTimeout(timer);
  }, [check, block]);

  // A new person sees the gift before they make a wallet. One who already pays with Orchid gets none.
  const open = info?.state === "open" && !!config?.contracts.referrals;
  useEffect(() => {
    if (!open || !link) return;
    let stopped = false;
    setGift(0n);
    api<{ amount: string }>("/api/welcome", { sender: link.sender, destination: address || undefined })
      .then(({ amount }) => { if (!stopped) setGift(BigInt(amount)); }, () => {});
    return () => { stopped = true; };
  }, [open, link, address]);

  async function claim() {
    if (!link || !config || !info) return;
    setBusy(true);
    setError("");
    const started = performance.now();
    try {
      const message: LinkClaim = {
        sender: link.sender, claimAddress: link.key.address, destination: address, relayer: config.accounts.relayer, minBonus: "0",
      };
      const signature = await link.key.signTypedData(claimDomain(config.contracts.links.address, config.chainId), CLAIM_TYPES, message);
      const isNew = (await contracts!.token.runner!.provider!.getCode(address)) === "0x";
      const result = await api<Confirmation>("/api/relay", { type: "claim", claim: message, signature });
      setDone({ ...result, title: `${usd(info.amount + BigInt(result.bonus ?? 0))} is in your wallet`, ms: performance.now() - started });
      if (isNew && config.contracts.referrals) saveInviter(() => window.localStorage, config.deployedAt, link.sender); // whoever sent it brought them here
      window.history.replaceState(null, "", "/claim"); // the key is spent, so drop it from the address bar
      await refresh();
    } catch (e) {
      setError(messageOf(e));
      await check().catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  let body;
  if (done) {
    body = (
      <div className="space-y-4">
        <Confirmed done={done} />
        {BigInt(done.bonus ?? 0) > 0n && <p className="text-soft">That includes a {usd(BigInt(done.bonus!))} welcome gift.</p>}
        <InvitedNote />
        <Link href="/" className="press flex min-h-13 items-center justify-center rounded-xl bg-blue font-semibold text-white">Open your wallet</Link>
      </div>
    );
  } else if (link === null || (info && info.state !== "open")) {
    const [title, text] = CLOSED[info && info.state !== "open" ? info.state : "missing"];
    body = (
      <>
        <h1 className="text-2xl font-semibold">{title}</h1>
        <p className="mt-2 text-soft">{text}</p>
        <Link href="/" className="press mt-6 flex min-h-13 items-center justify-center rounded-xl border border-line bg-card font-semibold">Open your wallet</Link>
      </>
    );
  } else if (info) {
    body = (
      <>
        <h1 className="text-2xl font-semibold">Someone sent you {usd(info.amount)}</h1>
        <p className="mb-6 mt-2 text-soft">
          {status === "none" ? "Create a free wallet to collect it. It takes a few seconds." : "Tap below to add it to your wallet."}
        </p>
        <p className="mb-6 font-medium">Fee: {FREE}</p>
        {gift > 0n && (
          <p className="mb-6 rounded-xl border border-line bg-card p-4">
            <span className="font-semibold text-good">Plus a {usd(gift)} welcome gift</span>
            <span className="mt-1 block text-sm text-soft">For people who are new to Orchid.</span>
          </p>
        )}
        {status === "none"
          ? <Welcome />
          : <Button busy={busy} disabled={status !== "ready"} onClick={claim}>{busy ? "Claiming…" : `Claim ${usd(info.amount)}`}</Button>}
        {error && <Problem>{error}</Problem>}
        <p className="mt-4 text-sm text-soft">
          Claim before {new Date(info.expiresAt * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}.
          Anyone with this link can take it first.
        </p>
      </>
    );
  } else if (typeof status !== "object") {
    body = <p role="status" className="text-soft">Checking your link…</p>;
  }
  return <Frame top={<Balance brief />}>{body}</Frame>;
}
