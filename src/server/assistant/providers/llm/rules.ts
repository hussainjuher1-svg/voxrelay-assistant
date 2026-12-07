import type { z } from "zod";
import {
  ProviderError,
  type LLMProvider,
  type LLMRequest,
  type TokenUsage,
} from "../types";
import { assistantConfig } from "../../config";
import { classify } from "../../rules/classify";
import { estimateTokens } from "@/server/lib/tokens";
import { runDialog, normalizeState, type DialogOutcome } from "../../dialog/machine";
import { defaultDialogDeps } from "../../dialog/deps";
import type { KnowledgeAnswer } from "../../knowledge/answer";
import type { StepLog } from "../../dialog/state";

/**
 * "rules" provider — the DEFAULT provider (Phase 1+3, no LLM).
 * Implements the existing LLMProvider interface so the UI, SSE streaming
 * and history keep working unchanged. Replies come from the deterministic
 * dialog state machine (Phase 3) on top of YAML intent data (Phase 1) and
 * local knowledge retrieval (Phase 2); output is streamed word by word.
 * Session state passes in/out via request.meta.dialogState — the
 * orchestrator persists it to conversations.topicTrail (refresh-safe).
 */

export type RulesDebugInfo = {
  provider: "rules";
  intent: string;
  confidence: number;
  tone: "casual" | "formal";
  escalated: boolean;
  matchedPattern: string | null;
  /** present when this reply came from knowledge retrieval (Phase 2) */
  retrieval?: KnowledgeAnswer["debug"];
  /** Phase 3: dialog engine observability */
  dialog?: {
    flow: string;
    awaiting: string;
    iterations: number;
    rateLimited: boolean;
    steps: StepLog[];
  };
  /** R9: the registry menu this reply carries (tappable in the UI) */
  buttons?: string[];
  /** R9 §3: a topic the user asked for that has no content yet */
  topicRequest?: { id: string; status: string; label: string };
  /** full session state to persist into conversations.topicTrail */
  dialogState?: DialogOutcome["state"];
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
    const meta = request.meta ?? {};
    // Slot extraction runs on the RAW message (emails/phones survive);
    // stored history may be PII-redacted — substitute the current turn so
    // trailing-intent counts classify the same text the engine sees.
    const current = meta.userTextRaw ?? userTexts[userTexts.length - 1] ?? "";
    const historyUser =
      userTexts.length > 0
        ? [...userTexts.slice(0, -1), current]
        : [current];
    const lastAssistant =
      [...request.messages].reverse().find((m) => m.role === "assistant")
        ?.content ?? null;

    // Phase 3: the dialog state machine owns reply selection end to end.
    // State in: request.meta.dialogState (loaded by the orchestrator from
    // conversations.topicTrail). State out: outcome.state (persisted back).
    const outcome = await runDialog(
      {
        text: current,
        historyUser,
        lastAssistant,
        state: normalizeState(meta.dialogState),
        conversationId: meta.conversationId,
        sessionId: meta.sessionId,
        clientIp: meta.clientIp,
        ...(meta.pickedLocale ? { pickedLocale: meta.pickedLocale } : {}),
      },
      defaultDialogDeps(),
    );

    this.debug = {
      provider: "rules",
      intent: outcome.debug.intent,
      confidence: outcome.debug.confidence,
      tone: outcome.debug.tone,
      escalated: outcome.debug.escalated,
      matchedPattern: outcome.debug.matchedPattern,
      ...(outcome.debug.retrieval ? { retrieval: outcome.debug.retrieval } : {}),
      dialog: {
        flow: outcome.debug.flow,
        awaiting: outcome.debug.awaiting,
        iterations: outcome.debug.iterations,
        rateLimited: outcome.debug.rateLimited,
        steps: outcome.steps,
      },
      ...(outcome.quickReplies?.length ? { buttons: outcome.quickReplies } : {}),
      ...(outcome.debug.topicRequest ? { topicRequest: outcome.debug.topicRequest } : {}),
      dialogState: outcome.state,
    };

    const parts = outcome.text.match(/\S+\s*/g) ?? [outcome.text];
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
