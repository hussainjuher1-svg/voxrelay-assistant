/**
 * R1-FIX — regression tests over REAL HTTP.
 *
 * These do not import a route handler and call it in-process: they start the
 * built app (`next start`) on a spare port and talk to it with fetch, exactly
 * like a browser does. That is the only way to catch the class of bug this file
 * exists for — a 403 from the middleware that the unit tests never see because
 * they call handlers directly.
 *
 * Requires `npm run build` first (CI does build before test).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let PORT = 0;
let BASE = "";

/** A free port, so two runs (or a leftover server) can never collide. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
/**
 * R1-HARDEN: this server runs with NODE_ENV=production, where the ONLY origins
 * a browser may use are the ones listed in APP_ORIGINS. Loopback and *.e2b.app
 * are development conveniences now, so the allowlist below is passed to the
 * spawned server explicitly and every accepted request uses exactly it.
 */
const PREVIEW_ORIGIN = "https://3000-abcdefghijklmnop.e2b.app";
const ALLOWED_ORIGIN = PREVIEW_ORIGIN;

let server: ChildProcess | null = null;
let serverLog = "";

async function waitForServer(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.status > 0) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not start within ${timeoutMs}ms\n${serverLog}`);
}

/** The browser's own headers: Origin, Sec-Fetch-Site, CSRF cookie + header. */
/**
 * CSRF-1: a browser-shaped request needs a token the server actually signed.
 * `test-token-123` used to pass because the check was "cookie equals header";
 * it is now "the token verifies", so each test asks the server for one first —
 * which is exactly what the real client does on page load.
 */
let cachedToken: string | null = null;
async function validCsrfToken(): Promise<string> {
  if (cachedToken) return cachedToken;
  const res = await fetch(`${BASE}/`, { headers: { origin: ALLOWED_ORIGIN } });
  cachedToken = res.headers.get("x-csrf-token") ?? "";
  return cachedToken;
}

function browserHeaders(origin: string, csrf = "test-token-123"): Record<string, string> {
  return {
    "content-type": "application/json",
    origin,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    cookie: `voxrelay_csrf=${csrf}`,
    "x-csrf-token": csrf,
  };
}

type ChatResult = { status: number; body: string; conversationId?: string; reply?: string };

async function chat(
  message: string,
  options: { headers?: Record<string, string>; conversationId?: string } = {},
): Promise<ChatResult> {
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: options.headers ?? { "content-type": "application/json" },
    body: JSON.stringify({ message, conversationId: options.conversationId }),
  });
  const body = await res.text();
  const cid = body.match(/"conversationId":"([0-9a-f-]+)"/)?.[1];
  const tokens = [...body.matchAll(/"type":"token","text":"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => m[1]!.replace(/\\"/g, '"').replace(/\\n/g, "\n"))
    .join("");
  return { status: res.status, body, conversationId: cid, reply: tokens };
}

describe("R1-FIX — chat over HTTP with real browser headers", () => {
  beforeAll(async () => {
    if (!existsSync(".next/BUILD_ID")) {
      throw new Error(
        "no production build found (.next/BUILD_ID) — run `npm run build` before this suite",
      );
    }
    PORT = Number(process.env.R1_HTTP_PORT ?? (await freePort()));
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(
      "node",
      ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(PORT)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: "production",
          APP_ORIGINS: ALLOWED_ORIGIN,
          // this suite is about chat, not mail: force "no channel" even if the
          // developer's .env has one (an empty value overrides a .env file)
          NOTIFY_WEBHOOK_URL: "",
          NOTIFY_WEBHOOK_SECRET: "",
          SMTP_HOST: "",
          NOTIFY_EMAIL_FROM: "",
          NOTIFY_EMAIL_TO: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true, // own process group, so teardown kills the whole tree
      },
    );
    server.stdout?.on("data", (d) => {
      serverLog += String(d);
    });
    server.stderr?.on("data", (d) => {
      serverLog += String(d);
    });
    await waitForServer();
  }, 90_000);

  afterAll(() => {
    if (server && server.pid) {
      try {
        process.kill(-server.pid, "SIGTERM"); // the whole group, not just npx
      } catch {
        server.kill("SIGTERM");
      }
      server = null;
    }
  });

  it("1. a bare 'hi' gets a reply", async () => {
    const out = await chat("hi");
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
    expect(out.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.body).not.toContain("Reply failed");
  });

  it("2. the same message with an allowlisted browser Origin gets a reply", async () => {
    const token = await validCsrfToken();
    expect(token, "GET / hands the browser a token").toMatch(/^[0-9a-f]{32}\.[A-Za-z0-9_-]+$/);
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
  });

  it("2a. a browser request with a token that does not verify is rejected, and answered with a usable one", async () => {
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, "test-token-123") });
    expect(out.status).toBe(403);
    expect(out.body).toContain("csrf_token_invalid");
    const token = /"csrfToken":"([^"]+)"/.exec(out.body)?.[1] ?? "";
    expect(token, "the rejection carries a replacement token").toMatch(/^[0-9a-f]{32}\./);
    const retried = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(retried.status, "the token from the rejection works").toBe(200);
  });

  it("2b. production rejects a loopback Origin (dev-only trust)", async () => {
    const out = await chat("hi", { headers: browserHeaders(BASE) });
    expect(out.status).toBe(403);
    expect(out.body).toContain("cross_origin");
    expect(out.body).toContain("origin-not-in-app-origins");
  });

  it("2c. production rejects a *.e2b.app Origin that is not in APP_ORIGINS", async () => {
    const out = await chat("hi", {
      headers: browserHeaders("https://3000-someoneelse.e2b.app"),
    });
    expect(out.status).toBe(403);
    expect(out.body).toContain("origin-not-in-app-origins");
  });

  it("3. a proxy that rewrites Host (allowlisted preview origin) still gets a reply", async () => {
    /* This is the R1-FIX regression: the browser's Origin is the public
     * preview host while the app sees 127.0.0.1:PORT. */
    const token = await validCsrfToken();
    expect(token, "GET / hands the browser a token").toMatch(/^[0-9a-f]{32}\.[A-Za-z0-9_-]+$/);
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
  });

  it("2a. a browser request with a token that does not verify is rejected, and answered with a usable one", async () => {
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, "test-token-123") });
    expect(out.status).toBe(403);
    expect(out.body).toContain("csrf_token_invalid");
    const token = /"csrfToken":"([^"]+)"/.exec(out.body)?.[1] ?? "";
    expect(token, "the rejection carries a replacement token").toMatch(/^[0-9a-f]{32}\./);
    const retried = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(retried.status, "the token from the rejection works").toBe(200);
  });

  it("4. a foreign Origin is rejected with 403", async () => {
    const out = await chat("hi", { headers: browserHeaders("https://evil.example") });
    expect(out.status).toBe(403);
    expect(out.body).toContain("cross_origin");
  });

  it("5. a missing notification channel does not break chat", async () => {
    const health = (await (await fetch(`${BASE}/api/health`)).json()) as {
      notifications: { status: string };
    };
    expect(health.notifications.status).toBe("NOT CONFIGURED");
    const token = await validCsrfToken();
    expect(token, "GET / hands the browser a token").toMatch(/^[0-9a-f]{32}\.[A-Za-z0-9_-]+$/);
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
  });

  it("2a. a browser request with a token that does not verify is rejected, and answered with a usable one", async () => {
    const out = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, "test-token-123") });
    expect(out.status).toBe(403);
    expect(out.body).toContain("csrf_token_invalid");
    const token = /"csrfToken":"([^"]+)"/.exec(out.body)?.[1] ?? "";
    expect(token, "the rejection carries a replacement token").toMatch(/^[0-9a-f]{32}\./);
    const retried = await chat("hi", { headers: browserHeaders(ALLOWED_ORIGIN, token) });
    expect(retried.status, "the token from the rejection works").toBe(200);
  });

  it("6. a fresh session with no cookies at all gets a reply", async () => {
    const out = await chat("hi");
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
  });

  it("7. an old/foreign conversation id falls back to a new conversation", async () => {
    const out = await chat("hi", {
      conversationId: "00000000-0000-4000-8000-000000000000",
    });
    expect(out.status).toBe(200);
    expect(out.reply?.length ?? 0).toBeGreaterThan(0);
    expect(out.conversationId).toBeDefined();
    expect(out.conversationId).not.toBe("00000000-0000-4000-8000-000000000000");
  });

  it("8. health runs a real self-test and passes the required checks", async () => {
    const res = await fetch(`${BASE}/api/health`);
    const body = (await res.json()) as {
      status: string;
      checks: Array<{ name: string; state: string; detail: string }>;
      reasons: string[];
    };
    expect(res.status).toBe(200);
    const byName = new Map(body.checks.map((c) => [c.name, c]));
    for (const name of ["database", "migrations", "schema", "encryption", "sessions", "dialog"]) {
      expect({ name, state: byName.get(name)?.state }).toEqual({ name, state: "pass" });
    }
    expect(body.status).toBe("ok");
    // the missing mail channel is a warning, not a failure
    expect(byName.get("notifications")?.state).toBe("warn");
    expect(body.reasons.join(" ")).toContain("NOT CONFIGURED");
  });

  it("9. production responses carry a Secure CSRF cookie and upgrade-insecure-requests", async () => {
    const res = await fetch(`${BASE}/`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(setCookie).toContain("voxrelay_csrf=");
    expect(setCookie.toLowerCase()).toContain("secure");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age=31536000/);
  });

  /* ---------------- P0 hardening, over the wire ---------------- */

  it("10. /api/debug/dialog does not exist in production", async () => {
    const token = await validCsrfToken();
    const res = await fetch(`${BASE}/api/debug/dialog?conversationId=00000000-0000-4000-8000-000000000000`, {
      headers: browserHeaders(ALLOWED_ORIGIN, token),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toBe("Not found");
  });

  it("11. chat accepts every locale the picker offers, and only those (16.6)", async () => {
    for (const locale of ["en", "bn", "hi", "ar", "ur"]) {
      const res = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hi", locale }),
      });
      expect({ locale, status: res.status }).toEqual({ locale, status: 200 });
      await res.text();
    }
    const bad = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi", locale: "fr" }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("invalid_request");
  });

  it("12. another session's conversationId is not adopted, and its history stays shut", async () => {
    const mine = await chat("hi");
    expect(mine.conversationId).toMatch(/^[0-9a-f-]{36}$/);

    /* a second request with no session cookie is a different session */
    const other = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi", conversationId: mine.conversationId }),
    });
    const body = await other.text();
    expect(other.status).toBe(200);
    const adopted = body.match(/"conversationId":"([0-9a-f-]+)"/)?.[1];
    expect(adopted).toBeDefined();
    expect(adopted).not.toBe(mine.conversationId);
    expect(body).not.toContain("Reply failed");

    const peek = await fetch(`${BASE}/api/conversations/${mine.conversationId}`);
    expect(peek.status).toBe(404);
  });
});
