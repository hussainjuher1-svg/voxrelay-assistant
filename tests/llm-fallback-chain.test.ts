import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "@/server/assistant/providers/llm/openai-compatible";
import { configuredRoutes, isFailoverError, chainStatus } from "@/server/assistant/providers/llm/chain";
import { ProviderError } from "@/server/assistant/providers/types";
import { resetProviderCache, getLLMProvider } from "@/server/assistant/providers";

/**
 * The $0 hybrid chain: Gemini Flash -> Groq -> local rules.
 *
 * Driven against `scripts/fake-llm-server.mjs`, which can BE two providers at
 * once: point one base URL at `/fail429` and the other at the root, and the chain
 * has a genuinely rate-limited primary and a genuinely working fallback, over
 * real HTTP, with no fetch mocking.
 */

const KEY = "sk-test-123";
const PORT = 8791;
const ROOT = `http://127.0.0.1:${PORT}/v1`;
const RATE_LIMITED = `http://127.0.0.1:${PORT}/fail429/v1`;

let server: ChildProcess | null = null;

const ENV_KEYS = [
  "LLM_PROVIDER",
  "LLM_API_KEY",
  "LLM_MODEL",
  "LLM_BASE_URL",
  "LLM_RETRY_BASE_MS",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_BASE_URL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "GROQ_BASE_URL",
] as const;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) if (!(k in saved)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** No provider configured: the clean baseline every test starts from. */
function clearProviders() {
  /* Every route knob, including the MODEL overrides: a model set by one test is
   * visible to the next through process.env, and the first version of this
   * helper left them behind. */
  setEnv({
    LLM_API_KEY: undefined,
    LLM_BASE_URL: undefined,
    GEMINI_API_KEY: undefined,
    GEMINI_BASE_URL: undefined,
    GEMINI_MODEL: undefined,
    GROQ_API_KEY: undefined,
    GROQ_BASE_URL: undefined,
    GROQ_MODEL: undefined,
  });
}

/**
 * Drive the chain through `stream()` on a turn that legitimately reaches the
 * wire.
 *
 * With LLM_PROVIDER=openai-compatible, `stream()` is the zone-policy path: a
 * greeting is answered from the deterministic reply and never posts, which is
 * correct behaviour and useless for testing failover. Passing
 * `deterministicSettled: false` with no deterministic reply and a Zone 3
 * question exercises exactly the case the chain exists for — the model is
 * consulted, and the FIRST provider is rate-limited or down.
 */
async function collect(p: OpenAICompatibleProvider): Promise<string> {
  let out = "";
  for await (const c of p.stream({
    messages: [{ role: "user", content: "tell me about the weather today please" }],
    temperature: 0.2,
    meta: {
      userTextRaw: "tell me about the weather today please",
      deterministicReply: "",
      deterministicSettled: false,
    },
  })) {
    out += c;
  }
  return out;
}

beforeAll(async () => {
  server = spawn("node", ["scripts/fake-llm-server.mjs", String(PORT)], {
    env: { ...process.env, FAKELLM_KEY: KEY },
    stdio: ["ignore", "pipe", "pipe"],
  });
  /* wait for the port, not a duration: a fixed sleep is how a suite becomes
   * flaky on a loaded CI runner */
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${ROOT}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "x", messages: [], stream: false }),
      });
      if (res.status < 500) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error("fake server did not start");
    await new Promise((r) => setTimeout(r, 100));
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
  resetProviderCache();
  setEnv({ LLM_RETRY_BASE_MS: "1", LLM_PROVIDER: "openai-compatible" });
  clearProviders();
});

describe("what is configured", () => {
  it("reports both free providers when both keys are present", () => {
    setEnv({ GEMINI_API_KEY: "g", GROQ_API_KEY: "q" });
    expect(configuredRoutes().map((r) => r.id)).toEqual(["gemini", "groq"]);
  });

  it("skips a provider with no key instead of failing", () => {
    setEnv({ GROQ_API_KEY: "q" });
    expect(configuredRoutes().map((r) => r.id)).toEqual(["groq"]);
    setEnv({ GEMINI_API_KEY: "g", GROQ_API_KEY: undefined });
    expect(configuredRoutes().map((r) => r.id)).toEqual(["gemini"]);
  });

  it("uses the documented model defaults, and lets env override them", () => {
    setEnv({ GEMINI_API_KEY: "g", GROQ_API_KEY: "q" });
    expect(configuredRoutes().map((r) => r.model)).toEqual([
      /* gemini-2.5-flash was retired on 2026-12-01; 3.5-flash-lite is what
       * Google routes that id to, and naming it explicitly is the point. */
      "gemini-3.5-flash-lite",
      "llama-3.3-70b-versatile",
    ]);
    setEnv({ GEMINI_MODEL: "gemini-2.5-flash-lite", GROQ_MODEL: "llama-3.1-8b-instant" });
    expect(configuredRoutes().map((r) => r.model)).toEqual([
      "gemini-2.5-flash-lite",
      "llama-3.1-8b-instant",
    ]);
  });

  it("never reports a key — only whether one exists", () => {
    setEnv({ GEMINI_API_KEY: "super-secret-value" });
    const json = JSON.stringify(chainStatus());
    expect(json).not.toContain("super-secret-value");
    expect(chainStatus()[0]).toEqual({
      id: "gemini",
      model: "gemini-3.5-flash-lite",
      configured: true,
    });
  });

  it("constructs with only a free key, and refuses with nothing at all", () => {
    setEnv({ GROQ_API_KEY: "q", GROQ_BASE_URL: ROOT });
    expect(() => new OpenAICompatibleProvider()).not.toThrow();
    clearProviders();
    expect(() => new OpenAICompatibleProvider()).toThrow(/no provider is configured/i);
  });
});

describe("failover", () => {
  it("retries a 429 at the primary, then answers from the fallback", async () => {
    setEnv({
      GEMINI_API_KEY: KEY,
      GEMINI_BASE_URL: RATE_LIMITED, // always 429
      GROQ_API_KEY: KEY,
      GROQ_BASE_URL: ROOT, // works
    });
    const out = await collect(new OpenAICompatibleProvider());
    expect(out).toContain("thoughtful reply");
  });

  it("fails over when the primary is unreachable", async () => {
    setEnv({
      GEMINI_API_KEY: KEY,
      GEMINI_BASE_URL: "http://127.0.0.1:9/v1", // nothing listens on 9
      GROQ_API_KEY: KEY,
      GROQ_BASE_URL: ROOT,
    });
    expect(await collect(new OpenAICompatibleProvider())).toContain("thoughtful reply");
  });

  it("reports the failure when every provider is rate limited, and still answers", async () => {
    setEnv({
      GEMINI_API_KEY: KEY,
      GEMINI_BASE_URL: RATE_LIMITED,
      GROQ_API_KEY: KEY,
      GROQ_BASE_URL: RATE_LIMITED,
    });
    const p = new OpenAICompatibleProvider();
    const out = await collect(p);
    /* HTTP exhaustion is not a user-visible error. The turn reports that no
     * model was consulted, and the text is the deterministic reply the rules
     * engine already produced — here, empty, because this test supplies none. */
    expect(p.getLastSynthesis()).toMatchObject({ synthesized: false, reason: "provider-error" });
    expect(out).toBe("");
  });

  it("does NOT fail over on bad credentials — every provider would reject it", async () => {
    setEnv({
      GEMINI_API_KEY: "wrong",
      GEMINI_BASE_URL: ROOT,
      GROQ_API_KEY: KEY,
      GROQ_BASE_URL: ROOT,
    });
    /* 401 is a configuration problem, not a capacity problem: escalating only
     * makes the user wait for the same rejection. The proof that it did NOT
     * escalate is the reason string — a failover would have produced text. */
    const p = new OpenAICompatibleProvider();
    const out = await collect(p);
    expect(out).toBe("");
    expect(p.getLastSynthesis()).toMatchObject({ synthesized: false });
  });

  it("classifies which errors are worth escalating", () => {
    expect(isFailoverError(new ProviderError("x", "provider_rate_limited", true))).toBe(true);
    expect(isFailoverError(new ProviderError("x", "provider_timeout", true))).toBe(true);
    expect(isFailoverError(new ProviderError("x", "provider_unavailable", true))).toBe(true);
    expect(isFailoverError(new ProviderError("x", "provider_auth", false))).toBe(false);
    expect(isFailoverError(new ProviderError("x", "provider_bad_response", false))).toBe(false);
    expect(isFailoverError(new Error("not a provider error"))).toBe(false);
  });
});

describe("the final backup is the local rules engine", () => {
  it("never silently downgrades an explicitly requested model provider", () => {
    /* The chain's last link is the rules engine, but that is reached by
     * CHOOSING it, not by a request for a model quietly becoming a rules
     * deployment. An operator who set LLM_PROVIDER=openai-compatible with no
     * keys at all has a configuration bug, and this is the only place it is
     * still visible — at startup, loudly, instead of as "why is this answering
     * with canned lines". */
    setEnv({ LLM_PROVIDER: "openai-compatible" });
    clearProviders();
    expect(() => getLLMProvider()).toThrow(/no provider is configured/i);
  });

  it("runs the rules engine as the last link when it is selected", () => {
    setEnv({ LLM_PROVIDER: "rules" });
    expect(getLLMProvider().name).toBe("rules");
  });

  it("uses the rules engine as the provider when the operator asks for it", async () => {
    setEnv({ LLM_PROVIDER: "rules" });
    const p = getLLMProvider();
    expect(p.name).toBe("rules");
    let out = "";
    for await (const c of p.stream({
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
      meta: { userTextRaw: "hi" },
    })) {
      out += c;
    }
    /* deterministic, no network, and no apology — this is the backup that keeps
     * the product answering when both free tiers are exhausted */
    expect(out.length).toBeGreaterThan(0);
  });
});
