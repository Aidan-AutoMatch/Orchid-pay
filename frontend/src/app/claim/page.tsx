import type { Metadata } from "next";
import { Claim } from "@/components/claim";

export const metadata: Metadata = { title: "Claim your money" };

export default function Page() {
  return <Claim />;
}
