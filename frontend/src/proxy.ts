// The wallet's main defence against injected code. Only scripts that carry this visit's random number may run, and the
// page may talk only to this server and the chain. A script that got in some other way could not load or send anything.
import { NextResponse, type NextRequest } from "next/server";

const CHAIN = process.env.MERIDIAN_NETWORK === "baseSepolia" ? "https://sepolia.base.org" : "http://127.0.0.1:8545";
const DEVELOPMENT = process.env.NODE_ENV === "development";

export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${DEVELOPMENT ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${DEVELOPMENT ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' ${CHAIN}${DEVELOPMENT ? " ws:" : ""}`,
    "manifest-src 'self'",
    "worker-src 'self'", // only for the offline page, public/sw.js
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy); // Next.js reads the number from here
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = { matcher: ["/((?!api/|_next/static|_next/image|icon.svg|offline.html).*)"] };
