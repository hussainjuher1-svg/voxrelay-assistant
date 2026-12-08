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

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai-compatible";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private lastUsage: TokenUsage | null = null;
  /** §3: did the last turn synthesize, and if not, why — for the debug log */
  private lastSynthesis: { synthesized: boolean; reason?: string } | null = null;

  getLastSynthesis(): { synthesized: boolean; reason?: string } | null {
    return this.lastSynthesis;
  }

  constructor() {
    this.apiKey = process.env.LLM_API_KEY ?? "";
    if (!this.apiKey) {
      throw new ProviderError(
        "LLM_PROVIDER is set to openai-compatible but LLM_API_KEY is empty. Set LLM_API_KEY, or use LLM_PROVIDER=mock explicitly for offline mode.",
        "provider_not_configured",
        false,
      );
    }
    this.model = process.env.LLM_MODEL || "gpt-4o-mini";
    this.baseUrl = (
      process.env.LLM_BASE_URL || "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
  }

  getLastUsage(): TokenUsage | null {
    return this.lastUsage;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
  }

  private async post(
    path: string,
    payload: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const maxAttempts = assistantConfig.retries.maxAttempts;
    let lastErr: ProviderError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(payload),
          signal: combineSignals(signal, assistantConfig.timeouts.llmMs),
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
    };
    const question = meta.userTextRaw ?? "";
    const deterministic = meta.deterministicReply ?? "";
    const out = await mergeWithDeterministic(this, question, {
      deterministic,
      deterministicSettled: meta.deterministicSettled === true,
      signal,
    });
    this.lastSynthesis = { synthesized: out.synthesized, reason: out.reason };
    yield* streamWords(out.text);
  }

  async *stream(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    this.lastUsage = null;
    /* §3: grounded mode replaces the open-ended completion entirely. */
    if (groundedMode()) {
      yield* this.streamGrounded(request, signal);
      return;
    }
    const res = await this.post(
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
    const res = await this.post(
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
