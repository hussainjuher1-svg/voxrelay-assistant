/**
 * Admin authentication (§12, Phase R1 task 5).
 *
 * What this replaces: one shared ADMIN_TOKEN in an `Authorization` header.
 * What it is now:
 *
 *   admin_users     one row per person — scrypt hash, never the password
 *   admin_sessions  one row per login — sha256 of the cookie token, 8 h expiry
 *   audit_log       every admin action, with the actor
 *
 * Behaviour:
 *   - POST /api/admin/login with email + password sets an HttpOnly cookie
 *   - 5 failed attempts per (ip, email) in 15 minutes → 429, then a wait
 *   - an expired or unknown session is a 401, exactly like no cookie at all
 *   - in development a matching `Authorization: Bearer $ADMIN_TOKEN` still
 *     works (R0 kept local tooling and tests usable); production ignores it
 *     and answers 404 when the caller is not logged in, so the page is not
 *     even discoverable.
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { adminSessions, adminUsers, auditLog } from "@/db/schema";
import { log } from "@/server/lib/logger";

function scrypt(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export const ADMIN_COOKIE = "voxrelay_admin";
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export type AdminActor = { id: string; email: string; role: string };

export function adminMode(): "login-required" | "dev-token" | "unconfigured" {
  const prod = process.env.NODE_ENV === "production";
  if (prod) return "login-required";
  return process.env.ADMIN_TOKEN ? "dev-token" : "login-required";
}

/* ------------------------------------------------------------------ */
/* passwords                                                           */
/* ------------------------------------------------------------------ */

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return [
    "scrypt",
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64"),
    key.toString("base64"),
  ].join("$");
}

export async function verifyPassword(
  stored: string,
  password: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nRaw, rRaw, pRaw, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64!, "base64");
  const key = await scrypt(
    password,
    Buffer.from(saltB64!, "base64"),
    expected.length,
    { N: Number(nRaw), r: Number(rRaw), p: Number(pRaw) },
  );
  if (key.length !== expected.length) return false;
  return timingSafeEqual(key, expected);
}

/* ------------------------------------------------------------------ */
/* sessions                                                            */
/* ------------------------------------------------------------------ */

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

export function adminSessionCookie(token: string, maxAgeSeconds = SESSION_TTL_MS / 1000): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearAdminSessionCookie(): string {
  return adminSessionCookie("", 0);
}

export async function createSession(
  userId: string,
  ip: string | null,
): Promise<{ token: string; expiresAt: Date }> {
  const db = getDb();
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.insert(adminSessions).values({
    userId,
    tokenHash: sha256(token),
    expiresAt,
    ip,
  });
  return { token, expiresAt };
}

/** The actor behind this request, or null. No cookie/unknown/expired → null. */
export async function currentAdmin(req: Request): Promise<AdminActor | null> {
  const bearer = req.headers.get("authorization");
  const expected = process.env.ADMIN_TOKEN;
  if (
    process.env.NODE_ENV !== "production" &&
    expected &&
    bearer === `Bearer ${expected}`
  ) {
    return { id: "dev-token", email: "dev-token@localhost", role: "dev" };
  }

  const token = readCookie(req, ADMIN_COOKIE);
  if (!token) return null;

  const db = getDb();
  const rows = await db
    .select({
      id: adminUsers.id,
      email: adminUsers.email,
      role: adminUsers.role,
      sessionId: adminSessions.id,
    })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminSessions.userId, adminUsers.id))
    .where(
      and(
        eq(adminSessions.tokenHash, sha256(token)),
        gt(adminSessions.expiresAt, new Date()),
        isNull(adminUsers.disabledAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, email: row.email, role: row.role };
}

export async function destroySession(req: Request): Promise<void> {
  const token = readCookie(req, ADMIN_COOKIE);
  if (!token) return;
  await getDb()
    .delete(adminSessions)
    .where(eq(adminSessions.tokenHash, sha256(token)));
}

/**
 * Route guard. `null` means "allowed"; otherwise the response to return.
 * Production answers 404 (not 401) so an unauthenticated scanner learns
 * nothing about which admin routes exist.
 */
export async function requireAdmin(req: Request): Promise<Response | null> {
  const actor = await currentAdmin(req);
  if (actor) return null;
  if (process.env.NODE_ENV === "production") {
    return Response.json(
      { error: { code: "not_found", message: "Not found", retryable: false } },
      { status: 404 },
    );
  }
  return Response.json(
    {
      error: { code: "unauthorized", message: "Log in first", retryable: false },
    },
    { status: 401 },
  );
}

/* ------------------------------------------------------------------ */
/* login rate limit (in-process; one instance per node)                */
/* ------------------------------------------------------------------ */

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
type Attempt = { failures: number; firstAt: number };
const attempts = new Map<string, Attempt>();

export function loginRateState(key: string, now = Date.now()): { blocked: boolean; retryAfterSeconds: number } {
  const hit = attempts.get(key);
  if (!hit) return { blocked: false, retryAfterSeconds: 0 };
  if (now - hit.firstAt > WINDOW_MS) {
    attempts.delete(key);
    return { blocked: false, retryAfterSeconds: 0 };
  }
  if (hit.failures < MAX_FAILURES) return { blocked: false, retryAfterSeconds: 0 };
  return {
    blocked: true,
    retryAfterSeconds: Math.ceil((WINDOW_MS - (now - hit.firstAt)) / 1000),
  };
}

export function recordLoginFailure(key: string, now = Date.now()): void {
  const hit = attempts.get(key);
  if (!hit || now - hit.firstAt > WINDOW_MS) {
    attempts.set(key, { failures: 1, firstAt: now });
    return;
  }
  hit.failures += 1;
}

export function clearLoginFailures(key: string): void {
  attempts.delete(key);
}

export function resetLoginRateLimit(): void {
  attempts.clear();
}

/* ------------------------------------------------------------------ */
/* audit                                                               */
/* ------------------------------------------------------------------ */

export async function audit(
  actor: AdminActor | null,
  action: string,
  detail: {
    targetType?: string;
    targetId?: string;
    data?: Record<string, unknown>;
  } = {},
): Promise<void> {
  try {
    await getDb().insert(auditLog).values({
      actorType: actor ? "admin" : "system",
      actorId: actor?.id ?? null,
      action,
      targetType: detail.targetType ?? null,
      targetId: detail.targetId ?? null,
      detail: { ...detail.data, actorEmail: actor?.email ?? null },
    });
  } catch (err) {
    // an audit write must never take the action down with it, but it must be loud
    log("audit.write_failed", {
      action,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
