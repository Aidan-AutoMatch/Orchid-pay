import type { Metadata, Viewport } from "next";
import { Hanken_Grotesk } from "next/font/google";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { OfflinePage } from "@/components/install";
import { TextSize } from "@/components/text-size";
import { WalletProvider } from "@/components/wallet";
import "./globals.css";

const hanken = Hanken_Grotesk({ subsets: ["latin"], variable: "--font-hanken" });

export const metadata: Metadata = {
  title: "Orchid",
  description: "Send money to anyone with a link. Test version with play money.",
  applicationName: "Orchid",
  appleWebApp: { capable: true, title: "Orchid", statusBarStyle: "default" },
  formatDetection: { telephone: false, address: false, email: false },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#0b0b0c" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0b0c" },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection(); // each visit needs its own number in the security policy, so pages are never prebuilt
  return (
    <html lang="en" className={hanken.variable}>
      <body className="font-sans antialiased">
        <TextSize />
        <OfflinePage />
        <WalletProvider>{children}</WalletProvider>
      </body>
    </html>
  );
}
