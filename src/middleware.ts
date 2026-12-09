/**
 * Phase R0 — edge policy: security headers, CSP nonce, origin + CSRF checks.
 *
 * Headers added to every response:
 *   Content-Security-Policy (nonce-based script-src, no unsafe-inline scripts)
 *   X-Frame-Options: DENY
 *   X-Content-Type-Options: nosniff
 *   Referrer-Policy: strict-origin-when-cross-origin
 *   Permissions-Policy: camera=(), microphone=(self), geolocation=(), payment=()
 *     `microphone=(self)` is deliberate: dictation runs in this origin only
 *     (the browser does the recognition; no audio ever leaves the page). Denying
 *     it outright — as this header did — made the microphone button impossible
 *     to use no matter what the person allowed.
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
 *   - Browser-initiated requests must present a SIGNED CSRF token in
 *     x-csrf-token (see src/server/http/csrf.ts). The token is issued in the
 *     document (<meta name="csrf-token">) and in the voxrelay_csrf cookie, so a
 *     client keeps working when either one is missing; a token that fails its
 *     signature is answered with a fresh one, cookie and header both. Non-browser
 *     callers (no Sec-Fetch-Site, no Origin) are allowed so server-to-server and
 *     curl tooling still work.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  checkOrigin,
  isProductionEnv,
  requestIsHttps,
  secureTransport,
} from "@/server/http/origin";
import {
  CSRF_COOKIE,
  CSRF_HEADER,
  CSRF_MAX_AGE,
  issueCsrfToken,
  verifyCsrfToken,
} from "@/server/http/csrf";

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

/**
 * `secure` = the response will be treated as a secure context (see above).
 * `dev`    = `next dev` is serving, so the bundles carry eval-based source maps.
 *
 * The `dev` flag fixes a total-failure bug: `next dev` emits `eval(...)` in every
 * client chunk (171 occurrences in `main-app.js` alone). Without `'unsafe-eval'`
 * the browser refuses to execute them, `__next_f.push` never runs, hydration
 * never happens — and the page looks completely alive (server-rendered HTML,
 * correct CSS) while being 100% inert. No button works, including the ones the
 * server rendered. That failure mode is invisible over HTTP, which is why it
 * survived a gate sweep that only checked status codes.
 *
 * `'unsafe-eval'` is granted ONLY when `NODE_ENV !== "production"`. A production
 * build emits no eval, so the deployed policy is unchanged and hash-pinned by
 * `tests/r0-security.test.ts`.
 */
function buildCsp(nonce: string, secure = true, dev = false): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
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

export async function middleware(req: NextRequest) {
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

    // Browser-initiated requests must present a token we signed. The cookie is
    // no longer the only place it can come from: an unreadable cookie, a
    // stripped Set-Cookie or a rotated secret all end in a rejection that
    // carries a fresh token, which the client retries exactly once.
    if (site) {
      const headerToken = req.headers.get(CSRF_HEADER);
      const cookieToken = req.cookies.get(CSRF_COOKIE)?.value ?? "";
      const valid = await verifyCsrfToken(headerToken);
      if (!valid) {
        return reject(req, "csrf_token_invalid", {
          cookieMatchesHeader: Boolean(cookieToken) && cookieToken === headerToken,
          hadCookie: Boolean(cookieToken),
          hadHeader: Boolean(headerToken),
        });
      }
    }
  }

  const https = isHttpsRequest(req);
  // production never relaxes: secure cookie + upgrade-insecure-requests always
  const secure = secureTransport({ https });
  /* `next dev` compiles the client with eval-based source maps; production does
   * not. Granting 'unsafe-eval' to a dev server is what makes the page work at
   * all; granting it in production would undo the CSP. See buildCsp(). */
  const dev = !isProductionEnv();
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const csp = buildCsp(nonce, secure, dev);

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
    "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
  );
  if (isProductionEnv()) {
    res.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  /* ---- CSRF token for the browser client -------------------------------
   * Issued on every page load: reused when the visitor already holds one we
   * signed (so two tabs converge), minted otherwise. It goes into the request
   * headers so the root layout can render it as a meta tag, and into the cookie
   * so anything that double-submits still works. When the browser drops the
   * cookie the meta tag is the only copy, and that is enough. */
  const existing = req.cookies.get(CSRF_COOKIE)?.value ?? "";
  const token = (await verifyCsrfToken(existing)) ? existing : await issueCsrfToken();
  requestHeaders.set(CSRF_HEADER, token);
  // also on the response: a client that is not rendering HTML (a script, a
  // native shell) can bootstrap from it, and it is same-origin readable only
  res.headers.set(CSRF_HEADER, token);
  if (token !== existing) {
    res.cookies.set(CSRF_COOKIE, token, { ...csrfCookieOptions(secure), maxAge: CSRF_MAX_AGE });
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

/**
 * Diagnostic: one line per rejected request (no bodies, no PII).
 *
 * Every rejection is also a token (re)issue: the client gets a freshly signed
 * token in the response header, in the response body and in the cookie, so its
 * single automatic retry has something that actually works. A rejection with no
 * way forward is how CSRF-1 became a dead end in the first place.
 */
async function reject(
  req: NextRequest,
  code: string,
  detail: Record<string, unknown>,
): Promise<NextResponse> {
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

  // csrf failures are recoverable — the answer carries the fix
  const token = code === "csrf_token_invalid" ? await issueCsrfToken() : null;
  const res = forbidden(
    code,
    typeof detail.reason === "string" ? detail.reason : undefined,
    token ?? undefined,
  );
  if (token) {
    res.headers.set(CSRF_HEADER, token);
    res.cookies.set(CSRF_COOKIE, token, {
      ...csrfCookieOptions(secureTransport({ https: isHttpsRequest(req) })),
      maxAge: CSRF_MAX_AGE,
    });
  }
  return res;
}

/**
 * The reason is part of the response on purpose: a blocked request is either an
 * attack or a misconfiguration, and "cross_origin" alone told the R1-FIX
 * operator nothing. It names the rule, not the allowlist contents.
 */
function forbidden(code: string, reason?: string, csrfToken?: string): NextResponse {
  const retryable = code === "csrf_token_invalid";
  return NextResponse.json(
    {
      error: {
        code,
        message:
          code === "csrf_token_invalid"
            ? "Security token expired"
            : "Request blocked",
        retryable,
        ...(reason ? { reason } : {}),
        ...(csrfToken ? { csrfToken } : {}),
      },
    },
    {
      status: 403,
      headers: { "cache-control": "no-store" },
    },
  );
}

export const config = {
  matcher: [
    // Everything except Next internals and static files.
    "/((?!_next/static|_next/image|favicon.ico|icon.svg).*)",
  ],
};
