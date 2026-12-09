/**
 * Which browser origins may call the state-changing API.
 *
 * History worth keeping:
 *   R0         "the Origin header must equal `${protocol}://${Host}`". Correct
 *              for a direct deployment, wrong behind a proxy that rewrites
 *              Host: the preview proxy forwards to 127.0.0.1:3000, so the
 *              browser's Origin never matched Host and EVERY chat message was
 *              rejected with 403 cross_origin ("Reply failed." in the UI).
 *   R1-FIX     added the allowlist plus loopback and *.e2b.app exemptions so
 *              the preview worked. That was too generous for a real server:
 *              any loopback or *.e2b.app origin was trusted in production too.
 *   R1-HARDEN  the exemption is now development-only.
 *
 * The rule, by mode:
 *
 *   production  the Origin must be listed in APP_ORIGINS (exact match, scheme
 *               included). Nothing else is allowed — not loopback, not a
 *               *.e2b.app host, not `${proto}://${Host}`. A deployment without
 *               APP_ORIGINS does not start (see src/server/startup.ts).
 *   everything  APP_ORIGINS, plus: Origin host === Host, Origin host ===
 *   else        X-Forwarded-Host, loopback names, *.e2b.app preview hosts.
 *
 * In both modes, no Origin header at all is allowed (curl, server-to-server),
 * and `Sec-Fetch-Site: cross-site` is still a hard reject in the middleware:
 * the browser sets that header itself and a proxy cannot forge it.
 */

const PREVIEW_SUFFIX = ".e2b.app";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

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

/**
 * Does the allowlist admit this origin?
 *
 * Exact match is the rule, with ONE addition: an entry may end in a leading-dot
 * wildcard, e.g. `https://*.e2b.app`. That exists because the preview sandbox
 * mints a fresh host per session (`https://3000-<sandbox>.e2b.app`), so an exact
 * list cannot name it. The alternative — treating `*.e2b.app` as trusted
 * unconditionally — is what R1-FIX did and R1-HARDEN removed, because it trusted
 * every sandbox on the internet. A wildcard entry is opt-in by the operator,
 * written down in the same env var as every other allowed origin, and still
 * requires the scheme to match, so it cannot be reached by a stray `http://`.
 *
 * A wildcard matches on a DOT boundary: `https://*.e2b.app` admits
 * `https://a.e2b.app` and NOT `https://evil-e2b.app`.
 */
export function originAllowed(origin: string, list: string[] = appOrigins()): boolean {
  const normalized = origin.replace(/\/$/, "");
  if (list.includes(normalized)) return true;
  const host = hostOf(normalized);
  if (!host) return false;
  const scheme = normalized.slice(0, normalized.indexOf("://") + 3);
  for (const entry of list) {
    const star = entry.indexOf("*.");
    if (star === -1) continue;
    const prefix = entry.slice(0, star); // e.g. "https://"
    const suffix = entry.slice(star + 1); // e.g. ".e2b.app"
    if (prefix !== scheme) continue;
    if (host.length > suffix.length && host.endsWith(suffix)) return true;
  }
  return false;
}

/** NODE_ENV is "production"; anything else (dev, test, unset) is not. */
export function isProductionEnv(env: string | undefined = process.env.NODE_ENV): boolean {
  return env === "production";
}

/**
 * Does this request need a secure context? Production always does, even when
 * the request itself arrived over plain http (TLS terminated at the proxy) —
 * a `Secure` cookie and `upgrade-insecure-requests` must not depend on how the
 * last hop happened to be addressed. Development follows the actual scheme, so
 * an http preview keeps working.
 */
export function secureTransport(input: { https: boolean; env?: string }): boolean {
  return input.https || isProductionEnv(input.env);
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

/** Loopback or preview hostname — trusted in development only. */
export function isLocalOrPreviewHost(hostname: string): boolean {
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  return hostname.endsWith(PREVIEW_SUFFIX);
}

export type OriginVerdict = { allowed: boolean; reason: string };

export function checkOrigin(input: {
  origin: string | null;
  host: string | null;
  forwardedHost: string | null;
  forwardedProto: string | null;
  protocol: string;
  /** Overridable for tests; defaults to NODE_ENV. */
  env?: string;
}): OriginVerdict {
  const { origin, host, forwardedHost, forwardedProto, protocol } = input;
  if (!origin) return { allowed: true, reason: "no-origin-header" };

  const originHost = hostOf(origin);
  const originHostname = hostnameOf(origin);
  if (!originHost || !originHostname) return { allowed: false, reason: "origin-unparseable" };

  const normalized = origin.replace(/\/$/, "");
  if (originAllowed(normalized)) {
    return { allowed: true, reason: "origin-in-app-origins" };
  }

  // ---- production: the allowlist above is the ONLY way in ----
  if (isProductionEnv(input.env)) {
    return { allowed: false, reason: "origin-not-in-app-origins" };
  }

  // ---- development / test ----
  const allowed = new Set<string>();
  for (const proto of [protocol, forwardedProto, "https", "http"]) {
    if (!proto) continue;
    if (host) allowed.add(`${proto}://${host}`);
    if (forwardedHost) allowed.add(`${proto}://${forwardedHost}`);
  }
  if (allowed.has(normalized)) {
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
