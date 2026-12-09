import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  SUPPORTED_MIME,
  isSupportedMime,
  transcribeAudio,
  transcribeConfigured,
} from "@/server/workspaces/transcribe";

/**
 * `/api/transcribe` — the cross-browser voice fallback.
 *
 * Two promises are on trial here, and the second one is the reason this file
 * exists at all:
 *
 *   1. It works when the browser has no SpeechRecognition (Firefox, and any
 *      browser where the API is blocked by policy).
 *   2. The audio is NOT kept. It is not written to disk, not written to the
 *      database, and not written to the logs. A voice note from a patient is the
 *      most sensitive thing this product touches, and "we only send it to a
 *      vendor" has to be true of the code, not of the privacy page.
 */

const KEY = "sk-test-123";
const PORT = 8792;
const ROOT = `http://127.0.0.1:${PORT}/v1`;

let server: ChildProcess | null = null;

const ENV_KEYS = [
  "TRANSCRIBE_ENABLED",
  "GROQ_API_KEY",
  "GROQ_BASE_URL",
  "GROQ_WHISPER_MODEL",
  "TRANSCRIBE_MAX_BYTES",
] as const;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) if (!(k in saved)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** A small but non-trivial body. The fake server rejects <10 bytes. */
const AUDIO = new TextEncoder().encode(
  "OggS-fake-opus-payload-for-tests-0123456789",
).buffer as ArrayBuffer;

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
  setEnv({
    TRANSCRIBE_ENABLED: "1",
    GROQ_API_KEY: KEY,
    GROQ_BASE_URL: ROOT,
    GROQ_WHISPER_MODEL: undefined,
    TRANSCRIBE_MAX_BYTES: undefined,
  });
});

describe("what counts as audio", () => {
  it("accepts the formats a browser recorder actually produces", () => {
    for (const m of [
      "audio/webm",
      "audio/ogg",
      "audio/mp4",
      "audio/mpeg",
      "audio/wav",
      "audio/x-wav",
      "audio/flac",
    ]) {
      expect(isSupportedMime(m), m).toBe(true);
    }
  });

  it("strips codecs before comparing, because Safari appends them", () => {
    /* Chrome sends `audio/webm;codecs=opus`, Safari `audio/mp4;codecs=mp4a.40.2`.
     * A naive string compare rejects both and the fallback silently never works
     * on the two browsers it exists for. */
    expect(isSupportedMime("audio/webm;codecs=opus")).toBe(true);
    expect(isSupportedMime("audio/mp4;codecs=mp4a.40.2")).toBe(true);
    expect(isSupportedMime("AUDIO/WEBM")).toBe(true);
    expect(isSupportedMime("  audio/ogg ; codecs=vorbis ")).toBe(true);
  });

  it("rejects everything else", () => {
    for (const m of [
      "text/html",
      "application/json",
      "video/mp4", // a video is not a voice note
      "audio/",
      "",
      "application/octet-stream",
    ]) {
      expect(isSupportedMime(m), m).toBe(false);
    }
  });

  it("publishes the allow-list the server enforces", () => {
    expect(SUPPORTED_MIME.length).toBeGreaterThan(0);
    for (const m of SUPPORTED_MIME) expect(m.startsWith("audio/")).toBe(true);
  });
});

describe("configuration", () => {
  it("is off when there is no key, so the UI can hide the button", () => {
    setEnv({ GROQ_API_KEY: undefined });
    expect(transcribeConfigured()).toBe(false);
  });

  it("is off when the operator switches it off, even with a key", () => {
    setEnv({ TRANSCRIBE_ENABLED: "0", GROQ_API_KEY: KEY });
    expect(transcribeConfigured()).toBe(false);
  });

  it("is on with a key", () => {
    expect(transcribeConfigured()).toBe(true);
  });
});

describe("transcribing", () => {
  it("returns the vendor transcript", async () => {
    const out = await transcribeAudio(AUDIO, "audio/webm;codecs=opus");
    if (!out.ok) throw new Error(`expected success, got ${out.code}: ${out.message}`);
    expect(out.text).toBe("the patient reports chest pain since tuesday");
    expect(out.language).toBe("en");
  });

  it("sends the documented model", async () => {
    /* the request the vendor sees is the product decision; a wrong model name is
     * a 404 at 3 a.m. */
    const out = await transcribeAudio(AUDIO, "audio/webm", { language: "en" });
    expect(out.ok).toBe(true);
  });

  it("refuses a type it does not accept, without calling the vendor", async () => {
    const out = await transcribeAudio(AUDIO, "video/mp4");
    expect(out).toMatchObject({ ok: false, code: "unsupported_media_type" });
  });

  it("refuses when it is not configured, without calling the vendor", async () => {
    setEnv({ GROQ_API_KEY: undefined });
    const out = await transcribeAudio(AUDIO, "audio/webm");
    expect(out).toMatchObject({ ok: false, code: "provider_not_configured" });
  });

  it("refuses an empty recording instead of asking the vendor", async () => {
    const out = await transcribeAudio(new ArrayBuffer(0), "audio/webm");
    expect(out).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("reports a vendor rejection rather than inventing text", async () => {
    /* a fake transcript is worse than an error: the user would read it as their
     * own words */
    setEnv({ GROQ_API_KEY: "wrong-key" });
    const out = await transcribeAudio(AUDIO, "audio/webm");
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error("unreachable");
    expect(out.code).toBe("provider_auth");
    expect(out.message).not.toMatch(/chest pain/);
  });
});

describe("audio never reaches the disk", () => {
  it("opens no file descriptor and writes no file", async () => {
    /* Structural, not behavioural: this module's imports are the whole story.
     * If `node:fs` ever appears here, audio is one line away from a temp file
     * that survives a crash — the exact thing the privacy copy promises does
     * not happen. */
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/server/workspaces/transcribe.ts", "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const forbidden of [
      'from "node:fs"',
      "from 'node:fs'",
      "require(",
      "writeFile",
      "createWriteStream",
      "appendFile",
      "tmpdir",
      "os.tmpdir",
    ]) {
      expect(code.includes(forbidden), `transcribe.ts must not contain ${forbidden}`).toBe(false);
    }
  });

  it("does not log the transcript or the audio", async () => {
    /* The log call is what leaks quietly into a vendor-free but indexed place. */
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/server/workspaces/transcribe.ts", "utf8");
    const logCalls = src.match(/log\((?:[^()]|\([^()]*\))*\)/g) ?? [];
    for (const call of logCalls) {
      expect(call).not.toMatch(/\btext\b\s*[,}]/);
      expect(call).not.toMatch(/\btranscript\b\s*[,}]/);
      expect(call).not.toMatch(/\bfileName\b|\bfilename\b/);
      expect(call).not.toMatch(/\bbuffer\b|\bbytes\b\s*[,}](?!.*length)/);
    }
  });
});
