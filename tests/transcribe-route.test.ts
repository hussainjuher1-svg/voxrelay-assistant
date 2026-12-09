import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";

/**
 * `POST /api/transcribe` and `GET /api/transcribe`, driven as handlers.
 *
 * The route is the security boundary, not the helper: this file proves the
 * ORDER of the checks (a 50 MB body is rejected before a byte of it is read into
 * a buffer), the rate limit, and that an unconfigured deployment answers 501 so
 * the UI can hide a button that cannot work.
 */

const KEY = "sk-test-123";
const PORT = 8793;
const ROOT = `http://127.0.0.1:${PORT}/v1`;

let server: ChildProcess | null = null;

const ENV_KEYS = ["TRANSCRIBE_ENABLED", "GROQ_API_KEY", "GROQ_BASE_URL"] as const;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) if (!(k in saved)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const AUDIO = "OggS-fake-opus-payload-for-tests-0123456789";

/**
 * A fresh module graph per test, because the route keeps its rate-limiter in
 * module scope — which is exactly what we want to test, and exactly what makes a
 * shared import useless across cases.
 */
async function freshRoute() {
  vi.resetModules();
  return import("@/app/api/transcribe/route");
}

/** Distinct client each time: the limiter is keyed on x-forwarded-for. */
let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter % 250}`;
}

/**
 * A real multipart upload, which is what the browser sends.
 *
 * `content-type` is deliberately NOT passed: Request derives it, including the
 * boundary, from the FormData. Setting it by hand produces a body the server
 * cannot parse.
 */
function post(
  audio: string = AUDIO,
  mime = "audio/webm",
  headers: Record<string, string> = {},
) {
  const form = new FormData();
  form.set("audio", new Blob([audio], { type: mime }), "recording.webm");
  return new Request("http://localhost/api/transcribe", {
    method: "POST",
    body: form,
    headers: { "x-forwarded-for": nextIp(), ...headers },
  });
}

beforeAll(async () => {
  server = spawn("node", ["scripts/fake-llm-server.mjs", String(PORT)], {
    env: { ...process.env, FAKELLM_KEY: KEY },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await fetch(`${ROOT}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}` },
        body: "{}",
      });
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("fake server did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

afterAll(() => {
  server?.kill("SIGTERM");
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  setEnv({ TRANSCRIBE_ENABLED: "1", GROQ_API_KEY: KEY, GROQ_BASE_URL: ROOT });
});

describe("GET /api/transcribe is the capability probe", () => {
  it("says 200 when the fallback can work", async () => {
    const { GET } = await freshRoute();
    const res = await GET();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ configured: true });
    /* the UI needs the allow-list to decide what to record, not to guess */
    expect(Array.isArray(json.mimeTypes)).toBe(true);
    expect(json.maxBytes).toBeGreaterThan(0);
  });

  it("answers 200 with configured:false when it cannot work, and never leaks the key", async () => {
    /* A probe that errors is a probe the client has to special-case. The
     * capability is reported in the body; the status says the endpoint itself is
     * healthy. */
    setEnv({ GROQ_API_KEY: undefined });
    const { GET } = await freshRoute();
    const res = await GET();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).configured).toBe(false);
  });
});

describe("POST /api/transcribe", () => {
  it("returns the transcript", async () => {
    const { POST } = await freshRoute();
    const res = await POST(post(AUDIO));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.text).toBe("the patient reports chest pain since tuesday");
  });

  it("answers 501 when unconfigured rather than 500", async () => {
    setEnv({ GROQ_API_KEY: undefined });
    const { POST } = await freshRoute();
    const res = await POST(post(AUDIO));
    expect(res.status).toBe(501);
  });

  it("rejects a non-multipart body before reading it", async () => {
    const { POST } = await freshRoute();
    const res = await POST(
      new Request("http://localhost/api/transcribe", {
        method: "POST",
        body: AUDIO,
        headers: { "content-type": "text/html", "x-forwarded-for": nextIp() },
      }),
    );
    expect(res.status).toBe(415);
  });

  it("rejects an audio part whose type is not an audio type", async () => {
    const { POST } = await freshRoute();
    const res = await POST(post(AUDIO, "video/mp4"));
    expect(res.status).toBe(415);
  });

  it("rejects an oversized body from the declared length, without buffering it", async () => {
    const { POST } = await freshRoute();
    /* 100 MB declared. If the route buffered first, this test would allocate
     * 100 MB and then reject — the point is that it never gets that far. */
    const res = await POST(post(AUDIO, "audio/webm", {
      "content-length": String(100 * 1024 * 1024),
    }));
    expect(res.status).toBe(413);
  });

  it("rejects an empty recording", async () => {
    const { POST } = await freshRoute();
    const res = await POST(post(""));
    expect(res.status).toBe(400);
  });

  it("rate limits one client, and does not rate limit its neighbour", async () => {
    const { POST } = await freshRoute();
    const victim = "198.51.100.7";
    const statuses: number[] = [];
    for (let i = 0; i < 16; i++) {
      const res = await POST(post(AUDIO, "audio/webm", { "x-forwarded-for": victim }));
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 12).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(12).every((s) => s === 429)).toBe(true);
    /* the next client is unaffected — the limit is per client, not global */
    const other = await POST(
      post(AUDIO, "audio/webm", { "x-forwarded-for": "198.51.100.8" }),
    );
    expect(other.status).toBe(200);
  });

  it("includes a Retry-After so the UI can wait instead of spinning", async () => {
    const { POST } = await freshRoute();
    const victim = "198.51.100.9";
    for (let i = 0; i < 12; i++) {
      await POST(post(AUDIO, "audio/webm", { "x-forwarded-for": victim }));
    }
    const res = await POST(post(AUDIO, "audio/webm", { "x-forwarded-for": victim }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("never echoes the audio back, and never puts it in an error", async () => {
    const { POST } = await freshRoute();
    const body = await (await POST(post(AUDIO, "video/mp4"))).text();
    expect(body).not.toContain("OggS");
  });

  it("reports a vendor failure without inventing a transcript", async () => {
    setEnv({ GROQ_API_KEY: "wrong" });
    const { POST } = await freshRoute();
    const res = await POST(post(AUDIO));
    expect(res.status).toBeGreaterThanOrEqual(400);
    const json = await res.json();
    expect(json.text).toBeUndefined();
  });
});
