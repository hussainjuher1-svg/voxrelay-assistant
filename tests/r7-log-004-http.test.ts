/**
 * R7 STEP 0 — log-004 replayed over real HTTP.
 *
 * evals/golden/log-004.jsonl asserts the same twelve turns in process. This file
 * exists because the live chat is what broke: a session cookie, a conversation
 * id, the CSRF header and the SSE framing all sit between the transcript and
 * the engine, and an in-process replay cannot see any of them.
 *
 * Every expectation here is a substring the reply must contain (or must not),
 * taken from the golden. Nothing is retyped from a passing run: if the engine
 * regresses, this fails.
 *
 * Requires `npm run build` first (CI builds before it runs this).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PREVIEW_ORIGIN = "https://3000-r7e2e.e2b.app";
let PORT = 0;
let BASE = "";
let server: ChildProcess | null = null;
let serverLog = "";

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

async function waitForServer(timeoutMs = 60_000): Promise<void> {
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
  throw new Error(`server did not start within ${timeoutMs}ms\n${serverLog.slice(-2000)}`);
}

class Session {
  readonly cookies = new Map<string, string>();
  conversationId: string | null = null;

  private absorb(res: Response): void {
    const raw = res.headers.getSetCookie?.() ?? [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) this.cookies.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  }

  async prime(): Promise<void> {
    this.absorb(await fetch(`${BASE}/`, { redirect: "manual" }));
    if (!this.cookies.has("voxrelay_csrf")) this.absorb(await fetch(`${BASE}/api/health`));
  }

  private headers(): Record<string, string> {
    const cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    return {
      "content-type": "application/json",
      origin: PREVIEW_ORIGIN,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      cookie,
      "x-csrf-token": this.cookies.get("voxrelay_csrf") ?? "",
    };
  }

  async chat(message: string): Promise<string> {
    const body: Record<string, unknown> = { message };
    if (this.conversationId) body.conversationId = this.conversationId;
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    this.absorb(res);
    const raw = await res.text();
    let text = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (evt.type === "token" && typeof evt.text === "string") text += evt.text;
      if (evt.type === "meta" && typeof evt.conversationId === "string") {
        this.conversationId = evt.conversationId;
      }
    }
    return text;
  }
}

describe("R7 — log-004 over HTTP", () => {
  beforeAll(async () => {
    if (!existsSync(".next/BUILD_ID")) {
      throw new Error("no production build (.next/BUILD_ID) — run `npm run build` first");
    }
    PORT = Number(process.env.R7_HTTP_PORT ?? (await freePort()));
    BASE = `http://127.0.0.1:${PORT}`;
    server = spawn(
      "node",
      ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(PORT)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: "production",
          APP_ORIGINS: PREVIEW_ORIGIN,
          NOTIFY_WEBHOOK_URL: "",
          NOTIFY_WEBHOOK_SECRET: "",
          SMTP_HOST: "",
          NOTIFY_EMAIL_FROM: "",
          NOTIFY_EMAIL_TO: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    server.stdout?.on("data", (d) => {
      serverLog += String(d);
    });
    server.stderr?.on("data", (d) => {
      serverLog += String(d);
    });
    await waitForServer();
  }, 120_000);

  afterAll(() => {
    if (server?.pid) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        server.kill("SIGTERM");
      }
    }
  });

  it("survives the whole transcript and fills the service slot from \"site\"", async () => {
    const s = new Session();
    await s.prime();
    const replies: string[] = [];
    for (const t of [
      "What is consecutive interpreting?",
      "hi bro",
      "i need to book",
      "on site",
      "i mean i need on site",
      "what the hell",
      "no one",
      "i need to book",
      "site",
    ]) {
      replies.push(await s.chat(t));
    }

    /* A1 — the focused definition, over the wire */
    expect(replies[0]).toMatch(/consecutive interpreting/i);
    expect(replies[0]).toMatch(/simultaneous/i);
    expect(replies[0]).not.toMatch(/sight translation/i);
    expect(replies[0]).toMatch(/Source: /);

    /* A2/A3 — "on site" and "i mean i need on site" both fill the slot */
    expect(replies[3]).toMatch(/Which two languages/i);
    expect(replies[3]).not.toMatch(/didn't follow/i);
    expect(replies[4]).toMatch(/Which two languages/i);
    expect(replies[4]).not.toMatch(/isn't in the approved material/i);

    /* A4 — complaints never freeze the flow */
    for (const i of [5, 6, 7, 8]) {
      expect(replies[i], `turn ${i + 1}`).not.toMatch(/^Still on this one:/);
      expect(replies[i], `turn ${i + 1}`).toMatch(/language/i);
    }
  }, 120_000);

  it("\"what is\" with no term asks for the term, over the wire", async () => {
    const s = new Session();
    await s.prime();
    const reply = await s.chat("what is");
    expect(reply).toMatch(/tell me the term/i);
    expect(reply).not.toMatch(/Talk to a human/i);
    expect(reply).not.toMatch(/as an interpreting language/i);
  }, 60_000);
});
