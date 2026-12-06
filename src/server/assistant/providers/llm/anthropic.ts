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

/**
 * Anthropic Messages API adapter (§11).
 * Env: LLM_API_KEY (required), LLM_MODEL (e.g. claude-sonnet-4-5),
 * LLM_BASE_URL (optional, default https://api.anthropic.com).
 * Anthropic has no embeddings endpoint — embeddings stay on their own
 * provider (§11).
 */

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
  if (status === 401 || status === 403) {
    return new ProviderError(
      `Anthropic rejected the credentials (HTTP ${status}). Check LLM_API_KEY.`,
      "provider_auth",
      false,
    );
  }
  if (status === 429) {
    return new ProviderError(
      "Anthropic is rate limiting requests (HTTP 429). Please try again shortly.",
      "provider_rate_limited",
      true,
    );
  }
  if (status >= 500) {
    return new ProviderError(
      `Anthropic returned HTTP ${status}. Please try again.`,
      "provider_unavailable",
      true,
    );
  }
  return new ProviderError(
    `Anthropic rejected the request (HTTP ${status}): ${bodyText.slice(0, 200)}`,
    "provider_bad_response",
    false,
  );
}

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private lastUsage: TokenUsage | null = null;

  constructor() {
    this.apiKey = process.env.LLM_API_KEY ?? "";
    if (!this.apiKey) {
      throw new ProviderError(
        "LLM_PROVIDER is set to anthropic but LLM_API_KEY is empty. Set LLM_API_KEY, or use LLM_PROVIDER=mock explicitly for offline mode.",
        "provider_not_configured",
        false,
      );
    }
    this.model = process.env.LLM_MODEL || "claude-sonnet-4-5";
    this.baseUrl = (
      process.env.LLM_BASE_URL || "https://api.anthropic.com"
    ).replace(/\/+$/, "");
  }

  getLastUsage(): TokenUsage | null {
    return this.lastUsage;
  }

  /** Anthropic takes system as its own field; messages are user/assistant only. */
  private split(messages: LLMMessage[]): {
    system: string | undefined;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
  } {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    return {
      system: system || undefined,
      messages: messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role as "user" | "assistant",
          content: m.content,
        })),
    };
  }

  private async post(
    payload: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const maxAttempts = assistantConfig.retries.maxAttempts;
    let lastErr: ProviderError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": this.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(payload),
          signal: combineSignals(signal, assistantConfig.timeouts.llmMs),
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new ProviderError("Request aborted", "provider_timeout", true);
        }
        if (err instanceof DOMException && err.name === "TimeoutError") {
          lastErr = new ProviderError(
            "Anthropic timed out. Please try again.",
            "provider_timeout",
            true,
          );
        } else {
          lastErr = new ProviderError(
            "Could not reach Anthropic. Please try again.",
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
        lastErr = err;
        await sleep(safeRetryBaseMs() * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }
    throw lastErr ?? new ProviderError("Anthropic request failed", "provider_unavailable", true);
  }

  async *stream(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    this.lastUsage = null;
    const { system, messages } = this.split(request.messages);
    const res = await this.post(
      {
        model: this.model,
        max_tokens: request.maxTokens ?? assistantConfig.llm.maxOutputTokens,
        temperature: request.temperature,
        ...(system ? { system } : {}),
        messages,
        stream: true,
      },
      signal,
    );
    if (!res.body) {
      throw new ProviderError(
        "Anthropic returned an empty stream.",
        "provider_bad_response",
        true,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        let json: {
          type?: string;
          delta?: { type?: string; text?: string };
          message?: { usage?: { input_tokens?: number; output_tokens?: number } };
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        try {
          json = JSON.parse(trimmed.slice(5).trim());
        } catch {
          continue;
        }
        if (
          json.type === "content_block_delta" &&
          json.delta?.type === "text_delta" &&
          json.delta.text
        ) {
          yield json.delta.text;
        }
        const usage = json.message?.usage ?? json.usage;
        if (usage && (usage.input_tokens || usage.output_tokens)) {
          this.lastUsage = {
            promptTokens: usage.input_tokens ?? 0,
            completionTokens: usage.output_tokens ?? 0,
          };
        }
      }
    }
  }

  async generateStructured<T>(
    request: LLMRequest,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; usage: TokenUsage }> {
    const { system, messages } = this.split(request.messages);
    const res = await this.post(
      {
        model: this.model,
        max_tokens: request.maxTokens ?? assistantConfig.llm.maxOutputTokens,
        temperature: request.temperature,
        ...(system ? { system } : {}),
        messages: [
          ...messages,
          {
            role: "user",
            content:
              "Respond with only a JSON object matching the requested schema. No prose, no markdown fences.",
          },
        ],
      },
      signal,
    );
    const json = (await res.json().catch(() => null)) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    } | null;
    const text = json?.content
      ?.filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    if (!text) {
      throw new ProviderError(
        "Anthropic returned no structured content.",
        "provider_bad_response",
        false,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderError(
        "Anthropic returned invalid JSON.",
        "provider_bad_response",
        false,
      );
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      throw new ProviderError(
        "Anthropic returned JSON that failed validation.",
        "provider_bad_response",
        false,
      );
    }
    const usage: TokenUsage = {
      promptTokens:
        json?.usage?.input_tokens ??
        estimateTokens(request.messages.map((m) => m.content).join("\n")),
      completionTokens:
        json?.usage?.output_tokens ?? estimateTokens(text),
    };
    this.lastUsage = usage;
    return { value: result.data, usage };
  }
}
