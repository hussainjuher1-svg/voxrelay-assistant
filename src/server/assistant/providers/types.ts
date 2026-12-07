import type { z } from "zod";

/** Chat message passed to an LLM provider. */
export type LLMMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type LLMRequest = {
  messages: LLMMessage[];
  temperature: number;
  maxTokens?: number;
  /**
   * Request-scoped context (Phase 3). The dialog state machine persists its
   * session state in conversations.topicTrail; the orchestrator passes it
   * back in on every request so a page refresh resumes an in-progress flow.
   * Providers stay DB-free — state load/save happens in the orchestrator.
   */
  meta?: {
    conversationId?: string;
    clientIp?: string;
    requestId?: string;
    sessionId?: string;
    dialogState?: unknown;
    /**
     * The raw user message (pre-PII-redaction). The dialog engine needs the
     * real text to extract slots (emails, phones); stored messages and the
     * LLM payload stay redacted (§12). Never persisted from here.
     */
    userTextRaw?: string;
    /** R4: the locale chosen in the header picker (en|bn|hi|ar|ur). */
    pickedLocale?: string;
  };
};

export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
};

/**
 * §11: all vendor LLM code sits behind this interface.
 * Implementations: mock (offline fallback + tests), openai-compatible, anthropic.
 */
export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  /** Stream completion text. Yields plain text chunks. */
  stream(request: LLMRequest, signal?: AbortSignal): AsyncGenerator<string>;
  /** Structured JSON output validated against a Zod schema. */
  generateStructured<T>(
    request: LLMRequest,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; usage: TokenUsage }>;
  /**
   * Usage reported by the provider for the most recent stream()
   * (null when the provider did not report usage — caller falls back
   * to estimates). Optional so the mock/rules providers can omit it.
   */
  getLastUsage?(): TokenUsage | null;
  /**
   * Optional debug info from the most recent stream() (e.g. rules provider:
   * { provider, intent, confidence }). Persisted to message metadata.
   */
  getDebugInfo?(): Record<string, unknown> | null;
}

/**
 * §11: embeddings are configured separately from the LLM
 * (e.g. Anthropic has no embeddings endpoint).
 * Must be multilingual — Bengali/Arabic queries retrieve English documents.
 */
export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimension: number;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

/** Typed error for provider failures (never confuse with empty results, §6.7). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "provider_not_configured"
      | "provider_auth"
      | "provider_timeout"
      | "provider_rate_limited"
      | "provider_unavailable"
      | "provider_bad_response",
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
