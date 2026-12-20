import type { Metadata } from "next";
import { Pay } from "@/components/pay";

export const metadata: Metadata = { title: "Pay with Orchid" };

export default function Page() {
  return <Pay />;
}
