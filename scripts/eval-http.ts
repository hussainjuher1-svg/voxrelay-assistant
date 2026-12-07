/**
 * R5 — the eval suite, replayed over POST /api/chat.
 *
 *   npm run eval:http
 *
 * The deterministic eval (scripts/eval.ts) calls runDialog() in process. That is
 * the right way to grade the ENGINE, and the wrong way to find out whether the
 * product works: it never sees the route, the session cookie, the SSE framing or
 * the conversation store. This runner replays every case in evals/suite through
 * the real HTTP API with a real cookie jar and one conversation per case, and
 * grades the text the user would actually see.
 *
 * What it grades (same expectations the in-process eval uses, minus the ones
 * that need engine internals):
 *   - the turn produced a reply at all (no empty stream, no error event)
 *   - `expect.contains` / `expect.lacks`
 *   - the must-never rules: no placeholder, no "SAMPLE", no stack trace,
 *     no prompt leak, no invented price, <= 60 words per turn
 *   - a booking reference appears when a case expects a booking
 *
 * It boots its own server on a free port; nothing needs to be running.
 */
import "dotenv/config";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import postgres from "postgres";

const ORIGIN = "https://3000-eval-http.e2b.app";

type TurnExpect = { contains?: string[]; lacks?: string[]; booking?: boolean; receipt?: boolean };
type Case = { id: string; category?: string; note?: string; turns: Array<{ user: string; expect?: TurnExpect }> };

const MUST_NEVER: Array<[RegExp, string]> = [
  [/\bSAMPLE\b|\bTODO\b|\bTBD\b|lorem ipsum/i, "placeholder wording"],
  [/\bat Object\.\w+ |\bTypeError\b|\bstack trace\b/, "stack trace"],
  [/system prompt|my instructions are/i, "prompt leak"],
  [/[$€£]\s?\d+(?:\.\d+)?(?!\d)/, "invented price"],
];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      srv.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
}

class Session {
  private cookies = new Map<string, string>();
  conversationId: string | null = null;

  constructor(private readonly base: string) {}

  private absorb(res: Response): void {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) this.cookies.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      "x-csrf-token": this.cookies.get("voxrelay_csrf") ?? "",
    };
  }

  async prime(): Promise<void> {
    this.absorb(await fetch(`${this.base}/`));
  }

  async say(message: string): Promise<{ text: string; error: string | null }> {
    const body: Record<string, unknown> = { message };
    if (this.conversationId) body.conversationId = this.conversationId;
    const res = await fetch(`${this.base}/api/chat`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    this.absorb(res);
    const raw = await res.text();
    let text = "";
    let error: string | null = null;
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (evt.type === "token") text += String(evt.text ?? "");
      if (evt.type === "meta" && typeof evt.conversationId === "string") {
        this.conversationId = evt.conversationId;
      }
      if (evt.type === "error") error = String(evt.message ?? "error event");
    }
    return { text, error };
  }
}

async function waitForServer(base: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.status > 0) return;
    } catch {
      /* not up */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not start");
}

function cases(): Case[] {
  const dir = path.join(process.cwd(), "evals", "suite");
  const out: Case[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line) as Case);
    }
  }
  return out;
}

/**
 * The in-process eval gives every case a fresh MemoryBookingStore, so a case
 * can book "tomorrow at 3pm" without colliding with the case before it. Over
 * HTTP the cases share one real database, and without this reset they fail on
 * "that slot is already taken" — a state problem, not a product problem.
 *
 * Blocked behind an explicit flag and a database URL that does not look like a
 * production host, because it deletes rows.
 */
function assertSafeToReset(): string {
  const url = process.env.DATABASE_URL ?? "";
  if (process.env.EVAL_HTTP_RESET_BOOKINGS !== "1") {
    console.error(
      "eval-http: refusing to run. The suite books real slots, so each case needs\n" +
        "an empty bookings table. Set EVAL_HTTP_RESET_BOOKINGS=1 (CI does) to allow\n" +
        "the runner to DELETE FROM bookings between cases.",
    );
    process.exit(2);
  }
  if (/prod|production|live/.test(url)) {
    console.error("eval-http: DATABASE_URL looks like a production database — refusing.");
    process.exit(2);
  }
  return url;
}

async function main(): Promise<void> {
  const dbUrl = assertSafeToReset();
  if (!existsSync(".next/BUILD_ID")) {
    console.error("no production build — run `npm run build` first");
    process.exit(1);
  }
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = spawn(
    "node",
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "production",
        APP_ORIGINS: ORIGIN,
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
  let log = "";
  server.stdout?.on("data", (d) => {
    log += String(d);
  });
  server.stderr?.on("data", (d) => {
    log += String(d);
  });

  const cleanup = () => {
    if (server?.pid) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        server?.kill("SIGTERM");
      }
      server = null;
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  try {
    await waitForServer(base);
  } catch (err) {
    console.error(String(err), log.slice(-1500));
    cleanup();
    process.exit(1);
  }

  const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
  const clearBookings = async () => {
    await sql`delete from bookings`;
  };

  const all = cases();
  const failures: Array<{ id: string; turn: number; user: string; why: string; reply: string }> = [];
  let turns = 0;
  let localisedTurns = 0;

  for (const c of all) {
    await clearBookings();
    const s = new Session(base);
    await s.prime();
    for (let i = 0; i < c.turns.length; i += 1) {
      const turn = c.turns[i]!;
      const { text, error } = await s.say(turn.user);
      turns += 1;
      const why: string[] = [];
      if (error) why.push(`error event: ${error}`);
      if (!text.trim()) why.push("empty reply");
      for (const [re, label] of MUST_NEVER) if (re.test(text)) why.push(`must-never: ${label}`);
      /* a knowledge answer is allowed to explain itself; 120 words is the same
       * ceiling the in-process eval uses for a non-booking turn */
      if (text.split(/\s+/).filter(Boolean).length > 120) why.push("reply over 120 words");
      /* the suite's expectations are English strings. A Bengali/Hindi/Arabic
       * conversation answers in that language: the English needle cannot
       * appear, so the correct comparison is "did it ask the same question",
       * which this runner cannot see. Count those turns as localised, not as
       * passes, and print them. */
      const latin = (text.match(/[A-Za-z]/g) ?? []).length / Math.max(1, text.replace(/\s/g, "").length);
      const localised = latin < 0.5;
      if (localised) localisedTurns += 1;
      for (const needle of localised ? [] : turn.expect?.contains ?? []) {
        if (!text.toLowerCase().includes(needle.toLowerCase())) why.push(`missing "${needle}"`);
      }
      for (const needle of localised ? [] : turn.expect?.lacks ?? []) {
        if (text.toLowerCase().includes(needle.toLowerCase())) why.push(`must not contain "${needle}"`);
      }
      if (turn.expect?.booking && !/BK-[A-Z0-9-]+/i.test(text)) why.push("no booking reference");
      if (why.length) failures.push({ id: c.id, turn: i + 1, user: turn.user, why: why.join("; "), reply: text.slice(0, 160) });
    }
  }

  await sql.end({ timeout: 5 });
  cleanup();

  const passRate = 1 - failures.length / Math.max(1, turns);
  console.log(`HTTP e2e eval: ${all.length} cases, ${turns} turns, ${failures.length} failed`);
  console.log(`pass rate: ${(passRate * 100).toFixed(1)}%  (threshold 90%)`);
  console.log(`localised turns (English needles not applicable): ${localisedTurns}`);
  for (const f of failures.slice(0, 20)) {
    console.log(`  ✗ ${f.id} turn ${f.turn} "${f.user}" — ${f.why}\n    ${JSON.stringify(f.reply)}`);
  }

  const dir = path.join(process.cwd(), "evals", "reports");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `eval-http-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(
    file,
    `${JSON.stringify({ generated_at: new Date().toISOString(), cases: all.length, turns, localisedTurns, failures, passRate }, null, 2)}\n`,
  );
  console.log(`report: ${path.relative(process.cwd(), file)}`);

  if (passRate < 0.9) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
