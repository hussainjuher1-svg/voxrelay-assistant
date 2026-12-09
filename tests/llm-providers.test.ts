import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OpenAICompatibleProvider } from "@/server/assistant/providers/llm/openai-compatible";
import { AnthropicProvider } from "@/server/assistant/providers/llm/anthropic";
import { getLLMProvider, resetProviderCache } from "@/server/assistant/providers";
import { ProviderError } from "@/server/assistant/providers/types";
import {
  classifyMockInput,
  MockLLMProvider,
} from "@/server/assistant/providers/llm/mock";

const ENV_KEYS = [
  "LLM_PROVIDER",
  "LLM_API_KEY",
  "LLM_MODEL",
  "LLM_BASE_URL",
  "LLM_RETRY_BASE_MS",
  /* The fallback chain reads these. Without clearing them, a developer's real
   * .env would join the chain and the "how many calls did we make" assertions
   * below would count requests to a provider that is not the one under test. */
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_BASE_URL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "GROQ_BASE_URL",
] as const;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) {
    if (!(k in saved)) saved[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  resetProviderCache();
  setEnv({
    LLM_RETRY_BASE_MS: "1",
    GEMINI_API_KEY: undefined,
    GROQ_API_KEY: undefined,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetProviderCache();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(saved)) delete saved[k];
});

const HISTORY = [
  { role: "system" as const, content: "You are helpful." },
  { role: "user" as const, content: "Hello there" },
  { role: "assistant" as const, content: "Hi! How can I help?" },
  { role: "user" as const, content: "How are you?" },
];

function sseResponse(lines: string[], status = 200): Response {
  return new Response(lines.join(""), {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("OpenAICompatibleProvider (Phase 1)", () => {
  it("requires an API key — never silently mocks", () => {
    setEnv({
      LLM_PROVIDER: "openai-compatible",
      LLM_API_KEY: undefined,
      LLM_MODEL: "gpt-4o-mini",
    });
    expect(() => new OpenAICompatibleProvider()).toThrowError(ProviderError);
    try {
      new OpenAICompatibleProvider();
    } catch (e) {
      expect((e as ProviderError).code).toBe("provider_not_configured");
      expect((e as ProviderError).retryable).toBe(false);
    }
  });

  it("sends full history, auth header, model and temperature; parses SSE", async () => {
    setEnv({
      LLM_API_KEY: "sk-test",
      LLM_MODEL: "gpt-test",
      LLM_BASE_URL: "http://fake.test/v1",
    });
    const fetchMock = vi.fn(async () =>
      sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } })}\n\n`,
        `data: [DONE]\n\n`,
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const p = new OpenAICompatibleProvider();
    let out = "";
    for await (const c of p.stream({
      messages: HISTORY,
      temperature: 0.2,
    })) {
      out += c;
    }
    expect(out).toBe("Hello world");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("http://fake.test/v1/chat/completions");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("gpt-test");
    expect(body.temperature).toBe(0.2);
    expect(body.stream).toBe(true);
    // full history, including the system message and every turn
    expect(body.messages).toHaveLength(4);
    expect(body.messages[0].content).toBe("You are helpful.");
    expect(body.messages[3].content).toBe("How are you?");

    expect(p.getLastUsage?.()).toEqual({ promptTokens: 42, completionTokens: 7 });
  });

  it("maps HTTP 401 to a visible, non-retryable auth error", async () => {
    setEnv({ LLM_API_KEY: "sk-wrong" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
            status: 401,
          }),
      ),
    );
    const p = new OpenAICompatibleProvider();
    await expect(
      (async () => {
        for await (const _ of p.stream({ messages: HISTORY, temperature: 0.2 })) {
          void _;
        }
      })(),
    ).rejects.toMatchObject({ code: "provider_auth", retryable: false });
  });

  it("retries 5xx with backoff, then succeeds", async () => {
    setEnv({ LLM_API_KEY: "sk-test" });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls < 3) {
          return new Response("boom", { status: 500 });
        }
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "recovered" } }] })}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      }),
    );
    const p = new OpenAICompatibleProvider();
    let out = "";
    for await (const c of p.stream({ messages: HISTORY, temperature: 0.2 })) {
      out += c;
    }
    expect(out).toBe("recovered");
    expect(calls).toBe(3);
  });

  it("gives up after max attempts on persistent 5xx", async () => {
    setEnv({ LLM_API_KEY: "sk-test" });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        return new Response("down", { status: 503 });
      }),
    );
    const p = new OpenAICompatibleProvider();
    await expect(
      (async () => {
        for await (const _ of p.stream({ messages: HISTORY, temperature: 0.2 })) {
          void _;
        }
      })(),
    ).rejects.toMatchObject({ code: "provider_unavailable", retryable: true });
    expect(calls).toBe(3); // config.retries.maxAttempts
  });

  it("generateStructured validates against the schema", async () => {
    setEnv({ LLM_API_KEY: "sk-test" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                { message: { content: JSON.stringify({ mode: "general", confidence: 0.9, language: "en", needs_retrieval: false, clarification_needed: false }) } },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const p = new OpenAICompatibleProvider();
    const schema = z.object({
      mode: z.string(),
      confidence: z.number(),
      language: z.string(),
      needs_retrieval: z.boolean(),
      clarification_needed: z.boolean(),
    });
    const { value, usage } = await p.generateStructured(
      { messages: HISTORY, temperature: 0 },
      schema,
    );
    expect(value.mode).toBe("general");
    expect(usage).toEqual({ promptTokens: 10, completionTokens: 5 });
  });
});

describe("AnthropicProvider (Phase 1)", () => {
  it("requires an API key", () => {
    setEnv({ LLM_PROVIDER: "anthropic", LLM_API_KEY: undefined });
    expect(() => new AnthropicProvider()).toThrowError(ProviderError);
  });

  it("splits system prompt out and streams text deltas", async () => {
    setEnv({
      LLM_API_KEY: "sk-ant-test",
      LLM_MODEL: "claude-test",
      LLM_BASE_URL: "http://fake.test",
    });
    const fetchMock = vi.fn(async () =>
      sseResponse([
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi " } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "there" } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } })}\n\n`,
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const p = new AnthropicProvider();
    let out = "";
    for await (const c of p.stream({ messages: HISTORY, temperature: 0.6 })) {
      out += c;
    }
    expect(out).toBe("Hi there");

    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("http://fake.test/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(String(init.body));
    expect(body.system).toBe("You are helpful.");
    expect(body.messages).toHaveLength(3); // no system role in messages
    expect(body.messages[0].role).toBe("user");
    expect(p.getLastUsage?.()?.completionTokens).toBe(3);
  });
});

describe("provider selection rules (default = rules, no LLM)", () => {
  it("auto (default) -> rules", () => {
    setEnv({ LLM_PROVIDER: "auto", LLM_API_KEY: undefined, LLM_MODEL: undefined });
    const p = getLLMProvider();
    expect(p.name).toBe("rules");
  });

  it("explicit rules -> rules", () => {
    setEnv({ LLM_PROVIDER: "rules", LLM_API_KEY: undefined });
    const p = getLLMProvider();
    expect(p.name).toBe("rules");
  });

  it("auto + key still -> rules (real adapters are explicit opt-in only)", () => {
    setEnv({
      LLM_PROVIDER: "auto",
      LLM_API_KEY: "sk-x",
      LLM_MODEL: "gpt-4o-mini",
      LLM_BASE_URL: "http://fake.test/v1",
    });
    const p = getLLMProvider();
    expect(p.name).toBe("rules");
  });

  it("auto + key + claude model still -> rules", () => {
    setEnv({
      LLM_PROVIDER: "auto",
      LLM_API_KEY: "sk-ant-x",
      LLM_MODEL: "claude-sonnet-4-5",
      LLM_BASE_URL: "http://fake.test",
    });
    const p = getLLMProvider();
    expect(p.name).toBe("rules");
  });

  it("explicit real provider without key material -> throws (no fallback)", () => {
    setEnv({
      LLM_PROVIDER: "openai-compatible",
      LLM_API_KEY: undefined,
      LLM_MODEL: undefined,
    });
    expect(() => getLLMProvider()).toThrowError(ProviderError);
    // and it did NOT cache anything
    expect(() => getLLMProvider()).toThrowError(ProviderError);
  });

  it("explicit mock wins even with a key present (deliberate, logged)", () => {
    setEnv({ LLM_PROVIDER: "mock", LLM_API_KEY: "sk-x" });
    const p = getLLMProvider();
    expect(p.name).toBe("mock");
  });

  it("unknown provider name -> typed error", () => {
    setEnv({ LLM_PROVIDER: "skynet" });
    expect(() => getLLMProvider()).toThrowError(/Unknown LLM_PROVIDER/);
  });
});

describe("mock fallback categories (offline sanity)", () => {
  const mock = new MockLLMProvider();

  it("classifies the chat-log inputs", () => {
    expect(classifyMockInput("how are you")).toBe("greeting");
    expect(classifyMockInput("what is your name")).toBe("name");
    expect(classifyMockInput("good night")).toBe("goodnight");
    expect(classifyMockInput("thanks a lot")).toBe("thanks");
    expect(classifyMockInput("you are dumb")).toBe("frustration");
    expect(classifyMockInput("bro")).toBe("greeting");
    expect(classifyMockInput("what'up")).toBe("greeting");
    expect(classifyMockInput("quantum physics")).toBe("general");
  });

  it("gives distinct replies for how-are-you / name / good-night", async () => {
    const ask = async (msg: string) => {
      let out = "";
      for await (const c of mock.stream({
        messages: [{ role: "user", content: msg }],
        temperature: 0.6,
      })) {
        out += c;
      }
      return out;
    };
    const a = await ask("how are you");
    const b = await ask("what is your name");
    const c = await ask("good night");
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
    expect(a.toLowerCase()).toMatch(/help|mind|today/);
    expect(b.toLowerCase()).toContain("voxrelay assistant");
    expect(c.toLowerCase()).toContain("good night");
  });

  it("frustration gets an apology + next step, not a menu", async () => {
    let out = "";
    for await (const chunk of mock.stream({
      messages: [{ role: "user", content: "you are dumb" }],
      temperature: 0.6,
    })) {
      out += chunk;
    }
    expect(out.toLowerCase()).toMatch(/sorry|fair enough/);
    expect(out.toLowerCase()).toMatch(/human|ticket|one more try/);
  });

  it("stays deterministic — same input, same reply", async () => {
    const ask = async () => {
      let out = "";
      for await (const c of mock.stream({
        messages: [{ role: "user", content: "hello" }],
        temperature: 0.6,
      })) {
        out += c;
      }
      return out;
    };
    expect(await ask()).toBe(await ask());
  });
});
