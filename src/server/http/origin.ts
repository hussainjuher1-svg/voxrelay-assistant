/**
 * R1-FIX — which browser origins may call the state-changing API.
 *
 * The R0 rule was "the Origin header must equal `${protocol}://${Host}`".
 * That is correct for a direct deployment and wrong behind a proxy that
 * rewrites Host: the preview proxy forwards to 127.0.0.1:3000, so the browser's
 * Origin (https://3000-<sandbox>.e2b.app) never matched Host and EVERY chat
 * message was rejected with 403 cross_origin — the UI showed "Reply failed."
 *
 * The rule now (all of it is needed, any one is enough to allow):
 *   1. Origin's host equals the request Host
 *   2. Origin's host equals X-Forwarded-Host
 *   3. Origin is listed in APP_ORIGINS (comma-separated, exact match)
 *   4. Origin's host is a loopback name (localhost / 127.0.0.1 / [::1])
 *   5. Origin's host ends with `.e2b.app` — the preview domain this app is
 *      served from. Documented in README; replace APP_ORIGINS in production.
 *
 * Everything else stays blocked, and `Sec-Fetch-Site: cross-site` is still a
 * hard reject regardless of the allowlist: that header is set by the browser
 * itself and a proxy cannot forge it.
 */

const PREVIEW_SUFFIX = ".e2b.app";

function splitList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((v) => v.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

export function appOrigins(): string[] {
  return splitList(process.env.APP_ORIGINS ?? process.env.APP_ORIGIN);
}

export function hostOf(originOrUrl: string): string | null {
  try {
    return new URL(originOrUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

export function hostnameOf(originOrUrl: string): string | null {
  try {
    return new URL(originOrUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Hosts that are allowed no matter which port/scheme they arrive on. */
export function isLocalOrPreviewHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return true;
  }
  return hostname.endsWith(PREVIEW_SUFFIX);
}

export type OriginVerdict = { allowed: boolean; reason: string };

export function checkOrigin(input: {
  origin: string | null;
  host: string | null;
  forwardedHost: string | null;
  forwardedProto: string | null;
  protocol: string;
}): OriginVerdict {
  const { origin, host, forwardedHost, forwardedProto, protocol } = input;
  if (!origin) return { allowed: true, reason: "no-origin-header" };

  const originHost = hostOf(origin);
  const originHostname = hostnameOf(origin);
  if (!originHost || !originHostname) return { allowed: false, reason: "origin-unparseable" };

  const allowed = new Set<string>();
  for (const proto of [protocol, forwardedProto, "https", "http"]) {
    if (!proto) continue;
    if (host) allowed.add(`${proto}://${host}`);
    if (forwardedHost) allowed.add(`${proto}://${forwardedHost}`);
  }
  for (const configured of appOrigins()) allowed.add(configured);

  if (allowed.has(origin.replace(/\/$/, ""))) {
    return { allowed: true, reason: "origin-matches-host" };
  }
  if (isLocalOrPreviewHost(originHostname)) {
    return { allowed: true, reason: "local-or-preview-host" };
  }
  return { allowed: false, reason: "origin-not-allowed" };
}

/** The CSRF cookie must be usable on the scheme the BROWSER sees. */
export function requestIsHttps(input: {
  forwardedProto: string | null;
  protocol: string;
}): boolean {
  const proto = (input.forwardedProto ?? input.protocol).toLowerCase();
  return proto === "https" || proto === "wss";
}
