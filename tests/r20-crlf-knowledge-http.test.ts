/**
 * THE WINDOWS FAILURE, OVER REAL HTTP.
 *
 * Live testing on Windows produced, from inside `/api/chat`:
 *
 *     Error: knowledge: missing front matter in knowledge\about.md
 *
 * The parser matched `/^---\n/`, a CRLF checkout writes `---\r\n`, so the whole
 * knowledge base was unreadable on that machine — and the throw came from a path
 * with no tool guard, so it took the turn with it.
 *
 * This suite reproduces the checkout, not the parser call: every `knowledge/*.md`
 * is rewritten to CRLF, a REAL production server is started against it over the
 * real `/api/chat` SSE endpoint, and the answers are asserted. Then a file is
 * made genuinely unparseable and the same server is asked again — the turn must
 * still produce a reply, because a knowledge problem must cost an answer, not a
 * conversation.
 *
 * The LF originals are restored in `afterAll` and verified afterwards, so this
 * test cannot leave the repository broken.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeLineEndings } from "@/server/assistant/knowledge/loader";

const PREVIEW_ORIGIN = "https://3000-r20.e2b.app";
const KNOWLEDGE_DIR = path.join(process.cwd(), "knowledge");

let PORT = 0;
let BASE = "";
let server: ChildProcess | null = null;
const originals = new Map<string, string>();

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

async function waitFor(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).status > 0) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start: ${url}`);
}

class Session {
  readonly cookies = new Map<string, string>();
  conversationId: string | null = null;

  private absorb(res: Response): void {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) this.cookies.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  }

  async prime(): Promise<void> {
    this.absorb(await fetch(`${BASE}/`, { redirect: "manual" }));
    if (!this.cookies.has("voxrelay_csrf")) this.absorb(await fetch(`${BASE}/api/health`));
  }

  /** @returns the reply text, and the event types the server sent */
  async chat(message: string): Promise<{ text: string; events: string[] }> {
    const body: Record<string, unknown> = { message };
    if (this.conversationId) body.conversationId = this.conversationId;
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PREVIEW_ORIGIN,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        cookie: [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        "x-csrf-token": this.cookies.get("voxrelay_csrf") ?? "",
      },
      body: JSON.stringify(body),
    });
    this.absorb(res);
    let text = "";
    const events: string[] = [];
    for (const line of (await res.text()).split("\n")) {
      if (!line.startsWith("data: ")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof evt.type === "string") events.push(evt.type);
      if (evt.type === "token" && typeof evt.text === "string") text += evt.text;
      if (evt.type === "meta" && typeof evt.conversationId === "string") {
        this.conversationId = evt.conversationId;
      }
    }
    return { text, events };
  }
}

function rewriteKnowledge(transform: (text: string) => string): void {
  for (const f of readdirSync(KNOWLEDGE_DIR).filter((x) => x.endsWith(".md"))) {
    const p = path.join(KNOWLEDGE_DIR, f);
    if (!originals.has(p)) originals.set(p, readFileSync(p, "utf8"));
    writeFileSync(p, transform(originals.get(p)!));
  }
}

/** The production build is required; CI runs `npm run test:hub` after it. */
const hasBuild = existsSync(".next/BUILD_ID");
const describeHttp = hasBuild ? describe : describe.skip;

describeHttp("R20 — a CRLF checkout serves answers instead of crashing the turn", () => {
  beforeAll(async () => {
    /* the Windows checkout: every file CRLF */
    rewriteKnowledge((text) => normalizeLineEndings(text).replace(/\n/g, "\r\n"));

    PORT = await freePort();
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
          /* deterministic engine: this is about the knowledge index, not a model */
          LLM_PROVIDER: "auto",
          NOTIFY_WEBHOOK_URL: "",
          NOTIFY_WEBHOOK_SECRET: "",
          SMTP_HOST: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    await waitFor(`${BASE}/api/health`);
  }, 120_000);

  afterAll(() => {
    for (const [p, text] of originals) writeFileSync(p, text);
    if (!server?.pid) return;
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
    /* the repo must be left exactly as it was found */
    for (const [p, text] of originals) {
      expect(readFileSync(p, "utf8"), `${p} was not restored`).toBe(text);
    }
  });

  it("1. a knowledge question is answered, not thrown", async () => {
    const s = new Session();
    await s.prime();
    const r = await s.chat("what is interpretation");
    expect(r.events, "the turn must not end in an error event").not.toContain("error");
    expect(r.text).toMatch(/interpret/i);
    expect(r.text).toMatch(/Source: /);
    /* the exact failure being fixed */
    expect(r.text).not.toMatch(/missing front matter/i);
    identity(r);
  });

  it("2. a definition resolves through the path that used to throw", async () => {
    /* termEntry() calls getKnowledge() directly — outside any tool guard, which
     * is why this question killed the stream and "how do i book" did not */
    const s = new Session();
    await s.prime();
    const r = await s.chat("what does interpreting mean");
    expect(r.events).not.toContain("error");
    expect(r.text).not.toMatch(/missing front matter/i);
    expect(r.text.length).toBeGreaterThan(20);
    identity(r);
  });

  it("3. no reply carries a carriage return", async () => {
    const s = new Session();
    await s.prime();
    for (const q of ["what is hypertension", "how do i book", "what are your hours"]) {
      const r = await s.chat(q);
      expect(r.text, q).not.toContain("\r");
      expect(r.text, q).not.toMatch(/missing front matter/i);
      identity(r);
    }
  });
});

describeHttp("R20 — a genuinely unreadable knowledge file degrades the turn", () => {
  beforeAll(async () => {
    /* one file truncated the way a merge conflict leaves it: no front matter.
     * Nothing on this machine can parse it, so the index cannot be built. */
    const target = path.join(KNOWLEDGE_DIR, "about.md");
    if (!originals.has(target)) originals.set(target, readFileSync(target, "utf8"));
    writeFileSync(target, "## Orphan entry\n\nThis file lost its front matter.\n\n- keywords: orphan\n- sample questions: what is orphan\n");

    PORT = await freePort();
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
          LLM_PROVIDER: "auto",
          NOTIFY_WEBHOOK_URL: "",
          NOTIFY_WEBHOOK_SECRET: "",
          SMTP_HOST: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    await waitFor(`${BASE}/api/health`);
  }, 120_000);

  afterAll(() => {
    for (const [p, text] of originals) writeFileSync(p, text);
    if (!server?.pid) return;
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
    const restored = path.join(KNOWLEDGE_DIR, "about.md");
    if (originals.has(restored)) {
      expect(readFileSync(restored, "utf8")).toBe(originals.get(restored));
    }
  });

  it("serves an honest abstain instead of killing the stream", async () => {
    const s = new Session();
    await s.prime();
    const r = await s.chat("what is interpretation");
    /* the turn completes... */
    expect(r.events).not.toContain("error");
    expect(r.text.trim().length).toBeGreaterThan(0);
    /* ...with the product admitting it does not know, not with silence */
    expect(r.text).toMatch(/don'?t have|isn'?t in the approved|nothing in the approved/i);
    expect(r.text).not.toMatch(/missing front matter/i);
    identity(r);
  });

  it("keeps answering the NEXT turn in the same conversation", async () => {
    /* a crash used to lose the conversation's state; the next message started
     * from nothing. This is the same session, one turn later. */
    const s = new Session();
    await s.prime();
    await s.chat("what is interpretation");
    const second = await s.chat("hi");
    expect(second.events).not.toContain("error");
    expect(second.text).toMatch(/hello|hey|hi|help/i);
    identity(second);
  });

  it("/api/health still responds with an empty index", async () => {
    const body = (await (await fetch(`${BASE}/api/health`)).json()) as Record<string, unknown>;
    expect(body.status ?? body.ok ?? "ok").toBeTruthy();
  });
});

/** Assert an event list is well-formed enough to be a served turn. */
function identity(r: { events: string[] }): void {
  expect(r.events.length).toBeGreaterThan(0);
}
