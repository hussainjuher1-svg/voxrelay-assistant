/**
 * R5 — end-to-end over real HTTP.
 *
 * Everything here goes through POST /api/chat with a real cookie jar and real
 * conversation ids, against a spawned production build. Nothing imports a route
 * handler or calls runDialog(): R1–R4 proved the engine in process, and this
 * file exists because that is exactly the gap — a session cookie that never
 * came back, a conversation id that was ignored, a 403 from the middleware are
 * all invisible to an in-process test.
 *
 * Scenarios (all six from the R5 brief):
 *   1. booking happy path → a real BK- reference over the wire
 *   2. handoff → the request is accepted and the reply never promises a person
 *   3. cancel → the booking made in (1) is cancelled with id + contact
 *   4. refresh → the same conversation id + cookie resumes mid-flow
 *   5. parallel sessions → six concurrent conversations never mix
 *   6. IDOR → another session cannot read this conversation
 *
 * Requires `npm run build` first (CI builds before it runs this).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PREVIEW_ORIGIN = "https://3000-r5e2e.e2b.app";

let PORT = 0;
let BASE = "";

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

let server: ChildProcess | null = null;
let serverLog = "";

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

/* ------------------------------------------------------------------ */
/* a browser, roughly: cookies in, cookies out, SSE parsed             */
/* ------------------------------------------------------------------ */

type ChatTurn = { conversationId?: string; text: string; events: Array<Record<string, unknown>> };

class Session {
  readonly cookies = new Map<string, string>();
  conversationId: string | null = null;

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private absorb(res: Response): void {
    const raw = res.headers.getSetCookie?.() ?? [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) this.cookies.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  }

  /** First request of a session: get the CSRF + session cookies the server sets. */
  async prime(): Promise<void> {
    const res = await fetch(`${BASE}/`, { redirect: "manual" });
    this.absorb(res);
    if (!this.cookies.has("voxrelay_csrf")) {
      /* the middleware sets it on any document request; if a deployment sets it
         lazily, fall back to the health endpoint */
      this.absorb(await fetch(`${BASE}/api/health`));
    }
  }

  private headers(): Record<string, string> {
    const csrf = this.cookies.get("voxrelay_csrf") ?? "";
    return {
      "content-type": "application/json",
      origin: PREVIEW_ORIGIN,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      cookie: this.cookieHeader(),
      "x-csrf-token": csrf,
    };
  }

  async chat(message: string, conversationId?: string | null): Promise<ChatTurn> {
    const body: Record<string, unknown> = { message };
    if (conversationId ?? this.conversationId) {
      body.conversationId = conversationId ?? this.conversationId;
    }
    const res = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    this.absorb(res);
    const raw = await res.text();
    const events: Array<Record<string, unknown>> = [];
    let text = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } catch {
        continue;
      }
      events.push(evt);
      if (evt.type === "token" && typeof evt.text === "string") text += evt.text;
      if (evt.type === "meta" && typeof evt.conversationId === "string") {
        this.conversationId = evt.conversationId;
      }
    }
    return { conversationId: this.conversationId ?? undefined, text, events };
  }

  async handoff(): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${BASE}/api/handoff`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ conversationId: this.conversationId, reason: "user asked" }),
    });
    this.absorb(res);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async conversation(id: string): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${BASE}/api/conversations/${id}`, {
      headers: { cookie: this.cookieHeader(), origin: PREVIEW_ORIGIN },
    });
    this.absorb(res);
    return { status: res.status, body: await res.json().catch(() => null) };
  }
}

async function newSession(): Promise<Session> {
  const s = new Session();
  await s.prime();
  return s;
}

/** The next answer in a booking flow, chosen from what the bot just asked. */
function answerFor(question: string): string | null {
  const q = question.toLowerCase();
  /* order matters: "What timezone…" also contains "what time" */
  if (/timezone/.test(q)) return "yes";
  if (/what do you need|on-site|phone, or video/.test(q)) return "On-site";
  if (/which two languages|language pair/.test(q)) return "Bengali and English";
  if (/what date/.test(q)) return "tomorrow";
  if (/what time should it start|what time works|what time/.test(q)) return "9am";
  if (/email or phone|reach you|contact/.test(q)) return "e2e@clinic.test";
  if (/how long/.test(q)) return "1 hour";
  if (/specialty|reason/.test(q)) return "skip";
  if (/anything to add|notes/.test(q)) return "skip";
  return null;
}

describe("R5 — the six end-to-end scenarios over HTTP", () => {
  const bookingRefs: string[] = [];

  beforeAll(async () => {
    if (!existsSync(".next/BUILD_ID")) {
      throw new Error("no production build (.next/BUILD_ID) — run `npm run build` first");
    }
    PORT = Number(process.env.R5_HTTP_PORT ?? (await freePort()));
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
          /* no outbound notification in tests: the assertions are about HTTP
             and copy, not about mail delivery */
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

  it("1. booking happy path completes over the wire and returns a reference", async () => {
    const s = await newSession();
    const first = await s.chat("I need a Bengali interpreter for a clinic visit");
    expect(first.conversationId, "a conversation id comes back in the meta event").toBeTruthy();

    /* a slot another run already took is a normal product answer ("that slot is
     * already taken"), so the harness answers with the next candidate time
     * instead of failing — the test is about the wire, not about the timetable */
    const times = ["9am", "10am", "11am", "1pm", "2pm", "4:15pm", "5pm"];
    let timeIdx = 0;
    let last = first.text;
    for (let turn = 0; turn < 20; turn += 1) {
      if (/BK-[A-Z0-9-]+/i.test(last)) break;
      if (/confirm|look right|everything look/i.test(last)) {
        last = (await s.chat("yes")).text;
        continue;
      }
      /* the slot may already be taken by an earlier run: the bot offers
         alternatives and expects one of them, so take the first */
      const alternative = last.match(/[•·]\s*(\d{1,2}:\d{2})/);
      if (alternative) {
        last = (await s.chat(alternative[1]!)).text;
        continue;
      }
      if (/already taken/i.test(last)) {
        last = (await s.chat(times[timeIdx++ % times.length]!)).text;
        continue;
      }
      const answer = answerFor(last);
      expect(answer, `no answer mapped for the bot asking: ${last}`).not.toBeNull();
      last = (await s.chat(answer!)).text;
    }

    const ref = last.match(/BK-[A-Z0-9-]+/i)?.[0];
    expect(ref, `no booking reference in: ${last}`).toBeTruthy();
    bookingRefs.push(ref!);
    expect(last.toLowerCase()).not.toMatch(/mock|placeholder|example booking/);

    /* the conversation is really stored under the id the client was given */
    const stored = await s.conversation(first.conversationId!);
    expect(stored.status).toBe(200);
  }, 120_000);

  it("2. handoff is accepted and the copy never promises a person will call", async () => {
    const s = await newSession();
    await s.chat("I want to talk to a human");
    const res = await s.handoff();
    expect([200, 201]).toContain(res.status);
    expect(res.body).toMatchObject({ ok: true });

    const reply = (await s.chat("will someone call me?")).text;
    /* R0/R1 rule: the product may not promise a callback it cannot deliver */
    expect(reply.toLowerCase()).not.toMatch(/will (call|contact|reach) you|someone will/);
  }, 60_000);

  it("3. cancel works with the id and contact from the booking", async () => {
    expect(bookingRefs.length, "scenario 1 must run first").toBeGreaterThan(0);
    const s = await newSession();
    await s.chat("I need to cancel my booking");
    const withId = await s.chat(bookingRefs[0]!);
    expect(withId.text).toMatch(/contact|email|phone/i);
    const withContact = await s.chat("e2e@clinic.test");
    /* the flow looks the booking up first and asks for an explicit "cancel" —
       it must not destroy a booking on the strength of a contact match alone */
    expect(withContact.text).toMatch(/BK-/i);
    expect(withContact.text.toLowerCase()).toMatch(/cancel/);
    const asked = await s.chat("cancel");
    /* …and then a yes/no before anything is destroyed */
    expect(asked.text.toLowerCase()).toMatch(/reply yes or no|confirm/);
    const confirmed = await s.chat("yes");
    expect(confirmed.text.toLowerCase()).toMatch(/cancel(l)?ed|has been cancelled|is cancelled/);
  }, 60_000);

  it("4. a refresh resumes the same conversation mid-flow", async () => {
    const s = await newSession();
    await s.chat("I need an interpreter");
    const started = s.conversationId;
    /* the "refresh": a brand new page load with the same jar and the stored id */
    const resumed = await s.chat("On-site", started);
    expect(resumed.conversationId).toBe(started);
    /* the bot registered the answer instead of starting over */
    expect(resumed.text.toLowerCase()).not.toMatch(/what do you need/);

    /* and the history is readable: more than the two turns we just sent */
    const stored = (await s.conversation(started!)).body as {
      messages?: Array<{ role: string }>;
    };
    expect(stored.messages?.length ?? 0).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it("5. parallel sessions never share a conversation", async () => {
    const sessions = await Promise.all(Array.from({ length: 6 }, () => newSession()));
    const turns = await Promise.all(
      sessions.map((s, i) => s.chat(`hello, this is session ${i}`)),
    );
    const ids = turns.map((t) => t.conversationId);
    expect(new Set(ids).size).toBe(ids.length);

    /* each conversation is readable only by its own session, and holds only
       its own messages */
    for (let i = 0; i < sessions.length; i += 1) {
      const res = await sessions[i]!.conversation(ids[i]!);
      expect(res.status).toBe(200);
      const body = res.body as { messages?: Array<{ content?: string }> };
      const text = JSON.stringify(body.messages ?? []);
      const others = sessions.map((_, j) => j).filter((j) => j !== i);
      for (const j of others) {
        expect(text).not.toContain(`session ${j}`);
      }
    }
  }, 120_000);

  it("6. IDOR: another session cannot read this conversation", async () => {
    const owner = await newSession();
    const turn = await owner.chat("my private test message about a cardiology appointment");
    const id = turn.conversationId!;

    const stranger = await newSession();
    const res = await stranger.conversation(id);
    expect([403, 404]).toContain(res.status);
    expect(JSON.stringify(res.body ?? {})).not.toContain("cardiology appointment");

    /* and the owner still can — the block is authorization, not a broken route */
    const mine = await owner.conversation(id);
    expect(mine.status).toBe(200);
  }, 60_000);
});
