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
    /**
     * THE RULES ENGINE'S ANSWER for this turn, computed by the orchestrator
     * before any provider is chosen.
     *
     * A provider that synthesizes must never be the only thing standing between
     * a user and a checked answer, so the checked answer travels with the
     * request: on any synthesis failure the provider emits this verbatim.
     */
    deterministicReply?: string;
    /**
     * True when that answer is complete and must be used as-is (a Zone 1 lock, an
     * emergency, a booking step, or "no model configured"). The provider then
     * does not synthesize at all.
     */
    deterministicSettled?: boolean;
    /** The 3-zone decision for this turn, when the caller already made it. */
    zone?: 1 | 2 | 3;
    /**
     * BYPASS THE ZONE LAYER — use the raw completion.
     *
     * The synthesizer calls `provider.stream()` to get the model's answer, and
     * that call arrives back here. Without this flag the provider would classify
     * the turn, route to the synthesizer, which would call back in: infinite
     * recursion, and a `Maximum call stack size exceeded` rather than an answer.
     *
     * Only the synthesizer sets it, and only for its own inner request — it has
     * ALREADY applied the zone policy and the citation gate by then, so the
     * second pass would be re-deciding something decided.
     */
    rawCompletion?: boolean;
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
