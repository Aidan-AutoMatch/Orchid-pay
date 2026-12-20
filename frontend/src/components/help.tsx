"use client";
import type { ReactNode } from "react";
import { TextSizePicker } from "./text-size";

const ANSWERS: [question: string, answer: ReactNode][] = [
  ["What is this app?", "It lets you send money to anyone with a link, in dollars. This is a test version, so the money is play money and you can't lose anything of value."],
  ["How do I send money?", <>Tap <b>Send</b>. The easy way is <b>Send via link</b>: type an amount, then text or email the link to someone. They tap it to collect the money. If you saved the person, tap their name instead.</>],
  ["How do I get money?", <>Tap <b>Get paid</b>. Let the other person scan the square code, or send them your link.</>],
  ["Can I take a payment back?", "Not if it went to a person's wallet, so check the name and the amount before you confirm. If nobody collects a link in time, you can get that money back under Send."],
  ["What does it cost?", "Sending money to people is free, up to 10 times a day. After that there is a small network fee. When you buy something, you pay the price and a small network fee, and the seller pays about 1.3%. You always see the fee before you confirm."],
  ["What if I lose my phone?", <>Your wallet may still open on a new phone with the same Apple or Google account. To be safe, open <b>Settings</b> and set up recovery words. Write them on paper and keep the paper at home.</>],
  ["Do I need a password?", "No. You use Face ID, your fingerprint or your phone's screen lock."],
];

export function Help() {
  return (
    <>
      <TextSizePicker />
      <section className="mt-8 rounded-xl border-2 border-bad p-4">
        <h2 className="text-lg font-semibold">Is it a scam? Stop if someone:</h2>
        <ul className="mt-2 list-disc space-y-2 pl-5">
          <li>asks for your recovery words. Nobody honest ever needs them.</li>
          <li>says you must pay first to get money out.</li>
          <li>promises to double your money.</li>
          <li>rushes you, or tells you to keep it secret.</li>
          <li>only knows you online, and asks for money.</li>
        </ul>
        <p className="mt-3 font-medium">Not sure? Don&apos;t send anything. Call someone you trust first.</p>
      </section>
      <section className="mt-8">
        <h2 className="text-lg font-semibold">Questions</h2>
        <div className="mt-2 divide-y divide-line">
          {ANSWERS.map(([question, answer]) => (
            <details key={question} className="group">
              <summary className="flex min-h-15 cursor-pointer list-none items-center justify-between gap-3 py-2 font-medium [&::-webkit-details-marker]:hidden">
                {question}
                <svg viewBox="0 0 24 24" className="size-5 shrink-0 text-soft group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </summary>
              <p className="pb-4 text-soft">{answer}</p>
            </details>
          ))}
        </div>
      </section>
    </>
  );
}
