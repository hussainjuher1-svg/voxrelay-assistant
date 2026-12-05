import type { z } from "zod";
import type {
  LLMProvider,
  LLMRequest,
  TokenUsage,
} from "../types";
import { ProviderError } from "../types";

/**
 * Deterministic mock LLM (§11): canned conversational replies, no network.
 * Used when no API key is configured and in CI.
 */

/** Canned replies — friendly, zero platform facts (safe for any mode). */
const REPLIES: readonly string[] = [
  "Hey! I'm the VoxRelay Assistant, currently running on the mock provider — no live model is connected yet. The full chat pipeline works end to end though. What would you like to explore: bookings, interpreting terms, or something else?",
  "Hi there! Mock provider here, so my answers are canned for now. Once a real model key is added I'll be much more useful. In the meantime, try sending a message and watch it stream — or ask me anything to see the pipeline in action.",
  "Hello! You've reached the VoxRelay Assistant on the mock provider. I can stream replies, keep history, and track the conversation. Real answering power switches on with an API key. What can I help with?",
  "Thanks for your message! This reply comes from the built-in mock provider — deterministic and offline by design. The real model arrives in milestone M4. Anything you'd like to test in the chat meanwhile?",
  "Got it! I'm the VoxRelay Assistant in mock mode: friendly, brief, and canned. Add an LLM API key later and I'll answer real questions with citations. What would you like to try next?",
];

/** FNV-1a — stable across runs and platforms. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function pickReply(lastUserMessage: string): string {
  const normalized = lastUserMessage.trim().toLowerCase();
  return REPLIES[fnv1a(normalized) % REPLIES.length]!;
}

function streamDelayMs(): number {
  const raw = process.env.MOCK_STREAM_DELAY_MS;
  if (raw === undefined || raw === "") return 12;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 12;
}

export class MockLLMProvider implements LLMProvider {
  readonly name = "mock";
  readonly model = process.env.LLM_MODEL || "mock-1";

  async *stream(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    const lastUser = [...request.messages]
      .reverse()
      .find((m) => m.role === "user")?.content;
    const reply = pickReply(lastUser ?? "");
    const parts = reply.match(/\S+\s*/g) ?? [reply];
    const delay = streamDelayMs();
    for (const part of parts) {
      if (signal?.aborted) {
        throw new ProviderError("Request aborted", "provider_timeout", true);
      }
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      yield part;
    }
  }

  async generateStructured<T>(
    request: LLMRequest,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; usage: TokenUsage }> {
    if (signal?.aborted) {
      throw new ProviderError("Request aborted", "provider_timeout", true);
    }
    const lastUser = [...request.messages]
      .reverse()
      .find((m) => m.role === "user")?.content ?? "";
    // Heuristic canned payload; M5 registers mode/safety-specific payloads.
    const candidate = {
      mode: "general",
      confidence: 0.9,
      language: "en",
      needs_retrieval: false,
      clarification_needed: false,
    };
    const parsed = schema.safeParse(candidate);
    if (!parsed.success) {
      throw new ProviderError(
        "Mock provider has no canned response for this schema yet",
        "provider_bad_response",
        false,
      );
    }
    const promptTokens = estimateTokens(
      request.messages.map((m) => m.content).join("\n"),
    );
    const completionTokens = estimateTokens(JSON.stringify(candidate));
    void lastUser;
    return {
      value: parsed.data,
      usage: { promptTokens, completionTokens },
    };
  }
}
