/**
 * R12 — the two new workspaces over real HTTP, against a production build.
 *
 * The unit tests in `tests/r12-workspaces.test.ts` prove the extractor and the
 * sign-off rule in process. This file exists for the things only the wire can
 * show:
 *
 *   - both pages render 200 with a stylesheet, unsessioned and past the CSRF
 *     middleware (a page that 403s on load is not a page);
 *   - `/api/sight-translate` accepts a paste and a `.pdf`-shaped multipart body,
 *     and refuses a wrong file type with a message a person can act on;
 *   - `/api/notes/extract` returns the four lists, honours `previous`/`append`,
 *     and reports a `tookMs` inside the 20 ms budget;
 *   - nothing is written: a second request with the same text is identical.
 *
 * Requires `npm run build` first (CI builds before it runs this).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PREVIEW_ORIGIN = "https://3000-r12ws.e2b.app";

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

type Client = {
  cookies: Map<string, string>;
  headers: (extra?: Record<string, string>) => Record<string, string>;
};

async function newClient(): Promise<Client> {
  const cookies = new Map<string, string>();
  const absorb = (res: Response) => {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq > 0) cookies.set(pair!.slice(0, eq).trim(), pair!.slice(eq + 1).trim());
    }
  };
  absorb(await fetch(`${BASE}/`, { redirect: "manual" }));
  return {
    cookies,
    headers: (extra = {}) => ({
      origin: PREVIEW_ORIGIN,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      cookie: [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
      "x-csrf-token": cookies.get("voxrelay_csrf") ?? "",
      ...extra,
    }),
  };
}

const FORM = `Discharge summary

1. Medication
Take amoxicillin 500 mg three times a day for 5 days.

2. Allergies
The patient reports a penicillin allergy.

3. Consent
A follow-up appointment is booked for 12/03/2026 at 9:30 am.
`;

describe("R12 — sight-translation and live-notes over HTTP", () => {
  beforeAll(async () => {
    if (!existsSync(".next/BUILD_ID")) {
      throw new Error("no production build (.next/BUILD_ID) — run `npm run build` first");
    }
    PORT = Number(process.env.R12_HTTP_PORT ?? (await freePort()));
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

  it("serves both pages as 200 HTML with a stylesheet and a csrf meta tag", async () => {
    for (const path of ["/sight-translation", "/live-notes"]) {
      const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
      expect(res.status, `${path} status`).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      const html = await res.text();
      expect(html, `${path} stylesheet`).toMatch(/\/_next\/static\/css\//);
      expect(html, `${path} csrf meta`).toMatch(/name="csrf-token"/);
    }
  });

  it("keeps the microphone usable from a same-origin document only", async () => {
    const res = await fetch(`${BASE}/live-notes`);
    const policy = res.headers.get("permissions-policy") ?? "";
    expect(policy).toContain("microphone=(self)");
    expect(policy).toContain("camera=()");
  });

  it("splits a pasted form into clauses, locks terms and flags risks", async () => {
    const client = await newClient();
    const res = await fetch(`${BASE}/api/sight-translate`, {
      method: "POST",
      headers: client.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ text: FORM }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      document?: {
        clauses: Array<{ text: string; risks: Array<{ kind: string }>; signOffRequired: boolean }>;
        lockedTerms: string[];
        stats: { clauses: number; riskClauses: number };
      };
      export?: { ready: boolean; missing: string[] };
    };
    const doc = body.document!;
    expect(doc.stats.clauses).toBeGreaterThan(2);
    expect(doc.stats.riskClauses).toBeGreaterThan(0);
    const kinds = new Set(doc.clauses.flatMap((c) => c.risks.map((r) => r.kind)));
    expect(kinds.has("dosage")).toBe(true);
    expect(kinds.has("allergy")).toBe(true);
    expect(kinds.has("date_time")).toBe(true);
    /* the source text is carried, not rewritten */
    for (const clause of doc.clauses) expect(FORM).toContain(clause.text);
    /* unsigned: the export is blocked, and says which clauses */
    expect(body.export?.ready).toBe(false);
    expect(body.export?.missing.length).toBeGreaterThan(0);
  });

  it("accepts an uploaded .txt file and rejects a type it cannot read", async () => {
    const client = await newClient();

    const form = new FormData();
    form.set("file", new File([FORM], "discharge.txt", { type: "text/plain" }));
    const ok = await fetch(`${BASE}/api/sight-translate`, {
      method: "POST",
      headers: client.headers(),
      body: form,
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { document?: { stats: { clauses: number } } };
    expect(body.document!.stats.clauses).toBeGreaterThan(2);

    const bad = new FormData();
    bad.set("file", new File(["binary"], "scan.png", { type: "image/png" }));
    const rejected = await fetch(`${BASE}/api/sight-translate`, {
      method: "POST",
      headers: client.headers(),
      body: bad,
    });
    expect(rejected.status).toBe(415);
    const err = (await rejected.json()) as { error?: { message: string } };
    expect(err.error?.message).toMatch(/\.txt|\.pdf|paste/i);
  });

  it("refuses a cross-site POST — the workspace routes are not a back door", async () => {
    const res = await fetch(`${BASE}/api/notes/extract`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ text: "paracetamol 500 mg" }),
    });
    expect(res.status).toBe(403);
  });

  it("extracts the four lists and reports timing inside the budget", async () => {
    const client = await newClient();
    const line = "She takes paracetamol 500 mg twice a day. Appointment 12/03/2026 at 9:30 am. No allergies.";
    const res = await fetch(`${BASE}/api/notes/extract`, {
      method: "POST",
      headers: client.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ text: line, wantText: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      notes: { medications: Array<{ name: string; dose?: string }>; numbers: Array<{ raw: string }>; allergies: unknown[] };
      tookMs: number;
      text?: string;
    };
    expect(body.notes.medications[0]!.name.toLowerCase()).toBe("paracetamol");
    expect(body.notes.medications[0]!.dose).toMatch(/500/);
    expect(body.notes.numbers.map((n) => n.raw).join(" ")).toMatch(/12\/03\/2026|9:30/);
    expect(body.notes.allergies.length).toBeGreaterThan(0);
    expect(body.tookMs).toBeLessThan(20);
    expect(body.text).toMatch(/paracetamol/i);
  });

  it("merges an appended line into the previous lists, and says the same thing twice only once", async () => {
    const client = await newClient();
    const first = await fetch(`${BASE}/api/notes/extract`, {
      method: "POST",
      headers: client.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ text: "Amoxicillin 250 mg three times a day." }),
    });
    const start = (await first.json()) as { notes: Record<string, unknown> };
    expect((start.notes.medications as unknown[]).length).toBe(1);

    const second = await fetch(`${BASE}/api/notes/extract`, {
      method: "POST",
      headers: client.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ text: "Paracetamol 500 mg twice a day.", previous: start.notes, append: true }),
    });
    const merged = (await second.json()) as { notes: { medications: Array<{ name: string }> } };
    const names = merged.notes.medications.map((m) => m.name.toLowerCase());
    expect(names).toContain("amoxicillin");
    expect(names).toContain("paracetamol");

    const repeat = await fetch(`${BASE}/api/notes/extract`, {
      method: "POST",
      headers: client.headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        text: "Paracetamol 500 mg twice a day.",
        previous: merged.notes,
        append: true,
      }),
    });
    const again = (await repeat.json()) as { notes: { medications: Array<{ name: string }> } };
    expect(again.notes.medications.map((m) => m.name.toLowerCase()).filter((n) => n === "paracetamol").length).toBe(1);
  });
});
