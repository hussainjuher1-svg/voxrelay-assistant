/**
 * Phase R0 — edge policy: security headers, CSP nonce, origin + CSRF checks.
 *
 * Headers added to every response:
 *   Content-Security-Policy (nonce-based script-src, no unsafe-inline scripts)
 *   X-Frame-Options: DENY
 *   X-Content-Type-Options: nosniff
 *   Referrer-Policy: strict-origin-when-cross-origin
 *   Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
 *   Strict-Transport-Security (production only)
 *
 * State-changing requests (POST/PUT/PATCH/DELETE):
 *   - Origin, when present, must match the request host (else 403 cross_origin)
 *   - Sec-Fetch-Site: cross-site  → 403 cross_origin
 *   - Browser-initiated requests must also echo the voxrelay_csrf cookie in
 *     x-csrf-token (double-submit). Non-browser callers (no Sec-Fetch-Site,
 *     no Origin) are allowed so server-to-server and curl tooling still work.
 */
import { NextResponse, type NextRequest } from "next/server";

const CSRF_COOKIE = "voxrelay_csrf";
const CSRF_HEADER = "x-csrf-token";

/** Paths that must never be blocked (health probes, static assets). */
const EXEMPT = new Set(["/api/health", "/favicon.ico", "/icon.svg"]);

function isStateChanging(method: string): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method);
}

function expectedOrigins(req: NextRequest): string[] {
  const host = req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  const list = [`${proto}://${host}`];
  const configured = process.env.APP_ORIGIN;
  if (configured) list.push(configured.replace(/\/$/, ""));
  return list;
}

function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    // Tailwind/next-font inject <style> blocks; styles are not a script vector.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  /* ---- origin + CSRF, state-changing requests only ---- */
  if (isStateChanging(req.method) && !EXEMPT.has(pathname)) {
    const origin = req.headers.get("origin");
    if (origin && !expectedOrigins(req).includes(origin)) {
      return forbidden("cross_origin");
    }
    const site = req.headers.get("sec-fetch-site");
    if (site === "cross-site") return forbidden("cross_origin");

    // Browser-initiated (Sec-Fetch-Site present) must double-post the token.
    if (site) {
      const cookieToken = req.cookies.get(CSRF_COOKIE)?.value ?? "";
      const headerToken = req.headers.get(CSRF_HEADER) ?? "";
      if (!cookieToken || cookieToken !== headerToken) {
        return forbidden("csrf_token_invalid");
      }
    }
  }

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const csp = buildCsp(nonce);

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  // Next reads the nonce from this request header and applies it to its
  // framework/hydration scripts.
  requestHeaders.set("content-security-policy", csp);

  const res = NextResponse.next({ request: { headers: requestHeaders } });

  res.headers.set("Content-Security-Policy", csp);
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  if (process.env.NODE_ENV === "production") {
    res.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  /* ---- CSRF cookie for the browser client (double-submit) ---- */
  if (!req.cookies.get(CSRF_COOKIE)) {
    res.cookies.set(CSRF_COOKIE, crypto.randomUUID().replace(/-/g, ""), {
      path: "/",
      sameSite: "lax",
      httpOnly: false, // the client must be able to echo it in a header
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24 * 30,
    });
  }

  return res;
}

function forbidden(code: string): NextResponse {
  return NextResponse.json(
    { error: { code, message: "Request blocked", retryable: false } },
    { status: 403 },
  );
}

export const config = {
  matcher: [
    // Everything except Next internals and static files.
    "/((?!_next/static|_next/image|favicon.ico|icon.svg).*)",
  ],
};
