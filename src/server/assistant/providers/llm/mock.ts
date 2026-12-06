import type { z } from "zod";
import type {
  LLMProvider,
  LLMRequest,
  TokenUsage,
} from "../types";
import { ProviderError } from "../types";
import { estimateTokens } from "../../../lib/tokens";

export { estimateTokens };

/**
 * Deterministic mock LLM (§11): canned conversational replies, no network.
 * Used when no API key is configured, and in CI/tests.
 *
 * Replies are CATEGORY-aware (greeting / name / goodnight / thanks /
 * frustration / general) so offline behaviour is sensible — but they are
 * still canned: platform questions get no facts here (those flow through
 * retrieval at Phase 3, or a real model).
 */

type Category =
  | "greeting"
  | "name"
  | "goodnight"
  | "thanks"
  | "frustration"
  | "general";

const BANK: Record<Category, readonly string[]> = {
  greeting: [
    "Hey! Good to see you. What can I help with today — bookings, interpreting terms, or something else?",
    "Hi there! What's on your mind?",
    "Hello! What can I do for you today?",
  ],
  name: [
    "I'm the VoxRelay Assistant — your helper for bookings and interpreting questions. What would you like to know?",
    "I'm the VoxRelay Assistant. You can ask me about bookings, interpreting modes, or platform questions. What can I help with?",
  ],
  goodnight: [
    "Good night! Sleep well — I'll be here whenever you need help again.",
    "Good night! Take care, and see you next time.",
  ],
  thanks: [
    "You're welcome! Anything else I can help with?",
    "Happy to help! Let me know if you need anything else.",
    "Anytime! Anything else you'd like to check?",
  ],
  frustration: [
    "Sorry I missed the mark — let's fix that. Tell me what you need in a few words, or I can hand you to a human. Which would you prefer?",
    "Fair enough, and sorry for the frustration. Give me one more try with what you're after — or I can raise a ticket for a human. Your call.",
  ],
  general: [
    "I'm the VoxRelay Assistant running offline on the mock provider — my replies are canned until a model key is added. What would you like to explore?",
    "Got it! I'm in mock mode right now, so this reply is canned. Add an LLM API key and I'll answer properly. What can I help with meanwhile?",
    "Thanks for your message! This comes from the built-in mock provider — deterministic and offline by design. What would you like to try next?",
    "Hello! You've reached the VoxRelay Assistant in mock mode. Real answering power switches on with an API key. Anything you'd like to test?",
    "Hi! Mock provider here — canned but friendly. Once a key is configured I'll be much more useful. What can I help with?",
  ],
};

/** FNV-1a — stable across runs and platforms. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Input-aware category detection (offline fallback only — no facts). */
export function classifyMockInput(text: string): Category {
  const t = text.toLowerCase();
  if (/\b(dumb|stupid|useless|idiot|trash|hate you|sucks?)\b/.test(t)) {
    return "frustration";
  }
  if (/\b(good\s*night|goodnight|bye\s*now|going to bed|gnight)\b/.test(t)) {
    return "goodnight";
  }
  if (/\b(thanks|thank you|thx|cheers|appreciate)\b/.test(t)) {
    return "thanks";
  }
  if (/\b(your\s+name|who\s+are\s+you|introduce\s+yourself)\b/.test(t)) {
    return "name";
  }
  if (/\b(hi|hello|hey|howdy|salam|assalamu|good\s+morning|good\s+afternoon)\b/.test(t)) {
    return "greeting";
  }
  if (/\b(how\s+are\s+you|how('?s|\s+is)\s+it\s+going|what'?s?\s+up|wassup|what'?up|bro\b)/.test(t)) {
    return "greeting";
  }
  return "general";
}

function pick(category: Category, seedText: string): string {
  const bank = BANK[category];
  return bank[fnv1a(seedText.trim().toLowerCase()) % bank.length]!;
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
    const reply = pick(classifyMockInput(lastUser ?? ""), lastUser ?? "");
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
    return {
      value: parsed.data,
      usage: { promptTokens, completionTokens },
    };
  }
}
