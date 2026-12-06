/**
 * Phase R0 — security and honesty regressions.
 *
 * These tests exist because the audit found the product failing in ways the
 * old suite could not see: a raw-UUID session cookie, a conversation endpoint
 * with no ownership check, no browser headers, a shared admin token in
 * production, a composer focus ring nobody could see, and policy text that
 * was served as fact.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db";
import {
  SESSION_COOKIE,
  findOwnedConversation,
  newSessionCookie,
  readSessionCookie,
  sessionSigningStatus,
} from "@/server/session";
import { requireAdmin, adminMode } from "@/server/admin/auth";
import { middleware } from "@/middleware";
import { GET as getConversation } from "@/app/api/conversations/[id]/route";
import { GET as health } from "@/app/api/health/route";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import { runDialog, freshState } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { config as middlewareConfig } from "@/middleware";

/** NODE_ENV is read-only in @types/node; tests still need to flip it. */
const env = process.env as Record<string, string | undefined>;

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

function reqWithCookie(cookie?: string, init: Record<string, string> = {}) {
  const headers = new Headers(init);
  if (cookie) headers.set("cookie", cookie);
  return new Request("http://localhost:3000/api/conversations/x", { headers });
}

function cookieValue(setCookie: string): string {
  return setCookie.split(";")[0]!;
}

describe("R0.1 — signed session cookie", () => {
  it("signs and verifies a session id", () => {
    const setCookie = newSessionCookie(UUID_A);
    expect(setCookie).toContain(`${SESSION_COOKIE}=${UUID_A}.`);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(readSessionCookie(reqWithCookie(cookieValue(setCookie)))).toBe(UUID_A);
  });

  it("rejects a tampered signature", () => {
    const setCookie = newSessionCookie(UUID_A);
    const value = cookieValue(setCookie).split("=")[1]!;
    const [id, sig] = value.split(".");
    const forged = `${id}.${sig!.slice(0, -2)}xx`;
    expect(readSessionCookie(reqWithCookie(`${SESSION_COOKIE}=${forged}`))).toBeNull();
  });

  it("rejects a cookie for a different id signed with the same key (no reuse)", () => {
    const a = cookieValue(newSessionCookie(UUID_A)).split("=")[1]!;
    const sig = a.split(".")[1]!;
    expect(
      readSessionCookie(reqWithCookie(`${SESSION_COOKIE}=${UUID_B}.${sig}`)),
    ).toBeNull();
  });

  it("rejects the legacy unsigned cookie", () => {
    expect(readSessionCookie(reqWithCookie(`${SESSION_COOKIE}=${UUID_A}`))).toBeNull();
  });

  it("rejects garbage and a missing cookie", () => {
    expect(readSessionCookie(reqWithCookie(`${SESSION_COOKIE}=not-a-uuid.signature`))).toBeNull();
    expect(readSessionCookie(reqWithCookie())).toBeNull();
  });

  it("reports its signing source for /api/health", () => {
    const status = sessionSigningStatus();
    expect(status.configured).toBe(true);
    expect(["env", "dev"]).toContain(status.source);
  });
});

describe("R0.1 — conversation ownership (IDOR)", () => {
  let conversationId: string;
  let otherConversationId: string;

  beforeAll(async () => {
    const db = getDb();
    const [a] = await db
      .insert(schema.conversations)
      .values({ sessionId: UUID_A, locale: "en", topicTrail: [] })
      .returning({ id: schema.conversations.id });
    const [b] = await db
      .insert(schema.conversations)
      .values({ sessionId: UUID_B, locale: "en", topicTrail: [] })
      .returning({ id: schema.conversations.id });
    conversationId = a!.id;
    otherConversationId = b!.id;
  });

  afterAll(async () => {
    const db = getDb();
    await db.delete(schema.conversations).where(eq(schema.conversations.id, conversationId));
    await db.delete(schema.conversations).where(eq(schema.conversations.id, otherConversationId));
    await closeDb();
  });

  const get = (cookie: string | undefined) =>
    getConversation(reqWithCookie(cookie), {
      params: Promise.resolve({ id: conversationId }),
    });

  it("owner gets 200", async () => {
    const res = await get(cookieValue(newSessionCookie(UUID_A)));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe(conversationId);
  });

  it("another session gets 404", async () => {
    const res = await get(cookieValue(newSessionCookie(UUID_B)));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
  });

  it("no cookie gets 404", async () => {
    const res = await get(undefined);
    expect(res.status).toBe(404);
  });

  it("an unsigned (legacy) cookie gets 404", async () => {
    const res = await get(`${SESSION_COOKIE}=${UUID_A}`);
    expect(res.status).toBe(404);
  });

  it("a non-UUID id gets 404, not a 400 that leaks id validity", async () => {
    const res = await getConversation(reqWithCookie(cookieValue(newSessionCookie(UUID_A))), {
      params: Promise.resolve({ id: "not-a-uuid" }),
    });
    expect(res.status).toBe(404);
  });

  it("findOwnedConversation refuses a foreign row directly", async () => {
    expect(await findOwnedConversation(conversationId, UUID_B)).toBeNull();
    expect(await findOwnedConversation(conversationId, null)).toBeNull();
    expect(await findOwnedConversation(conversationId, UUID_A)).not.toBeNull();
  });
});

describe("R0.2 — headers, origin and CSRF", () => {
  const mw = (init: { method?: string; headers?: Record<string, string>; path?: string }) => {
    const headers = new Headers(init.headers ?? {});
    const req = new NextRequest(`http://localhost:3000${init.path ?? "/"}`, {
      method: init.method ?? "GET",
      headers,
    });
    return middleware(req);
  };

  it("sets every required header on a page request", () => {
    const res = mw({});
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/script-src 'self' 'nonce-[a-f0-9]+' 'strict-dynamic'/);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toMatch(/frame-ancestors 'none'/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("permissions-policy")).toMatch(/camera=\(\)/);
  });

  it("sends HSTS only in production", () => {
    const before = process.env.NODE_ENV;
    env.NODE_ENV = "development";
    expect(mw({}).headers.get("strict-transport-security")).toBeNull();
    env.NODE_ENV = "production";
    expect(mw({}).headers.get("strict-transport-security")).toMatch(/max-age=31536000/);
    env.NODE_ENV = before;
  });

  it("blocks a cross-origin POST", () => {
    const res = mw({
      method: "POST",
      path: "/api/chat",
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
  });

  it("blocks a same-site-looking POST from a browser without the CSRF token", () => {
    const res = mw({
      method: "POST",
      path: "/api/chat",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(403);
    return res.json().then((b: { error: { code: string } }) => {
      expect(b.error.code).toBe("csrf_token_invalid");
    });
  });

  it("allows a browser POST that echoes the cookie token", () => {
    const res = mw({
      method: "POST",
      path: "/api/chat",
      headers: {
        "sec-fetch-site": "same-origin",
        "x-csrf-token": "abc123",
        cookie: "voxrelay_csrf=abc123",
      },
    });
    expect(res.status).toBe(200);
  });

  it("issues the CSRF cookie when missing, and does not overwrite it", () => {
    const fresh = mw({});
    expect(fresh.cookies.get("voxrelay_csrf")?.value).toBeTruthy();
    const kept = mw({ headers: { cookie: "voxrelay_csrf=keepme" } });
    expect(kept.cookies.get("voxrelay_csrf")).toBeUndefined();
  });

  it("leaves GET alone and keeps the matcher off static assets", () => {
    expect(mw({ method: "GET", path: "/api/health" }).status).toBe(200);
    expect(middlewareConfig.matcher[0]).toMatch(/_next\/static/);
  });
});

describe("R0.5 — admin token is development-only", () => {
  it("is rejected in production even with the right token", async () => {
    const before = process.env.NODE_ENV;
    const token = process.env.ADMIN_TOKEN;
    env.NODE_ENV = "production";
    env.ADMIN_TOKEN = "super-secret";
    expect(adminMode()).toBe("login-required");
    // R1: requireAdmin is async now (session cookie lookup) — the rule is unchanged
    const res = await requireAdmin(
      new Request("http://localhost:3000/api/admin/documents", {
        headers: { authorization: "Bearer super-secret" },
      }),
    );
    expect(res?.status).toBe(404);
    env.NODE_ENV = before;
    env.ADMIN_TOKEN = token;
  });

  it("still accepts the token in development", async () => {
    const before = process.env.NODE_ENV;
    env.NODE_ENV = "development";
    env.ADMIN_TOKEN = "dev-token";
    expect(
      await requireAdmin(
        new Request("http://localhost:3000/api/admin/documents", {
          headers: { authorization: "Bearer dev-token" },
        }),
      ),
    ).toBeNull();
    expect(
      (
        await requireAdmin(
          new Request("http://localhost:3000/api/admin/documents", {
            headers: { authorization: "Bearer wrong" },
          }),
        )
      )?.status,
    ).toBe(401);
    env.NODE_ENV = before;
  });
});

describe("R0 — health tells the truth about security posture", () => {
  it("reports session signing, admin mode and the notification channel state", async () => {
    /* Forced: the assertion below describes the NO-CHANNEL state, which must not
     * depend on whether this machine's .env happens to configure mail. */
    const env = process.env as Record<string, string | undefined>;
    const saved = { webhook: env.NOTIFY_WEBHOOK_URL, smtp: env.SMTP_HOST };
    delete env.NOTIFY_WEBHOOK_URL;
    delete env.SMTP_HOST;
    const body = (await (await health()).json()) as Record<string, unknown>;
    if (saved.webhook !== undefined) env.NOTIFY_WEBHOOK_URL = saved.webhook;
    if (saved.smtp !== undefined) env.SMTP_HOST = saved.smtp;
    const security = body["security"] as Record<string, unknown>;
    const notifications = body["notifications"] as Record<string, unknown>;
    expect((security["session"] as Record<string, unknown>)["configured"]).toBe(true);
    expect(security["admin"]).toBeTruthy();
    // R1: the health body states the channel and whether it is configured
    expect(notifications["channel"]).toBe("none");
    expect(notifications["status"]).toBe("NOT CONFIGURED");
    expect((notifications["queue"] as Record<string, unknown>)["pending"]).toBeTypeOf("number");
  });
});

describe("R0.7 — UI honesty", () => {
  it("no reply promises that a person will respond", async () => {
    const deps = {
      store: new MemoryBookingStore(),
      now: () => new Date(2026, 11, 6, 10, 0, 0),
      handoff: async () => "ticket-1",
    };
    const prompts = [
      "who are you",
      "i need help with something else",
      "asdfgh",
      "can i speak to a human",
      "this is useless",
      "do you have an interpreter for Klingon",
    ];
    const replies: string[] = [];
    let state = freshState();
    const history: string[] = [];
    let last: string | null = null;
    for (const text of prompts) {
      const out = await runDialog(
        { text, historyUser: [...history, text], lastAssistant: last, state, conversationId: UUID_A },
        deps,
      );
      expect(out.text).not.toMatch(
        /get you a person|will pick it up|someone from the team will|the team will check|will get back to you|will respond|will reply|we'?ll be in touch/i,
      );
      replies.push(out.text);
      history.push(text);
      state = out.state;
      last = out.text;
    }
    // the human-request path must actually have been hit, otherwise the
    // absence assertions above prove nothing
    expect(replies.some((r) => /talk to a human/i.test(r))).toBe(true);
    expect(replies.join(" ")).toMatch(/save your request for the team/i);
  });
});

describe("R0.8 — content honesty", () => {
  it("the cancellation answer is hedged, not stated as fact", () => {
    const r = knowledgeReply("what is your cancellation policy?")!;
    expect(r.text).toMatch(/currently listed as/i);
    expect(r.text).toMatch(/not confirmed yet/i);
    expect(r.text).toContain("USD 15");
  });

  it("the no-show answer is hedged", () => {
    const r = knowledgeReply("what is the no-show fee")!;
    expect(r.text).toMatch(/currently listed as/i);
    expect(r.text).toMatch(/not confirmed yet/i);
  });

  it("'how much notice do you need' is answered from the lead-time entry", () => {
    const r = knowledgeReply("how much notice do you need")!;
    expect(r.text).toMatch(/24 hours/i);
    expect(r.text).toMatch(/currently listed as/i);
    expect(r.text).toMatch(/Source:/);
  });

  it("prices are hedged and point at a human", () => {
    const r = knowledgeReply("how much does it cost")!;
    expect(r.text).toMatch(/not confirmed yet/i);
    expect(r.text).toMatch(/human/i);
  });
});
