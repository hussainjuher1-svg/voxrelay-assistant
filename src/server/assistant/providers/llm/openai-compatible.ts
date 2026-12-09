import type { z } from "zod";
import {
  ProviderError,
  type LLMMessage,
  type LLMProvider,
  type LLMRequest,
  type TokenUsage,
} from "../types";
import { assistantConfig } from "../../config";
import { estimateTokens } from "@/server/lib/tokens";
import { mergeWithDeterministic } from "../rag/synthesizer";
import { type Zone } from "../rag/zones";
import { log } from "@/server/lib/logger";
import {
  chainStatus,
  configuredRoutes,
  isFailoverError,
  type ChainRoute,
} from "./chain";
import { configuredModel } from "./modelName";

/**
 * OpenAI-compatible chat completions adapter (§11).
 * Works with OpenAI, OpenRouter, Groq, Together, vLLM, Ollama — anything
 * speaking POST {base}/chat/completions with SSE `data:` chunks.
 *
 * Env: LLM_API_KEY (required), LLM_MODEL, LLM_BASE_URL (optional,
 * default https://api.openai.com/v1).
 * Never logs or embeds the key. Retries 429/5xx with exponential backoff;
 * 401/403 surface immediately as a visible, non-retryable error.
 */

/**
 * Is bounded RAG synthesis switched on for this process?
 *
 * `LLM_RAG=1` AND an explicit `openai-compatible` provider. The second half is
 * not redundant: `auto` resolves to the offline rules engine, so a stray
 * LLM_RAG in a .env must not silently turn a deterministic deployment into one
 * that calls out to the network.
 */
function groundedMode(): boolean {
  if ((process.env.LLM_RAG ?? "0") !== "1") return false;
  return (process.env.LLM_PROVIDER ?? "").toLowerCase() === "openai-compatible";
}

/**
 * The 3-zone policy is DEFAULT-ON for this provider, independently of LLM_RAG.
 *
 * LLM_RAG=1 turns on *bounded RAG synthesis* — the Zone 2 grounded path with its
 * citation gate. The zone policy is what decides whether a given turn belongs
 * there at all, and it must run even when LLM_RAG is off, otherwise a plain
 * chat completion would answer "how much do you charge" from model memory. So:
 * this provider always classifies, and only Zone 2 consults retrieval.
 */
function zonesEnabled(): boolean {
  return (process.env.LLM_PROVIDER ?? "").toLowerCase() === "openai-compatible";
}

/** Stream a finished string a few words at a time, so the UI paints as it would
 *  from a real model. The text itself is already decided — this is presentation. */
async function* streamWords(text: string): AsyncGenerator<string> {
  const words = text.match(/\S+\s*/g) ?? [text];
  for (const w of words) yield w;
}

function safeRetryBaseMs(): number {
  const env = process.env.LLM_RETRY_BASE_MS;
  if (env && Number.isFinite(Number(env))) return Number(env);
  return assistantConfig.retries.baseDelayMs;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeout]);
  }
  return signal ?? timeout;
}

function statusToError(status: number, bodyText: string): ProviderError {
  const snippet = bodyText.slice(0, 200);
  if (status === 401 || status === 403) {
    return new ProviderError(
      `The model service rejected the credentials (HTTP ${status}). Check LLM_API_KEY.`,
      "provider_auth",
      false,
    );
  }
  if (status === 429) {
    return new ProviderError(
      `The model service is rate limiting requests (HTTP 429). Please try again shortly.`,
      "provider_rate_limited",
      true,
    );
  }
  if (status >= 500) {
    return new ProviderError(
      `The model service returned HTTP ${status}. Please try again.`,
      "provider_unavailable",
      true,
    );
  }
  return new ProviderError(
    `The model service rejected the request (HTTP ${status}): ${snippet}`,
    "provider_bad_response",
    false,
  );
}

/** The endpoint default this adapter has always sent when nothing else is set. */
const DEFAULT_MODEL = "gpt-4o-mini";

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai-compatible";
  readonly model: string;
  /**
   * The legacy single-endpoint settings. Still honoured when LLM_API_KEY is set,
   * so nothing that worked before stops working — but it is now part of the
   * CHAIN rather than the whole story: a deployment with only GEMINI_API_KEY, or
   * only GROQ_API_KEY, or a plain OpenAI key, all resolve to a usable chain.
   */
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private lastUsage: TokenUsage | null = null;
  /** §3: did the last turn synthesize, and if not, why — for the debug log */
  private lastSynthesis: {
    synthesized: boolean;
    reason?: string;
    zone?: Zone;
    provider?: string;
  } | null = null;

  getLastSynthesis(): {
    synthesized: boolean;
    reason?: string;
    zone?: Zone;
    provider?: string;
  } | null {
    return this.lastSynthesis;
  }

  constructor() {
    this.apiKey = process.env.LLM_API_KEY ?? "";
    this.baseUrl = (
      process.env.LLM_BASE_URL || "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
    /* the model to REPORT is the model we will call: LLM_MODEL, else the first
     * configured route's, else this adapter's default (llm/modelName.ts) */
    this.model = configuredModel(process.env, configuredRoutes(), DEFAULT_MODEL);

    /* NOT an error any more.
     *
     * This used to throw when LLM_API_KEY was empty, which made the provider
     * unusable in the shape the free tier actually has: a Gemini key, or a Groq
     * key, or both, and no OpenAI key at all. It now succeeds if ANY route is
     * configured — including the legacy one — and throws only when there is
     * genuinely nothing to call, because then choosing this provider was a
     * configuration mistake rather than a degraded start. */
    if (this.routes().length === 0) {
      throw new ProviderError(
        "LLM_PROVIDER is set to openai-compatible but no provider is configured. " +
          "Set GEMINI_API_KEY (Google AI Studio, free) and/or GROQ_API_KEY (Groq, free), " +
          "or LLM_API_KEY for a single OpenAI-compatible endpoint, or use LLM_PROVIDER=rules for offline mode.",
        "provider_not_configured",
        false,
      );
    }
  }

  /**
   * The ordered routes this provider will try.
   *
   * The legacy LLM_API_KEY endpoint comes LAST when it is set alongside a free
   * tier, because the free tiers are the intended $0 path; it comes FIRST when it
   * is the only thing configured, which is what makes an existing paid
   * deployment behave exactly as it did before this change.
   */
  private routes(): ChainRoute[] {
    const free = configuredRoutes();
    if (!this.apiKey) return free;
    return [
      ...free,
      {
        id: "gemini" as const, // label only; the model/url are the legacy ones
        apiKey: this.apiKey,
        baseUrl: this.baseUrl,
        model: this.model,
      },
    ];
  }

  /** Safe description of the chain for /api/health and the debug panel. */
  getChain(): Array<{ id: string; model: string; configured: boolean }> {
    const legacy = this.apiKey
      ? [{ id: "legacy", model: this.model, configured: true }]
      : [];
    return [...chainStatus(), ...legacy];
  }

  getLastUsage(): TokenUsage | null {
    return this.lastUsage;
  }

  private headers(route: ChainRoute): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${route.apiKey}`,
    };
  }

  /**
   * POST one provider's endpoint, with bounded retries INSIDE that provider.
   *
   * Retries here cover a transient blip; the chain in `post()` covers a real
   * limit. `assistantConfig.fallback.attemptsPerProvider` is deliberately small —
   * a free tier that returned 429 twice is telling us something a third attempt
   * will not change.
   */
  private async postTo(
    route: ChainRoute,
    path: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    routeCount: number,
  ): Promise<Response> {
    /**
     * How many times to try ONE provider.
     *
     * With a single route there is nowhere to fail over to, so the original
     * retry policy (`retries.maxAttempts`) is the right answer and this stays
     * byte-for-byte the old behaviour.
     *
     * With a chain, retrying one provider three times before trying a different
     * account with a different quota is the wrong trade: the second provider
     * usually succeeds on the first attempt, and every retry here is time the
     * user spends waiting. So a chain caps attempts per provider and spends the
     * remaining budget on OTHER providers instead.
     */
    const maxAttempts =
      routeCount > 1
        ? Math.max(1, Math.min(assistantConfig.retries.maxAttempts, assistantConfig.fallback.attemptsPerProvider))
        : assistantConfig.retries.maxAttempts;
    let lastErr: ProviderError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${route.baseUrl}${path}`, {
          method: "POST",
          headers: this.headers(route),
          body: JSON.stringify(payload),
          signal: combineSignals(
            signal,
            Math.min(
              assistantConfig.timeouts.llmMs,
              assistantConfig.fallback.attemptTimeoutMs,
            ),
          ),
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new ProviderError("Request aborted", "provider_timeout", true);
        }
        if (err instanceof DOMException && err.name === "TimeoutError") {
          lastErr = new ProviderError(
            "The model service timed out. Please try again.",
            "provider_timeout",
            true,
          );
        } else {
          lastErr = new ProviderError(
            "Could not reach the model service. Please try again.",
            "provider_unavailable",
            true,
          );
        }
        if (attempt < maxAttempts) {
          await sleep(safeRetryBaseMs() * 2 ** (attempt - 1));
          continue;
        }
        throw lastErr;
      }
      if (res.ok) return res;
      const bodyText = await res.text().catch(() => "");
      const err = statusToError(res.status, bodyText);
      if (err.retryable && attempt < maxAttempts) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : safeRetryBaseMs() * 2 ** (attempt - 1);
        lastErr = err;
        await sleep(delay);
        continue;
      }
      throw err;
    }
    throw lastErr ?? new ProviderError("Model request failed", "provider_unavailable", true);
  }

  /**
   * POST through the whole chain.
   *
   * Returns the winning response together with the route that produced it, so
   * the caller can stream from the right body and report the right model. When
   * every provider fails, the error is the LAST one — with all of them attached
   * in the message, because "Gemini 503 then Groq 429" is what tells an operator
   * whether to top up a quota or wait.
   */
  private async post(
    path: string,
    payload: unknown,
    signal: AbortSignal | undefined,
  ): Promise<{ res: Response; route: ChainRoute }> {
    const routes = this.routes();
    let lastErr: ProviderError | null = null;
    for (let i = 0; i < routes.length; i++) {
      const route = routes[i]!;
      try {
        const res = await this.postTo(route, path, payload, signal, routes.length);
        if (i > 0) {
          log("llm.route_recovered", { provider: route.id, model: route.model });
        }
        return { res, route };
      } catch (err) {
        lastErr =
          err instanceof ProviderError
            ? err
            : new ProviderError("Model request failed", "provider_unavailable", true);
        log("llm.route_failed", {
          provider: route.id,
          code: lastErr.code,
          attempt: i + 1,
          of: routes.length,
        });
        if (!isFailoverError(err)) break;
      }
    }
    throw (
      lastErr ??
      new ProviderError("No model provider is configured.", "provider_not_configured", false)
    );
  }

  /**
   * §3 — BOUNDED RAG SYNTHESIS, opt-in per deployment.
   *
   * When `LLM_RAG=1` this adapter stops being a general chat model and becomes
   * a grounded synthesizer: the question is answered ONLY from retrieved chunks,
   * with a citation per claim, and any failure falls back to the deterministic
   * reply the rules engine already produced. When the flag is off, nothing
   * changes — this is the same adapter it was yesterday.
   *
   * Where the safety ordering lives: NOT here. `dialog/safety.ts` and
   * `emergency.ts` run inside the rules engine, which the orchestrator calls
   * first; `mergeWithDeterministic` then refuses to consult the model at all for
   * a turn that came back settled. This method is downstream of that decision by
   * construction, not by convention.
   *
   * Returns null when the caller should fall through to the plain stream — i.e.
   * never in grounded mode, because a failed synthesis still has to produce
   * words. The deterministic text is emitted verbatim in that case.
   */
  private async *streamGrounded(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    const meta = (request.meta ?? {}) as {
      userTextRaw?: string;
      deterministicReply?: string;
      deterministicSettled?: boolean;
      /**
       * WHAT THE RULES ENGINE ALREADY DECIDED.
       *
       * These two fields used to be read here but were never SET by anyone —
       * the orchestrator did not populate them — so `deterministicReply` was
       * always "" and `deterministicSettled` always false. The safety-ordering
       * story ("the model is downstream of safety by construction") was
       * therefore only true on paper: every turn was treated as unsettled, and
       * a failed synthesis fell back to an empty string.
       *
       * The orchestrator now runs the rules engine first and passes both
       * through. When they are absent — a direct caller, a test — the fallback
       * stays the deterministic string, and `synthesized=false` is reported so
       * the caller can tell that no model was consulted.
       */
      zone?: Zone;
      inFlow?: boolean;
    };
    const question = meta.userTextRaw ?? "";
    const deterministic = meta.deterministicReply ?? "";
    const out = await mergeWithDeterministic(this, question, {
      deterministic,
      deterministicSettled: meta.deterministicSettled === true,
      signal,
      ...(meta.zone ? { zone: meta.zone } : {}),
      ...(meta.inFlow ? { inFlow: meta.inFlow } : {}),
    });
    this.lastSynthesis = {
      synthesized: out.synthesized,
      ...(out.reason ? { reason: out.reason } : {}),
      ...(out.zone ? { zone: out.zone } : {}),
    };
    yield* streamWords(out.text);
  }

  async *stream(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    this.lastUsage = null;
    /* The synthesizer's own call. It has already classified the zone, applied
     * the Zone 1 lock and (for Zone 2) checked the citations, so routing this
     * request back into the zone layer would recurse forever. */
    if (request.meta?.rawCompletion === true) {
      yield* this.streamRaw(request, signal);
      return;
    }
    /* §3: grounded mode replaces the open-ended completion entirely. */
    if (groundedMode() || zonesEnabled()) {
      yield* this.streamGrounded(request, signal);
      return;
    }
    yield* this.streamRaw(request, signal);
  }

  /** The unmodified OpenAI-compatible completion: no zones, no synthesis. */
  async *streamRaw(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    const { res } = await this.post(
      "/chat/completions",
      {
        model: this.model,
        messages: request.messages satisfies LLMMessage[],
        temperature: request.temperature,
        max_tokens: request.maxTokens ?? assistantConfig.llm.maxOutputTokens,
        stream: true,
        stream_options: { include_usage: true },
      },
      signal,
    );
    if (!res.body) {
      throw new ProviderError(
        "The model service returned an empty stream.",
        "provider_bad_response",
        true,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawDone = false;

    const handleLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return null;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") {
        sawDone = true;
        return null;
      }
      let json: {
        choices?: Array<{ delta?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        json = JSON.parse(data);
      } catch {
        return null;
      }
      if (json.usage) {
        this.lastUsage = {
          promptTokens: json.usage.prompt_tokens ?? 0,
          completionTokens: json.usage.completion_tokens ?? 0,
        };
      }
      return json.choices?.[0]?.delta?.content ?? null;
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const piece = handleLine(line);
        if (piece) yield piece;
      }
      if (sawDone) break;
    }
    if (!sawDone && !this.lastUsage) {
      // stream ended without [DONE] or usage — still acceptable for most
      // servers, but flag nothing; orchestrator falls back to estimates.
    }
  }

  async generateStructured<T>(
    request: LLMRequest,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; usage: TokenUsage }> {
    const { res } = await this.post(
      "/chat/completions",
      {
        model: this.model,
        messages: request.messages,
        temperature: request.temperature,
        max_tokens: request.maxTokens ?? assistantConfig.llm.maxOutputTokens,
        response_format: { type: "json_object" },
      },
      signal,
    );
    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;
    const content = json?.choices?.[0]?.message?.content;
    if (!content) {
      throw new ProviderError(
        "The model service returned no structured content.",
        "provider_bad_response",
        false,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ProviderError(
        "The model service returned invalid JSON.",
        "provider_bad_response",
        false,
      );
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      throw new ProviderError(
        "The model service returned JSON that failed validation.",
        "provider_bad_response",
        false,
      );
    }
    const usage: TokenUsage = {
      promptTokens:
        json?.usage?.prompt_tokens ??
        estimateTokens(request.messages.map((m) => m.content).join("\n")),
      completionTokens:
        json?.usage?.completion_tokens ?? estimateTokens(content),
    };
    this.lastUsage = usage;
    return { value: result.data, usage };
  }
}
