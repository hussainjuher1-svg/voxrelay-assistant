/**
 * CSRF-1 — one token, issued in the page, verified by signature.
 *
 * What was wrong (see docs/agent-upgrade/csrf-1-report.md): the token existed
 * ONLY in the `voxrelay_csrf` cookie, and the client had to read it back out of
 * `document.cookie` and echo it. Every environment where that round trip fails
 * took the same shape:
 *
 *   - a proxy strips `Set-Cookie` for the document → no cookie, no header,
 *     `!cookieToken` → 403 csrf_token_invalid, forever;
 *   - the browser stores the cookie but script cannot read it (storage
 *     partitioning, an old build's flags, a hardened client) → cookie sent,
 *     header empty → mismatch → 403, and the reject path issued no replacement
 *     because a cookie existed, so the retry repeated the same dead request.
 *
 * So the token now lives in two places at once and neither is required:
 *
 *   1. `<meta name="csrf-token">` in the document the browser already loaded —
 *      it survives a missing cookie, a stripped Set-Cookie header and a browser
 *      that will not expose cookies to script;
 *   2. the `voxrelay_csrf` cookie, kept for anything that still double-submits.
 *
 * The token is signed (`nonce.signature`, HMAC-SHA256), so the server can
 * verify a token it never stored. That also gives rotation for free: tokens
 * signed with an older secret simply fail the signature, the 403 carries a
 * freshly signed token, and the client's one silent retry succeeds. Nothing is
 * remembered server-side and nothing is tied to the session, so a session that
 * rotates cannot invalidate it.
 *
 * What is NOT relaxed: a request still needs an allowed Origin (or no Origin at
 * all, i.e. not a browser) and must not be `Sec-Fetch-Site: cross-site`. A
 * cross-site form post cannot set `x-csrf-token` and cannot read the meta tag,
 * so it is rejected exactly as before.
 */

export const CSRF_COOKIE = "voxrelay_csrf";
export const CSRF_HEADER = "x-csrf-token";
export const CSRF_META = "csrf-token";
/** 30 days — long enough that a returning visitor keeps a valid token. */
export const CSRF_MAX_AGE = 60 * 60 * 24 * 30;

const encoder = new TextEncoder();

/**
 * A per-process secret when neither CSRF_SECRET nor SESSION_SECRET is set.
 * Tokens then live as long as the process: a restart invalidates them and the
 * client recovers through the normal 403 path, which is the behaviour we want
 * rather than a dead end.
 */
let fallbackSecret: string | null = null;

export function csrfSecret(): string {
  const explicit = process.env.CSRF_SECRET ?? process.env.SESSION_SECRET;
  if (explicit && explicit.length > 0) return explicit;
  if (!fallbackSecret) fallbackSecret = randomHex(32);
  return fallbackSecret;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(nonce: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`csrf:${nonce}`));
  return base64url(new Uint8Array(mac));
}

/** A fresh signed token. Cheap: one HMAC over 32 random hex characters. */
export async function issueCsrfToken(secret: string = csrfSecret()): Promise<string> {
  const nonce = randomHex(16);
  return `${nonce}.${await sign(nonce, secret)}`;
}

/** Constant-time-ish compare; both inputs are fixed-length ASCII. */
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyCsrfToken(
  token: string | null | undefined,
  secret: string = csrfSecret(),
): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return false;
  const nonce = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  // 16 random bytes hex = 32 chars; anything else is not a token we minted
  if (!/^[0-9a-f]{32}$/.test(nonce)) return false;
  return sameString(signature, await sign(nonce, secret));
}
