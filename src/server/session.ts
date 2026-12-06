/**
 * Phase R0 — signed session cookie.
 *
 * Before R0 the cookie was a raw UUID: anyone who guessed or obtained a
 * conversation id could read it (see /api/conversations/:id). The cookie now
 * carries an HMAC over the session id, so a client can only present a session
 * it was actually issued. Conversations are additionally bound to that session
 * id at the query level (defence in depth — see requireConversationOwner).
 *
 * Secret: SESSION_SECRET (>= 32 chars). In production a missing secret is a
 * hard failure for the chat path (503 session_unavailable) rather than a
 * silently unsigned cookie. Outside production a fixed dev key is used so
 * local runs and tests are deterministic; /api/health reports which key is in
 * use ("session.signing").
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";

export const SESSION_COOKIE = "voxrelay_session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

const DEV_KEY = "voxrelay-development-only-session-key";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SigningStatus = {
  configured: boolean;
  source: "env" | "dev" | "missing";
};

export function sessionSigningStatus(): SigningStatus {
  const env = process.env.SESSION_SECRET;
  if (env && env.length >= 32) return { configured: true, source: "env" };
  if (process.env.NODE_ENV !== "production") {
    return { configured: true, source: "dev" };
  }
  return { configured: false, source: "missing" };
}

function signingKey(): string | null {
  const env = process.env.SESSION_SECRET;
  if (env && env.length >= 32) return env;
  if (process.env.NODE_ENV !== "production") return DEV_KEY;
  return null;
}

function sign(sessionId: string, key: string): string {
  return createHmac("sha256", key).update(sessionId).digest("base64url");
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** `voxrelay_session=<uuid>.<hmac>` — HttpOnly, SameSite=Lax, Secure in prod. */
export function newSessionCookie(sessionId: string = randomUUID()): string {
  const key = signingKey();
  const value = key ? `${sessionId}.${sign(sessionId, key)}` : sessionId;
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * Returns the verified session id, or null.
 * - missing / malformed / wrong signature → null (caller issues a new session)
 * - legacy unsigned cookies → null (nothing is trusted without a signature)
 */
export function readSessionCookie(req: Request): string | null {
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`),
  );
  const raw = match?.[1];
  if (!raw) return null;
  const key = signingKey();
  if (!key) return null;

  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const sessionId = raw.slice(0, dot);
  const provided = raw.slice(dot + 1);
  if (!isSessionId(sessionId)) return null;

  const expected = sign(sessionId, key);
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return sessionId;
}

/**
 * Phase R0 (IDOR fix): a conversation is readable only by the session that
 * created it. Returns the row when the id exists AND belongs to `sessionId`;
 * otherwise null — callers answer 404 either way, so ids cannot be probed.
 */
export async function findOwnedConversation(
  id: string,
  sessionId: string | null,
): Promise<typeof schema.conversations.$inferSelect | null> {
  if (!sessionId || !isSessionId(id)) return null;
  const db = getDb();
  const [row] = await db
    .select()
    .from(schema.conversations)
    .where(eq(schema.conversations.id, id))
    .limit(1);
  if (!row) return null;
  if (row.sessionId !== sessionId) return null;
  return row;
}
