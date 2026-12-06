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
 * Cookie/CSP scheme rules (R1-HARDEN):
 *   production → the CSRF cookie is always Secure and the CSP always carries
 *                upgrade-insecure-requests, whatever scheme the last hop used
 *                (TLS usually ends at the proxy, so the request looks like http)
 *   development → both follow the scheme the BROWSER actually used, so an http
 *                preview keeps working (a Secure cookie on http is dropped and
 *                every double-submit would fail)
 *
 * State-changing requests (POST/PUT/PATCH/DELETE):
 *   - Origin, when present, must match the request host (else 403 cross_origin)
 *   - Sec-Fetch-Site: cross-site  → 403 cross_origin
 *   - Browser-initiated requests must also echo the voxrelay_csrf cookie in
 *     x-csrf-token (double-submit). Non-browser callers (no Sec-Fetch-Site,
 *     no Origin) are allowed so server-to-server and curl tooling still work.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  checkOrigin,
  isProductionEnv,
  requestIsHttps,
  secureTransport,
} from "@/server/http/origin";

const CSRF_COOKIE = "voxrelay_csrf";
const CSRF_HEADER = "x-csrf-token";

/** Paths that must never be blocked (health probes, static assets). */
const EXEMPT = new Set(["/api/health", "/favicon.ico", "/icon.svg"]);

function isStateChanging(method: string): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method);
}

/** R1-FIX: origin policy lives in src/server/http/origin.ts (proxy-aware). */
function originVerdict(req: NextRequest) {
  return checkOrigin({
    origin: req.headers.get("origin"),
    host: req.headers.get("host"),
    forwardedHost: req.headers.get("x-forwarded-host"),
    forwardedProto: req.headers.get("x-forwarded-proto"),
    protocol: req.nextUrl.protocol.replace(":", ""),
  });
}

function expectedOrigins(req: NextRequest): string[] {
  const host = req.headers.get("host") ?? "";
  const forwarded = req.headers.get("x-forwarded-host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  return [
    `${proto}://${host}`,
    forwarded ? `${proto}://${forwarded}` : "",
    ...(process.env.APP_ORIGINS ?? process.env.APP_ORIGIN ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  ].filter(Boolean);
}

/** `secure` = the response will be treated as a secure context (see above). */
function buildCsp(nonce: string, secure = true): string {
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
    // production always sends it; in development a plain-http preview would
    // otherwise rewrite every subresource to https and break the page
    ...(secure ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  /* ---- origin + CSRF, state-changing requests only ---- */
  if (isStateChanging(req.method) && !EXEMPT.has(pathname)) {
    const verdict = originVerdict(req);
    if (!verdict.allowed) {
      return reject(req, "cross_origin", {
        expected: expectedOrigins(req),
        reason: verdict.reason,
      });
    }
    const site = req.headers.get("sec-fetch-site");
    if (site === "cross-site") return reject(req, "cross_origin", { reason: "sec-fetch-site" });

    // Browser-initiated (Sec-Fetch-Site present) must double-post the token.
    if (site) {
      const cookieToken = req.cookies.get(CSRF_COOKIE)?.value ?? "";
      const headerToken = req.headers.get(CSRF_HEADER) ?? "";
      if (!cookieToken || cookieToken !== headerToken) {
        return reject(req, "csrf_token_invalid", {
          cookieMatchesHeader: cookieToken === headerToken,
        });
      }
    }
  }

  const https = isHttpsRequest(req);
  // production never relaxes: secure cookie + upgrade-insecure-requests always
  const secure = secureTransport({ https });
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const csp = buildCsp(nonce, secure);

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
  if (isProductionEnv()) {
    res.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  /* ---- CSRF cookie for the browser client (double-submit) ---- */
  if (!req.cookies.get(CSRF_COOKIE)) {
    res.cookies.set(CSRF_COOKIE, crypto.randomUUID().replace(/-/g, ""), {
      ...csrfCookieOptions(secure),
      maxAge: 60 * 60 * 24 * 30,
    });
  }

  return res;
}

function csrfCookieOptions(secure: boolean) {
  return {
    path: "/",
    sameSite: "lax" as const,
    httpOnly: false, // the client must be able to echo it in a header
    // R1-FIX: scheme the BROWSER used, not NODE_ENV — a Secure cookie on an
    // http preview is silently dropped, and then every double-submit fails.
    secure,
  };
}

function isHttpsRequest(req: NextRequest): boolean {
  return requestIsHttps({
    forwardedProto: req.headers.get("x-forwarded-proto"),
    protocol: req.nextUrl.protocol.replace(":", ""),
  });
}

/** Diagnostic: one line per rejected request (no bodies, no PII). */
function reject(req: NextRequest, code: string, detail: Record<string, unknown>): NextResponse {
  const line = {
    event: "request.blocked",
    code,
    path: req.nextUrl.pathname,
    method: req.method,
    host: req.headers.get("host"),
    forwardedHost: req.headers.get("x-forwarded-host"),
    forwardedProto: req.headers.get("x-forwarded-proto"),
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    hasCsrfCookie: Boolean(req.cookies.get(CSRF_COOKIE)?.value),
    hasCsrfHeader: Boolean(req.headers.get(CSRF_HEADER)),
    ...detail,
  };
  // always visible: a blocked request is a bug or an attack, never routine
  console.warn(JSON.stringify({ ts: new Date().toISOString(), ...line }));
  const res = forbidden(code, typeof detail.reason === "string" ? detail.reason : undefined);
  // a rejected browser request must still come back with a usable CSRF cookie,
  // otherwise the client's one retry is guaranteed to fail as well
  if (!req.cookies.get(CSRF_COOKIE)) {
    res.cookies.set(
      CSRF_COOKIE,
      crypto.randomUUID().replace(/-/g, ""),
      { ...csrfCookieOptions(secureTransport({ https: isHttpsRequest(req) })), maxAge: 60 * 60 * 24 * 30 },
    );
  }
  return res;
}

/**
 * The reason is part of the response on purpose: a blocked request is either an
 * attack or a misconfiguration, and "cross_origin" alone told the R1-FIX
 * operator nothing. It names the rule, not the allowlist contents.
 */
function forbidden(code: string, reason?: string): NextResponse {
  return NextResponse.json(
    { error: { code, message: "Request blocked", retryable: false, ...(reason ? { reason } : {}) } },
    { status: 403 },
  );
}

export const config = {
  matcher: [
    // Everything except Next internals and static files.
    "/((?!_next/static|_next/image|favicon.ico|icon.svg).*)",
  ],
};
