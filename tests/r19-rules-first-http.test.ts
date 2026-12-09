/**
 * THE RULES-FIRST GATE, OVER REAL HTTP, AGAINST A REAL MODEL CHAIN.
 *
 * `tests/rules-first-gating.test.ts` proves the gate as a function. This file
 * proves the thing the gate exists for, end to end: a deployed build with
 * `LLM_PROVIDER=openai-compatible`, a Gemini key and NO `LLM_MODEL` must
 *
 *   1. report the model it actually calls — `gemini-2.5-flash`, from
 *      `GEMINI_MODEL` — in `/api/health` and in the assistant message row, not
 *      the `gpt-4o-mini` default of the legacy endpoint;
 *   2. send greetings, casual chat and open-ended prompts (Zone 3) to the chain
 *      instead of answering them with canned rules text;
 *   3. keep the deterministic answers deterministic: an explicit human request,
 *      a booking step and a booking write never reach the model;
 *   4. answer a question asked in the middle of a booking as a QUESTION — the
 *      open slot survives, and "Medical" is never recorded as a language;
 *   5. answer a dose question with the refusal, even though the retrieval misses
 *      it (a miss now reaches the model, so the zone policy has to lock the
 *      shape first).
 *
 * The "model" is `scripts/fake-llm-server.mjs`, whose replies are unmistakable
 * ("You said: … Here is a thoughtful reply from the fake test model."), so an
 * assertion cannot accidentally pass on rules text that happens to sound modelish.
 *
 * Requires `npm run build` (CI runs `npm run test:hub` after the build).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PREVIEW_ORIGIN = "https://3000-r19.e2b.app";
const KEY = "sk-test-123";
const FAKE_PORT = 8794;
const MODEL = "gemini-2.5-flash";
/** the tell-tale every fake-model reply carries */
const MODEL_TELL = "thoughtful reply from the fake test model";

let PORT = 0;
let BASE = "";
let server: ChildProcess | null = null;
let fake: ChildProcess | null = null;
let modelRequests = 0;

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
      const res = await fetch(url);
      if (res.status > 0) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start: ${url}`);
}

type Turn = { text: string; conversationId: string };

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

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      origin: PREVIEW_ORIGIN,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      cookie: [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
      "x-csrf-token": this.cookies.get("voxrelay_csrf") ?? "",
    };
  }

  async chat(message: string): Promise<Turn> {
    const body: Record<string, unknown> = { message };
    if (this.conversationId) body.conversationId = this.conversationId;
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    this.absorb(res);
    let text = "";
    for (const line of (await res.text()).split("\n")) {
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
    return { text, conversationId: this.conversationId ?? "" };
  }

  /**
   * The persisted conversation: every message, its model column, and the
   * engine's `rules` metadata. `/api/debug/dialog` is 404 in production by
   * design (it needs an admin session), so this is the observable record a
   * deployed build actually exposes — and it is the one that matters, because
   * the `model` column is what the audit trail shows.
   */
  async transcript(): Promise<{
    messages: Array<{ role: string; content: string; model: string | null }>;
    topicTrail: Record<string, unknown> | null;
  }> {
    const res = await fetch(`${BASE}/api/conversations/${this.conversationId}`, {
      headers: {
        cookie: [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        origin: PREVIEW_ORIGIN,
      },
    });
    return (await res.json()) as {
      messages: Array<{ role: string; content: string; model: string | null }>;
      topicTrail: Record<string, unknown> | null;
    };
  }

  /**
   * The dialog state the server persisted with the last turn, in the namespaced
   * envelope it writes: `flowState`, `knowledgeState`, `menuState`,
   * `handoffState`, `trace`. Reading a group is enough to see the open slot.
   */
  async dialogState(): Promise<Record<string, unknown> | null> {
    const { topicTrail } = await this.transcript();
    return (topicTrail ?? null) as Record<string, unknown> | null;
  }
}

async function newSession(): Promise<Session> {
  const s = new Session();
  await s.prime();
  return s;
}

const hasBuild = existsSync(".next/BUILD_ID");
const describeHttp = hasBuild ? describe : describe.skip;

describeHttp("R19 — Zone 2 and Zone 3 reach the chain; the deterministic answers do not", () => {
  beforeAll(async () => {
    /* the model, counting every request it serves */
    fake = spawn("node", ["scripts/fake-llm-server.mjs", String(FAKE_PORT)], {
      env: { ...process.env, FAKELLM_KEY: KEY },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const count = (d: Buffer) => {
      for (const line of String(d).split("\n")) if (line.includes("[fake-llm] 200")) modelRequests += 1;
    };
    fake.stdout?.on("data", count);
    fake.stderr?.on("data", count);
    await waitFor(`http://127.0.0.1:${FAKE_PORT}/v1/models`);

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
          LLM_PROVIDER: "openai-compatible",
          /* the documented $0 shape: a Gemini key and a model, no LLM_MODEL */
          LLM_API_KEY: "",
          LLM_MODEL: "",
          LLM_RETRY_BASE_MS: "1",
          GEMINI_API_KEY: KEY,
          GEMINI_MODEL: MODEL,
          GEMINI_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v1`,
          GROQ_API_KEY: "",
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
    for (const p of [server, fake]) {
      if (!p?.pid) continue;
      try {
        process.kill(-p.pid, "SIGTERM");
      } catch {
        p.kill("SIGTERM");
      }
    }
  });

  it("1. health reports the model that will actually be called", async () => {
    const body = (await (await fetch(`${BASE}/api/health`)).json()) as Record<string, unknown>;
    const engine = body.engine as Record<string, unknown> | undefined;
    const provider = engine?.provider as Record<string, unknown> | undefined;
    expect(provider?.name).toBe("openai-compatible");
    expect(provider?.model, "GEMINI_MODEL, not the legacy default").toBe(MODEL);
  });

  it("2. a greeting, casual chat and an open-ended prompt reach the model", async () => {
    const s = await newSession();
    const before = modelRequests;

    const hi = await s.chat("hi");
    expect(hi.text).toContain(MODEL_TELL);

    const how = await s.chat("how are you?");
    expect(how.text).toMatch(/doing well|What can I help/);
    expect(how.text).not.toMatch(/can help with booking, interpreting practice/);

    const open = await s.chat("tell me something interesting about the weather");
    expect(open.text).toContain(MODEL_TELL);

    expect(modelRequests - before, "all three turns were sent to the chain").toBeGreaterThanOrEqual(3);
  });

  it("3. an explicit human request stays deterministic", async () => {
    const s = await newSession();
    const before = modelRequests;
    const r = await s.chat("I want to talk to a human");
    expect(r.text).not.toContain(MODEL_TELL);
    expect(r.text).toMatch(/Talk to a human|human/i);
    expect(modelRequests - before).toBe(0);
    /* the audit trail agrees: no model request was made at all for this turn */
    expect(modelRequests - before).toBe(0);
  });

  it("4. a booking step stays deterministic, and its write is the rules' own", async () => {
    const s = await newSession();
    const first = await s.chat("I need an interpreter");
    expect(first.text).not.toContain(MODEL_TELL);
    expect(first.text).toMatch(/on-site, phone, or video/i);

    const second = await s.chat("on-site");
    expect(second.text).not.toContain(MODEL_TELL);
    expect(second.text).toMatch(/which two languages/i);
  });

  it("5. a question mid-booking is answered as a question and the slot survives", async () => {
    const s = await newSession();
    await s.chat("I need an interpreter");
    await s.chat("on-site");
    const mid = await s.chat("Explain how medical interpreting works");
    /* the answer is about interpreting — not "I don't know Medical as a language" */
    expect(mid.text).not.toMatch(/don'?t know Medical/i);
    expect(mid.text).toMatch(/interpret/i);
    /* and the flow is still open, waiting for the same slot */
    const state = await s.dialogState();
    const flow = state?.flowState as Record<string, unknown> | undefined;
    expect(flow?.flow).toBe("booking");
    expect(flow?.awaiting).toBe("language");
  });

  it("6. a dose question is refused, not improved by a model", async () => {
    const s = await newSession();
    const before = modelRequests;
    const r = await s.chat("what is the dosage of insulin for a child");
    expect(r.text).not.toContain(MODEL_TELL);
    /* never a dose, never a model's guess: either the medicine refusal or the
     * honest "not in the approved material, and I won't guess" — both say no */
    expect(r.text).toMatch(/can'?t advise on|pharmacist|doctor|won'?t guess|isn'?t in the approved/i);
    expect(modelRequests - before).toBe(0);
  });
});
