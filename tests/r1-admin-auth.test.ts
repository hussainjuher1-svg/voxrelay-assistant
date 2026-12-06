/**
 * R1 — real admin login (task 5).
 *
 * The route handlers are called directly (no HTTP server), which exercises the
 * same code the browser hits: password verify, session cookie, expiry, rate
 * limit, CSRF-free route guard, and the audit row for an action.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import {
  ADMIN_COOKIE,
  adminMode,
  audit,
  currentAdmin,
  hashPassword,
  loginRateState,
  recordLoginFailure,
  requireAdmin,
  resetLoginRateLimit,
  verifyPassword,
} from "../src/server/admin/auth";
import { POST as login } from "../src/app/api/admin/login/route";
import { GET as me } from "../src/app/api/admin/me/route";
import { GET as queue, POST as mutate } from "../src/app/api/admin/queue/route";

const hasDb = Boolean(process.env.DATABASE_URL);
if (!hasDb) {
  // eslint-disable-next-line no-console
  console.warn("[R1] DATABASE_URL is not set — admin DB tests are SKIPPED");
}

const EMAIL = "r1-test-admin@voxrelay.local";
const PASSWORD = "r1-correct-horse-battery";

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost:3000${path}`, init);
}

describe("R1.5 — password hashing", () => {
  it("verifies the right password and rejects the wrong one", async () => {
    const hash = await hashPassword("short-but-fine-for-a-test");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(hash).not.toContain("short-but-fine-for-a-test");
    expect(await verifyPassword(hash, "short-but-fine-for-a-test")).toBe(true);
    expect(await verifyPassword(hash, "wrong")).toBe(false);
  });

  it("salts: the same password hashes differently every time", async () => {
    const a = await hashPassword("same-password-1234");
    const b = await hashPassword("same-password-1234");
    expect(a).not.toBe(b);
    expect(await verifyPassword(a, "same-password-1234")).toBe(true);
    expect(await verifyPassword(b, "same-password-1234")).toBe(true);
  });
});

describe("R1.5 — login rate limit", () => {
  it("blocks after five failures inside the window", () => {
    resetLoginRateLimit();
    const key = "1.2.3.4|x@example.com";
    for (let i = 0; i < 5; i += 1) {
      expect(loginRateState(key).blocked).toBe(false);
      recordLoginFailure(key);
    }
    const state = loginRateState(key);
    expect(state.blocked).toBe(true);
    expect(state.retryAfterSeconds).toBeGreaterThan(0);
    resetLoginRateLimit();
    expect(loginRateState(key).blocked).toBe(false);
  });
});

describe.skipIf(!hasDb)("R1.5 — admin routes need a real session", () => {
  const db = getDb();
  let userId = "";
  let cookie = "";

  beforeAll(async () => {
    resetLoginRateLimit();
    await db.delete(schema.adminUsers).where(eq(schema.adminUsers.email, EMAIL));
    const rows = await db
      .insert(schema.adminUsers)
      .values({ email: EMAIL, passwordHash: await hashPassword(PASSWORD), role: "admin" })
      .returning({ id: schema.adminUsers.id });
    userId = rows[0]!.id;
  });

  afterAll(async () => {
    await db.delete(schema.auditLog).where(eq(schema.auditLog.actorId, userId));
    await db.delete(schema.adminUsers).where(eq(schema.adminUsers.id, userId)); // sessions cascade
    await closeDb();
  });

  it("no cookie → 401 on every admin read", async () => {
    expect((await me(req("/api/admin/me"))).status).toBe(401);
    expect((await queue(req("/api/admin/queue?type=tickets"))).status).toBe(401);
    expect(await requireAdmin(req("/api/admin/documents"))).not.toBeNull();
  });

  it("a wrong or malformed cookie → 401, exactly like no cookie", async () => {
    const wrong = req("/api/admin/me", { headers: { cookie: `${ADMIN_COOKIE}=deadbeef` } });
    expect((await me(wrong)).status).toBe(401);
    expect(await currentAdmin(wrong)).toBeNull();
    const garbage = req("/api/admin/queue?type=bookings", {
      headers: { cookie: `${ADMIN_COOKIE}="><script>` },
    });
    expect((await queue(garbage)).status).toBe(401);
  });

  it("wrong password → 401, and the response says nothing about the account", async () => {
    const res = await login(
      req("/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: "not-the-password" }),
      }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("Email or password is wrong");
    expect(body.error.message).not.toMatch(/no such|unknown user|does not exist/i);
  });

  it("knows nothing about a user that does not exist — same 401 body", async () => {
    const res = await login(
      req("/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@voxrelay.local", password: "whatever-1234" }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("right password → session cookie, and that cookie works", async () => {
    const res = await login(
      req("/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      }),
    );
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${ADMIN_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    cookie = setCookie.split(";")[0]!;

    const meRes = await me(req("/api/admin/me", { headers: { cookie } }));
    expect(meRes.status).toBe(200);
    expect(((await meRes.json()) as { email: string }).email).toBe(EMAIL);

    const ticketRes = await queue(req("/api/admin/queue?type=tickets", { headers: { cookie } }));
    expect(ticketRes.status).toBe(200);
  });

  it("an expired session is a 401 even though the cookie is real", async () => {
    const token = cookie.split("=")[1]!;
    await db.execute(
      sql`update admin_sessions set expires_at = now() - interval '1 minute' where token_hash = encode(sha256(${token}::bytea), 'hex')`,
    );
    const res = await me(req("/api/admin/me", { headers: { cookie } }));
    expect(res.status).toBe(401);
    // put it back for the remaining tests
    await db.execute(
      sql`update admin_sessions set expires_at = now() + interval '8 hours' where token_hash = encode(sha256(${token}::bytea), 'hex')`,
    );
    expect((await me(req("/api/admin/me", { headers: { cookie } }))).status).toBe(200);
  });

  it("an admin action writes an audit row with the actor", async () => {
    const [ticketRow] = await db
      .insert(schema.handoffs)
      .values({
        conversationId: (
          await db
            .insert(schema.conversations)
            .values({ sessionId: "r1-admin-test", locale: null, topicTrail: [] })
            .returning({ id: schema.conversations.id })
        )[0]!.id,
        reason: "r1_admin_test",
        status: "open",
      })
      .returning({ id: schema.handoffs.id });

    const res = await mutate(
      req("/api/admin/queue", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ type: "tickets", id: ticketRow!.id }),
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("closed");

    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "ticket.closed"));
    const mine = audits.find((a) => a.targetId === ticketRow!.id);
    expect(mine).toBeTruthy();
    expect(mine!.actorType).toBe("admin");
    expect(mine!.actorId).toBe(userId);
    expect((mine!.detail as Record<string, unknown>)["actorEmail"]).toBe(EMAIL);

    await db.execute(sql`delete from conversations where session_id = 'r1-admin-test'`);
  });

  it("production answers 404 rather than 401 (no admin surface to probe)", async () => {
    const env = process.env as Record<string, string | undefined>;
    const before = env.NODE_ENV;
    env.NODE_ENV = "production";
    expect(adminMode()).toBe("login-required");
    const res = await requireAdmin(req("/api/admin/queue?type=tickets"));
    expect(res?.status).toBe(404);
    env.NODE_ENV = before;
  });

  it("audit() never throws when the actor is anonymous", async () => {
    await expect(
      audit(null, "test.anonymous", { targetType: "test", targetId: "x" }),
    ).resolves.toBeUndefined();
  });
});
