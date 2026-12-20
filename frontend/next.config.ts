import type { NextConfig } from "next";

const config: NextConfig = {
  turbopack: { root: __dirname },
  // The API routes read these files while running, so a hosted build must include them.
  outputFileTracingIncludes: { "/api/*": ["./src/contracts/*.json"] },
  headers: async () => [
    {
      // This page is shown from a saved copy, so it cannot use the random number in the normal policy (src/proxy.ts).
      source: "/offline.html",
      headers: [{
        key: "Content-Security-Policy",
        value: "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      }],
    },
    {
      source: "/:path*",
      headers: [
        { key: "X-Frame-Options", value: "DENY" }, // another site must not be able to frame the wallet
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
        { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        {
          key: "Permissions-Policy",
          value: "publickey-credentials-get=(self), publickey-credentials-create=(self), camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
        },
      ],
    },
  ],
};

export default config;
