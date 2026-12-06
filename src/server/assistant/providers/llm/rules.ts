import type { z } from "zod";
import {
  ProviderError,
  type LLMProvider,
  type LLMRequest,
  type TokenUsage,
} from "../types";
import { assistantConfig } from "../../config";
import { classify } from "../../rules/classify";
import { decideReply } from "../../rules/reply";
import { detectTone, normalize } from "../../rules/normalize";
import { knowledgeReply } from "../../knowledge/answer";
import { estimateTokens } from "@/server/lib/tokens";

/**
 * "rules" provider — the DEFAULT provider (Phase 1, no LLM).
 * Implements the existing LLMProvider interface so the UI, SSE streaming
 * and history keep working unchanged. Replies come from YAML intent data
 * via the local deterministic rules engine; output is streamed word by
 * word to simulate streaming.
 */

export type RulesDebugInfo = {
  provider: "rules";
  intent: string;
  confidence: number;
  tone: "casual" | "formal";
  escalated: boolean;
  matchedPattern: string | null;
  /** present when this reply came from knowledge retrieval (Phase 2) */
  retrieval?: {
    entryId: string | null;
    fileTitle: string | null;
    tier: "high" | "medium" | "low";
    score: number;
    alternatives: string[];
  };
};

function streamDelayMs(): number {
  const n = assistantConfig.rules.streamDelayMs;
  return Number.isFinite(n) && n >= 0 ? n : 12;
}

export class RulesProvider implements LLMProvider {
  readonly name = "rules";
  readonly model = "rules-v1";
  private debug: RulesDebugInfo | null = null;

  getLastUsage(): TokenUsage | null {
    return null; // orchestrator falls back to estimates
  }

  /** Phase 1 task 8: provider/intent/confidence for debugging. */
  getDebugInfo(): RulesDebugInfo | null {
    return this.debug;
  }

  async *stream(
    request: LLMRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<string> {
    const userTexts = request.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    const current = userTexts[userTexts.length - 1] ?? "";
    const lastAssistant =
      [...request.messages].reverse().find((m) => m.role === "assistant")
        ?.content ?? null;

    const cls = classify(current);
    const previousUserText =
      userTexts.length >= 2 ? userTexts[userTexts.length - 2]! : null;

    // Phase 2 routing: only `unknown` intent messages may hit retrieval —
    // greetings, small talk, and every other classified intent never do.
    let text: string | null = null;
    let retrieval: RulesDebugInfo["retrieval"] | undefined;
    let tone: "casual" | "formal" = detectTone(normalize(current));
    let escalated = false;

    if (cls.intent === "unknown") {
      const kb = knowledgeReply(current, previousUserText);
      if (kb) {
        text = kb.text;
        retrieval = kb.debug;
      }
    }

    if (text === null) {
      const decision = decideReply({
        currentMessage: current,
        historyUserMessages: userTexts,
        lastAssistantReply: lastAssistant,
      });
      text = decision.text;
      tone = decision.tone;
      escalated = decision.escalated;
    }

    this.debug = {
      provider: "rules",
      intent: cls.intent,
      confidence: cls.confidence,
      tone,
      escalated,
      matchedPattern: cls.matchedPattern,
      ...(retrieval ? { retrieval } : {}),
    };

    const parts = text.match(/\S+\s*/g) ?? [text];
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
    const lastUser =
      [...request.messages].reverse().find((m) => m.role === "user")?.content ??
      "";
    const cls = classify(lastUser);
    const candidate = {
      mode: cls.intent === "unknown" ? "general" : "general",
      confidence: cls.confidence,
      language: "en",
      needs_retrieval: false,
      clarification_needed: cls.intent === "unknown",
    };
    const parsed = schema.safeParse(candidate);
    if (!parsed.success) {
      throw new ProviderError(
        "Rules provider: structured schema not supported for this call",
        "provider_bad_response",
        false,
      );
    }
    return {
      value: parsed.data,
      usage: {
        promptTokens: estimateTokens(
          request.messages.map((m) => m.content).join("\n"),
        ),
        completionTokens: estimateTokens(JSON.stringify(candidate)),
      },
    };
  }
}
