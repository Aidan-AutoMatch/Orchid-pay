import type { Metadata } from "next";
import { Join } from "@/components/invites";

export const metadata: Metadata = { title: "You're invited to Orchid" };

export default function Page() {
  return <Join />;
}
